/**
 * Defense in depth: finds bearer material that should never be in a tool
 * result, a receipt, a prompt or a transcript. The primary control is that
 * handlers return explicit, allowlisted fields.
 */
const SECRET_KEY =
  /^(?:(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookie|(?:[a-z0-9]+[-_])*token(?:[-_]?hash)?|(?:access|refresh|id|auth|session|bearer|csrf)token|api[-_]?key|x[-_]api[-_]key|password|passwd|passcode|secret|(?:client|webhook|signing)[-_]?secret|private[-_]?key|session(?:[-_]?id)?|otp|jwt|bearer|credentials?|magic[-_]?link|confirmation[-_]?(?:id|code))$/i;

const TEXT_RULES: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ["private_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["jwt", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/],
  ["authorization_header", /(?:^|[^a-z])authorization["']?\s*[:=]\s*["']?\S{4,}/i],
  ["bearer_token", /(?:^|[^a-z])bearer\s+[A-Za-z0-9._~+/=-]{12,}/i],
  ["secret_parameter", /[?&#;](?:t|token|access_token|refresh_token|id_token|token_hash|code|otp|magic|session|session_id|sig|signature|key|secret|password|auth|api_key|apikey|jwt|ticket|x-amz-signature|x-amz-credential|x-goog-signature)=[^&#\s]+/i],
  ["secret_assignment", /(?:token|access_?token|refresh_?token|id_?token|session_?token|api_?key|client_?secret|private_?key|password|secret|mật khẩu)["']?\s*[:=]\s*["']?[^\s"',}]{6,}/iu],
  ["login_link", /(?:https?:\/\/[^\s/"'<>]+|(?:^|[\s"'(]))\/(?:[a-z]{2}\/)?(?:api\/)?(?:auth|oauth2?|login|log-in|signin|sign-in|sso|magic(?:-link)?|dang-nhap)(?=[/?#\s"').,]|$)/i],
  ["provider_key", /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|sb_secret_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,})/],
  ["confirmation_code", /(?:xác\s+nhận|xac\s+nhan|hủy|huỷ|huy|confirm|cancel)\s+[0-9A-HJKMNP-TV-Z]{16}(?![0-9A-Za-z])/iu],
];

const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;
const ENCODED_HINT = /%[0-9a-f]{2}|&amp;|\\u0026|\\\//i;
const BASE64_RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const PRINTABLE_ASCII = /^[\x09\x0a\x0d\x20-\x7e]+$/;
const PLAIN_KEY = /^[A-Za-z0-9_-]{1,40}$/;
const NON_ASCII = /[^\x00-\x7f]/;
const MAX_DEPTH = 12;
const MAX_DECODE_ROUNDS = 4;

function textKind(text: string): string | null {
  for (const [kind, pattern] of TEXT_RULES) if (pattern.test(text)) return kind;
  return null;
}

/** Percent-decoding that survives malformed sequences elsewhere in the text. */
function percentDecode(text: string): string {
  return text.includes("%")
    ? text.replace(PERCENT_RUN, (run) => {
        try { return decodeURIComponent(run); } catch { return run; }
      })
    : text;
}

function scanText(text: string): string | null {
  let current = NON_ASCII.test(text) ? text.normalize("NFC") : text;
  let kind = textKind(current);
  if (kind) return kind;
  if (ENCODED_HINT.test(current)) {
    for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
      const next = percentDecode(current.replace(/&amp;/gi, "&").replace(/\\u0026/gi, "&").replace(/\\\//g, "/"));
      if (next === current) break;
      current = next;
      if ((kind = textKind(current))) return kind;
    }
  }
  if (current.length >= 24) {
    BASE64_RUN.lastIndex = 0;
    let count = 0;
    for (let m: RegExpExecArray | null; count < 8 && (m = BASE64_RUN.exec(current)) !== null; ) {
      try {
        const plain = globalThis.atob(m[0].replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""));
        if (PRINTABLE_ASCII.test(plain) && (++count, (kind = textKind(plain)))) return kind;
      } catch {
        // Not base64.
      }
    }
  }
  return null;
}

function visitLeak(
  current: unknown,
  path: string,
  depth: number,
): { readonly path: string; readonly kind: string } | null {
  if (typeof current === "string") {
    const kind = scanText(current);
    return kind ? { path, kind } : null;
  }
  if (typeof current !== "object" || current === null) return null;
  if (depth > MAX_DEPTH) return { path, kind: "too_deep" };
  if (Array.isArray(current)) {
    for (let i = 0; i < current.length; i += 1) {
      const found = visitLeak(current[i], `${path}.${i}`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = current as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const keyKind = scanText(key);
    if (keyKind) return { path: `${path}.?`, kind: keyKind };
    const entry = record[key];
    const childPath = `${path}.${PLAIN_KEY.test(key) ? key : "?"}`;
    if (SECRET_KEY.test(percentDecode(key)) && entry != null && entry !== "" && typeof entry !== "boolean") {
      return { path: childPath, kind: "secret_field" };
    }
    const found = visitLeak(entry, childPath, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The first piece of credential-like material in a JSON value, or null. Never returns the value itself. */
export function findCredentialLeak(value: unknown): { readonly path: string; readonly kind: string } | null {
  return visitLeak(value, "$", 0);
}
