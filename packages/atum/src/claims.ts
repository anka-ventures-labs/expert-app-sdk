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
const REPLAY_KEYS = ["profile", "claim_id", "expires_at", "token_returned"] as const;
const CREATED_KEYS_5 = ["profile", "claim_id", "claim_token", "expires_at", "redemption_uri"] as const;
const CREATED_KEYS_6 = [...CREATED_KEYS_5, "status"] as const;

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
  if (secret.length < 16) throw new TypeError("HMAC secret must be at least 16 characters");
  const message = input.appId ? `${input.appId.trim()}\0${accountId}` : accountId;
  return createHmac("sha256", secret).update(message, "utf8").digest("base64url");
}

/** Derive a deterministic platform idempotency key scoped to `(appId, accountId, idempotencyKey)`. */
export function deriveClaimIdempotencyKey(input: {
  readonly appId: string;
  readonly accountId: string;
  readonly idempotencyKey: string;
}): string {
  return createHash("sha256")
    .update(`${input.appId}\0atum.claim.create\0${input.accountId}\0${input.idempotencyKey}`, "utf8")
    .digest("hex");
}

/**
 * Validate that `redemption_uri` is a clean HTTPS URL on the exact
 * `expectedPlatformOrigin`, with no credentials, query string, or fragment.
 */
export function validateRedemptionUriOrigin(redemptionUri: unknown, expectedPlatformOrigin: string): URL | null {
  if (
    typeof redemptionUri !== "string" ||
    redemptionUri.length === 0 ||
    redemptionUri.length > 4_096 ||
    !isCanonicalAtumOrigin(expectedPlatformOrigin)
  ) {
    return null;
  }
  try {
    const parsed = new URL(redemptionUri);
    return parsed.protocol === "https:" &&
      parsed.origin === expectedPlatformOrigin &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === ""
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function isValidReturnUri(value: string, allowLoopbackHttp: boolean): boolean {
  if (!value || value.length > 2_048) return false;
  try {
    const url = new URL(value);
    const isLoopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
    const okProtocol = url.protocol === "https:" || (allowLoopbackHttp && isLoopback && url.protocol === "http:");
    return okProtocol && url.username === "" && url.password === "" && url.hash === "";
  } catch {
    return false;
  }
}

export interface IssueAccountClaimOptions {
  readonly platformOrigin: string;
  readonly credential: string;
  readonly externalAccountRefHash: string;
  readonly idempotencyKey: string;
  readonly returnUri: string;
  readonly linkAttempt?: string | undefined;
  readonly profile?: ClaimProfile | undefined;
  readonly ttlSeconds?: number | undefined;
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

type ClaimErr = Extract<IssueAccountClaimResult, { ok: false }>;
const claimErr = (status: ClaimErr["status"], error: ClaimErr["error"], retryable = false): ClaimErr => ({
  ok: false,
  status,
  error,
  retryable,
});

/**
 * Outbound `atum.claims/1` and `atum.claims/2` claim issuer.
 */
export async function issueAccountClaim(options: IssueAccountClaimOptions): Promise<IssueAccountClaimResult> {
  const platformOrigin = options.platformOrigin.trim();
  const credential = options.credential.trim();
  if (!isCanonicalAtumOrigin(platformOrigin) || !credential) return claimErr(503, "claims_not_configured");

  const hasAttempt = options.linkAttempt !== undefined;
  const profile: ClaimProfile = options.profile ?? (hasAttempt ? CLAIM_PROFILE_V2 : CLAIM_PROFILE_V1);
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS;
  if (
    !EXTERNAL_ACCOUNT_REF_HASH_PATTERN.test(options.externalAccountRefHash) ||
    !CLAIM_IDEMPOTENCY_KEY_PATTERN.test(options.idempotencyKey) ||
    !isValidReturnUri(options.returnUri, Boolean(options.allowLoopbackReturnUri)) ||
    (hasAttempt && !LINK_ATTEMPT_PATTERN.test(options.linkAttempt!)) ||
    (profile === CLAIM_PROFILE_V2) !== hasAttempt ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_CLAIM_TTL_SECONDS ||
    ttlSeconds > MAX_CLAIM_TTL_SECONDS
  ) {
    return claimErr(400, "invalid_request");
  }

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
      body: JSON.stringify({
        profile,
        external_account_ref_hash: options.externalAccountRefHash,
        idempotency_key: options.idempotencyKey,
        ttl_seconds: ttlSeconds,
        return_uri: options.returnUri,
        ...(hasAttempt ? { link_attempt: options.linkAttempt } : {}),
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    return claimErr(503, "atum_unavailable", true);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return claimErr(502, "invalid_platform_response", true);
  }

  if (
    response.status === 200 &&
    hasExactKeys(body, REPLAY_KEYS) &&
    body.profile === profile &&
    isUuid(body.claim_id) &&
    typeof body.expires_at === "string" &&
    body.token_returned === false
  ) {
    return claimErr(409, "claim_restart_required");
  }
  if (response.status !== 201) {
    return claimErr(response.status >= 500 ? 503 : 409, "platform_rejected_claim", response.status >= 500);
  }
  if (!isPlainObject(body)) return claimErr(502, "invalid_platform_response");

  const has5 = hasExactKeys(body, CREATED_KEYS_5);
  const has6 = !has5 && hasExactKeys(body, CREATED_KEYS_6) && body.status === "pending";
  if (
    !(has5 || has6) ||
    body.profile !== profile ||
    !isUuid(body.claim_id) ||
    typeof body.claim_token !== "string" ||
    !CLAIM_TOKEN_PATTERN.test(body.claim_token) ||
    typeof body.expires_at !== "string" ||
    typeof body.redemption_uri !== "string"
  ) {
    return claimErr(502, "invalid_platform_response");
  }

  const redemptionTarget = validateRedemptionUriOrigin(body.redemption_uri, platformOrigin);
  if (!redemptionTarget) return claimErr(409, "redemption_origin_mismatch");

  const expiresAtMs = Date.parse(body.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= requestedAt || expiresAtMs > requestedAt + ttlSeconds * 1_000 + EXPIRY_SKEW_MS) {
    return claimErr(409, "claim_expiry_invalid");
  }

  redemptionTarget.hash = body.claim_token;
  return {
    ok: true,
    profile,
    claimId: body.claim_id,
    expiresAt: body.expires_at,
    redemptionUrl: redemptionTarget.href,
  };
}
