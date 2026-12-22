import { createHash, createHmac } from "node:crypto";
import {
  EXTERNAL_REF_HASH_PATTERN,
  hasExactKeys,
  isCanonicalAtumOrigin,
  isPlainObject,
  isUuid,
} from "./wire-primitives.js";

export const CLAIM_PROFILE_V1 = "atum.claims/1" as const;
export const CLAIM_PROFILE_V2 = "atum.claims/2" as const;
export type ClaimProfile = typeof CLAIM_PROFILE_V1 | typeof CLAIM_PROFILE_V2;

export const LINK_ATTEMPT_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const EXTERNAL_ACCOUNT_REF_HASH_PATTERN = EXTERNAL_REF_HASH_PATTERN;
export const CLAIM_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u;

const CLAIM_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,}$/u;
const DEFAULT_CLAIM_TTL_SECONDS = 900;
const MIN_CLAIM_TTL_SECONDS = 60;
const MAX_CLAIM_TTL_SECONDS = 900;
const DEFAULT_TIMEOUT_MS = 8_000;
const EXPIRY_SKEW_MS = 30_000;

/**
 * Derive a stable 32-byte unpadded base64url (43-char) `external_account_ref_hash`
 * via HMAC-SHA256 so raw account identifiers, emails, or UUIDs never leave the app.
 */
export function hashExternalAccountRef(input: {
  readonly accountId: string;
  readonly secret: string;
  readonly appId?: string | undefined;
}): string {
  const accountId = input.accountId.trim();
  const secret = input.secret.trim();
  if (!accountId) throw new TypeError("accountId must be a non-empty string");
  if (secret.length < 16) {
    throw new TypeError("HMAC secret must be at least 16 characters");
  }
  const message = input.appId
    ? `${input.appId.trim()}\0${accountId}`
    : accountId;
  return createHmac("sha256", secret).update(message, "utf8").digest("base64url");
}

/**
 * Derive a deterministic platform idempotency key scoped to `(appId, accountId, idempotencyKey)`.
 */
export function deriveClaimIdempotencyKey(input: {
  readonly appId: string;
  readonly accountId: string;
  readonly idempotencyKey: string;
}): string {
  return createHash("sha256")
    .update(
      `${input.appId}\0atum.claim.create\0${input.accountId}\0${input.idempotencyKey}`,
      "utf8",
    )
    .digest("hex");
}

/**
 * Validate that `redemption_uri` is a clean HTTPS URL on the exact
 * `expectedPlatformOrigin`, with no credentials, query string, or fragment.
 */
export function validateRedemptionUriOrigin(
  redemptionUri: unknown,
  expectedPlatformOrigin: string,
): URL | null {
  if (
    typeof redemptionUri !== "string" ||
    redemptionUri.length === 0 ||
    redemptionUri.length > 4_096 ||
    !isCanonicalAtumOrigin(expectedPlatformOrigin)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(redemptionUri);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== expectedPlatformOrigin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  return parsed;
}

function isValidReturnUri(value: string, allowLoopbackHttp: boolean): boolean {
  if (!value || value.length > 2_048) return false;
  try {
    const url = new URL(value);
    const isLoopback =
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "::1";
    const okProtocol =
      url.protocol === "https:" ||
      (allowLoopbackHttp && isLoopback && url.protocol === "http:");
    return (
      okProtocol &&
      url.username === "" &&
      url.password === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

export interface IssueAccountClaimOptions {
  /** Canonical HTTPS origin of the Atum platform (e.g. `https://api.atumplatform.com`). */
  readonly platformOrigin: string;
  /** App claim-creation bearer credential. */
  readonly credential: string;
  /** 43-char base64url external account reference hash (never raw email or UUID). */
  readonly externalAccountRefHash: string;
  /** Idempotency key for this claim request. */
  readonly idempotencyKey: string;
  /** Clean app callback URL where Atum redirects after claim completion. */
  readonly returnUri: string;
  /** Native browser `link_attempt` (43-char base64url). Presence selects `atum.claims/2`. */
  readonly linkAttempt?: string | undefined;
  /** Explicit profile override. Defaults to `atum.claims/2` when `linkAttempt` is given, else `atum.claims/1`. */
  readonly profile?: ClaimProfile | undefined;
  /** Requested TTL in seconds (60..900, default 900). */
  readonly ttlSeconds?: number | undefined;
  /** Allow loopback `http://` return URIs in non-production dev/tests. */
  readonly allowLoopbackReturnUri?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

export type IssueAccountClaimResult =
  | {
      readonly ok: true;
      readonly profile: ClaimProfile;
      readonly claimId: string;
      readonly expiresAt: string;
      /** Full redirect URL with `#<claim_token>` fragment. Never persist or log raw token. */
      readonly redemptionUrl: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 409 | 502 | 503;
      readonly error:
        | "claims_not_configured"
        | "invalid_request"
        | "atum_unavailable"
        | "invalid_platform_response"
        | "claim_restart_required"
        | "redemption_origin_mismatch"
        | "claim_expiry_invalid"
        | "platform_rejected_claim";
      readonly retryable: boolean;
    };

/**
 * Outbound `atum.claims/1` and `atum.claims/2` claim issuer.
 *
 * Security invariants:
 * - Requires canonical HTTPS `platformOrigin`.
 * - Sends only opaque 43-char `external_account_ref_hash` (never raw user PII).
 * - Validates returned `redemption_uri` matches exact `platformOrigin` with no query/hash.
 * - Rejects expiry outside requested TTL + 30s skew.
 * - Returns raw `claim_token` solely in `redemptionUrl` fragment; never exposes it in errors.
 */
export async function issueAccountClaim(
  options: IssueAccountClaimOptions,
): Promise<IssueAccountClaimResult> {
  const platformOrigin = options.platformOrigin.trim();
  const credential = options.credential.trim();
  if (!isCanonicalAtumOrigin(platformOrigin) || !credential) {
    return {
      ok: false,
      status: 503,
      error: "claims_not_configured",
      retryable: false,
    };
  }

  if (
    !EXTERNAL_ACCOUNT_REF_HASH_PATTERN.test(options.externalAccountRefHash) ||
    !CLAIM_IDEMPOTENCY_KEY_PATTERN.test(options.idempotencyKey) ||
    !isValidReturnUri(options.returnUri, Boolean(options.allowLoopbackReturnUri))
  ) {
    return {
      ok: false,
      status: 400,
      error: "invalid_request",
      retryable: false,
    };
  }

  const hasAttempt = options.linkAttempt !== undefined;
  if (hasAttempt && !LINK_ATTEMPT_PATTERN.test(options.linkAttempt!)) {
    return {
      ok: false,
      status: 400,
      error: "invalid_request",
      retryable: false,
    };
  }

  const profile: ClaimProfile =
    options.profile ?? (hasAttempt ? CLAIM_PROFILE_V2 : CLAIM_PROFILE_V1);
  if (profile === CLAIM_PROFILE_V2 && !hasAttempt) {
    return {
      ok: false,
      status: 400,
      error: "invalid_request",
      retryable: false,
    };
  }
  if (profile === CLAIM_PROFILE_V1 && hasAttempt) {
    return {
      ok: false,
      status: 400,
      error: "invalid_request",
      retryable: false,
    };
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_CLAIM_TTL_SECONDS ||
    ttlSeconds > MAX_CLAIM_TTL_SECONDS
  ) {
    return {
      ok: false,
      status: 400,
      error: "invalid_request",
      retryable: false,
    };
  }

  const requestBody: Record<string, unknown> = {
    profile,
    external_account_ref_hash: options.externalAccountRefHash,
    idempotency_key: options.idempotencyKey,
    ttl_seconds: ttlSeconds,
    return_uri: options.returnUri,
    ...(hasAttempt ? { link_attempt: options.linkAttempt } : {}),
  };

  const nowFn = options.now ?? Date.now;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const requestedAt = nowFn();

  let response: Response;
  try {
    response = await fetchFn(`${platformOrigin}/api/platform/identity/claims`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "atum-protocol-version": "0",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(requestBody),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      status: 503,
      error: "atum_unavailable",
      retryable: true,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      status: 502,
      error: "invalid_platform_response",
      retryable: true,
    };
  }

  // Idempotent replay without raw token: caller must start a fresh claim attempt.
  if (
    response.status === 200 &&
    hasExactKeys(body, ["profile", "claim_id", "expires_at", "token_returned"]) &&
    body.profile === profile &&
    isUuid(body.claim_id) &&
    typeof body.expires_at === "string" &&
    body.token_returned === false
  ) {
    return {
      ok: false,
      status: 409,
      error: "claim_restart_required",
      retryable: false,
    };
  }

  if (response.status !== 201) {
    return {
      ok: false,
      status: response.status >= 500 ? 503 : 409,
      error: "platform_rejected_claim",
      retryable: response.status >= 500,
    };
  }

  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 502,
      error: "invalid_platform_response",
      retryable: false,
    };
  }

  // Accept either exact 6-key response (with status: "pending") or 5-key response (without status).
  const allowedKeys5 = ["profile", "claim_id", "claim_token", "expires_at", "redemption_uri"];
  const allowedKeys6 = [...allowedKeys5, "status"];
  const has5 = hasExactKeys(body, allowedKeys5);
  const has6 = !has5 && hasExactKeys(body, allowedKeys6) && body.status === "pending";
  const shapeValid =
    (has5 || has6) &&
    body.profile === profile &&
    isUuid(body.claim_id) &&
    typeof body.claim_token === "string" &&
    CLAIM_TOKEN_PATTERN.test(body.claim_token) &&
    typeof body.expires_at === "string" &&
    typeof body.redemption_uri === "string";

  if (!shapeValid) {
    return {
      ok: false,
      status: 502,
      error: "invalid_platform_response",
      retryable: false,
    };
  }

  const redemptionTarget = validateRedemptionUriOrigin(
    body.redemption_uri,
    platformOrigin,
  );
  if (!redemptionTarget) {
    return {
      ok: false,
      status: 409,
      error: "redemption_origin_mismatch",
      retryable: false,
    };
  }

  const expiresAtMs = Date.parse(body.expires_at as string);
  if (
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= requestedAt ||
    expiresAtMs > requestedAt + ttlSeconds * 1_000 + EXPIRY_SKEW_MS
  ) {
    return {
      ok: false,
      status: 409,
      error: "claim_expiry_invalid",
      retryable: false,
    };
  }

  redemptionTarget.hash = body.claim_token as string;
  return {
    ok: true,
    profile,
    claimId: body.claim_id as string,
    expiresAt: body.expires_at as string,
    redemptionUrl: redemptionTarget.href,
  };
}
