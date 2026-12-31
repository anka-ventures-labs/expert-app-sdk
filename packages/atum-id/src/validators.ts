import { compactVerify, importJWK } from "jose";

import {
  ATUM_ID_CALLBACK_ALLOWED_PARAMS,
  ATUM_ID_DISCOVERY_OPTIONAL_PINNED,
  ATUM_ID_DISCOVERY_REQUIRED_DEFAULTS,
  ATUM_ID_JWT_HEADER_ALLOWLIST,
  ATUM_ID_LINK_COMPLETE_ASSERTION_TYP,
  ATUM_ID_LINK_STATES,
  ATUM_ID_LINK_STATUS_ASSERTION_TYP,
  ATUM_ID_PARAMETERS,
  ATUM_ID_SCOPE,
  ATUM_ID_TOKEN_CLAIM_ALLOWLIST,
  ATUM_ID_TOKEN_REQUIRED_CLAIMS,
  AUTH_CODE_PATTERN,
  B64U43_PATTERN,
  B64U_PATTERN,
  HEX64_PATTERN,
  JTI_PATTERN,
  NONCE_PATTERN,
  OPAQUE_ACCESS_TOKEN_PATTERN,
  PAIRWISE_SUBJECT_PATTERN,
  STATE_PATTERN,
  UUID_PATTERN,
} from "./constants.js";
import { hasOwn, isPlainObject, isValidPublicJwk, parseStrictJsonObject } from "./crypto.js";
import type {
  AtumIdAssertionRejectReason,
  AtumIdCallbackRejectReason,
  AtumIdPublicJwk,
  AtumIdTokenRejectReason,
  AtumIdVerifiedClaims,
} from "./types.js";

const JWT_HEADER_ALLOWLIST_SET = new Set<string>(ATUM_ID_JWT_HEADER_ALLOWLIST);
const ID_TOKEN_CLAIM_ALLOWLIST_SET = new Set<string>(ATUM_ID_TOKEN_CLAIM_ALLOWLIST);
const CALLBACK_ALLOWED_PARAMS_SET = new Set<string>(ATUM_ID_CALLBACK_ALLOWED_PARAMS);
const LINK_STATE_SET = new Set<string>(ATUM_ID_LINK_STATES);
const TOKEN_RESPONSE_KEYS = new Set([
  "access_token",
  "token_type",
  "expires_in",
  "id_token",
  "scope",
]);
const ASSERTION_ALLOWLISTS = {
  token: new Set(["iss", "sub", "aud", "iat", "exp", "jti", "nbf"]),
  link_complete: new Set(["iss", "sub", "aud", "iat", "exp", "jti", "atum_request_digest"]),
  link_status: new Set(["iss", "sub", "aud", "iat", "exp", "jti", "atum_request_digest"]),
} as const;

// Preserve a leading BOM so the strict JSON parser can reject it.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function splitCompactJwt(jwt: string, maxBytes: number): [string, string, string] | null {
  if (typeof jwt !== "string" || Buffer.byteLength(jwt, "utf8") > maxBytes) {
    return null;
  }
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts as [string, string, string];
  if (
    header === "" ||
    payload === "" ||
    !B64U_PATTERN.test(header) ||
    !B64U_PATTERN.test(payload) ||
    !B64U_PATTERN.test(sig)
  ) {
    return null;
  }
  return [header, payload, sig];
}

function decodeStrictJwtJsonObject(segment: string): Record<string, unknown> | null {
  try {
    const bytes = Buffer.from(segment, "base64url");
    if (bytes.toString("base64url") !== segment) return null;
    const text = utf8Decoder.decode(bytes);
    return parseStrictJsonObject(text);
  } catch {
    return null;
  }
}

async function verifyEs256CompactJws(jwt: string, jwk: AtumIdPublicJwk): Promise<boolean> {
  try {
    // Only extract the public EC coordinates for jose import
    const key = await importJWK(
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, alg: "ES256" },
      "ES256",
    );
    await compactVerify(jwt, key, { algorithms: ["ES256"] });
    return true;
  } catch {
    return false;
  }
}

function isEs256Signature(segment: string): boolean {
  return segment.length === 86 && Buffer.from(segment, "base64url").toString("base64url") === segment;
}

/**
 * Strict `application/x-www-form-urlencoded` parser matching `spec/atum-id/v1`.
 * Returns `null` on malformed percent-encoding, empty segments, or invalid UTF-8.
 */
export function parseStrictFormUrlEncoded(raw: string): [string, string][] | null {
  if (raw === "") return [];
  const pairs: [string, string][] = [];
  for (const part of raw.split("&")) {
    const cut = part.indexOf("=");
    if (part === "" || cut < 1) return null;
    const rawKey = part.slice(0, cut);
    const rawVal = part.slice(cut + 1);
    const decoded: string[] = [];
    for (const segment of [rawKey, rawVal]) {
      try {
        // Decode once without dropping a leading U+FEFF from issuer, state or code.
        decoded.push(decodeURIComponent(segment.replace(/\+/gu, " ")));
      } catch {
        return null;
      }
    }
    pairs.push([decoded[0]!, decoded[1]!]);
  }
  return pairs;
}

export interface VerifyIdTokenContext {
  readonly issuer: string;
  readonly clientId: string;
  readonly nonce: string;
  readonly nowSeconds: number;
  readonly jwks: readonly unknown[];
}

export type VerifyIdTokenResult =
  | { readonly ok: true; readonly claims: AtumIdVerifiedClaims }
  | { readonly ok: false; readonly reason: AtumIdTokenRejectReason };

/**
 * Verify an `atum.id/1` ID token in the exact `id_token.verification_order`
 * from `spec/atum-id/v1/contract.json`.
 *
 * Signature is verified over the exact received `header.payload` ASCII bytes
 * via `jose` BEFORE parsing the payload JSON.
 */
export async function verifyIdToken(
  jwt: string,
  context: VerifyIdTokenContext,
): Promise<VerifyIdTokenResult> {
  const skew = ATUM_ID_PARAMETERS.clockSkewSecondsMax;
  const parts = splitCompactJwt(jwt, ATUM_ID_PARAMETERS.jwtBytesMax);
  if (!parts) return { ok: false, reason: "malformed_jwt" };

  const header = decodeStrictJwtJsonObject(parts[0]);
  if (
    !header ||
    Object.keys(header).some((key) => !JWT_HEADER_ALLOWLIST_SET.has(key)) ||
    hasOwn(header, "typ")
  ) {
    return { ok: false, reason: "header_invalid" };
  }
  if (header.alg !== "ES256") {
    return { ok: false, reason: "alg_not_allowed" };
  }

  const kid = header.kid;
  const candidates = context.jwks.filter(
    (candidate): candidate is Record<string, unknown> =>
      isPlainObject(candidate) && typeof kid === "string" && candidate.kid === kid,
  );
  if (candidates.length !== 1) {
    return { ok: false, reason: "unknown_kid" };
  }
  const selectedKey = candidates[0];
  if (!isValidPublicJwk(selectedKey)) {
    return { ok: false, reason: "key_policy" };
  }

  // Raw signature length must be 64 bytes (86 unpadded base64url chars) for ES256 JWS
  if (!isEs256Signature(parts[2])) {
    return { ok: false, reason: "bad_signature" };
  }
  const sigOk = await verifyEs256CompactJws(jwt, selectedKey);
  if (!sigOk) {
    return { ok: false, reason: "bad_signature" };
  }

  const claims = decodeStrictJwtJsonObject(parts[1]);
  if (!claims) {
    return { ok: false, reason: "payload_invalid" };
  }
  if (Object.keys(claims).some((key) => !ID_TOKEN_CLAIM_ALLOWLIST_SET.has(key))) {
    return { ok: false, reason: "claim_not_allowed" };
  }
  if (ATUM_ID_TOKEN_REQUIRED_CLAIMS.some((key) => !hasOwn(claims, key))) {
    return { ok: false, reason: "claim_missing" };
  }
  if (claims.iss !== context.issuer) {
    return { ok: false, reason: "iss_mismatch" };
  }
  if (typeof claims.aud !== "string" || claims.aud !== context.clientId) {
    return { ok: false, reason: "aud_mismatch" };
  }
  if (typeof claims.sub !== "string" || !PAIRWISE_SUBJECT_PATTERN.test(claims.sub)) {
    return { ok: false, reason: "sub_malformed" };
  }
  if (!isPositiveSafeInt(claims.iat) || !isPositiveSafeInt(claims.exp)) {
    return { ok: false, reason: "time_malformed" };
  }
  if (
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > ATUM_ID_PARAMETERS.idTokenLifetimeSecondsMax
  ) {
    return { ok: false, reason: "lifetime_exceeded" };
  }
  if (claims.exp <= context.nowSeconds - skew) {
    return { ok: false, reason: "expired" };
  }
  if (claims.iat > context.nowSeconds + skew) {
    return { ok: false, reason: "iat_in_future" };
  }
  if (typeof claims.nonce !== "string" || !NONCE_PATTERN.test(claims.nonce) || claims.nonce !== context.nonce) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (
    typeof claims.atum_installation_id !== "string" ||
    !UUID_PATTERN.test(claims.atum_installation_id)
  ) {
    return { ok: false, reason: "installation_malformed" };
  }
  if (typeof claims.atum_link_state !== "string" || !LINK_STATE_SET.has(claims.atum_link_state)) {
    return { ok: false, reason: "link_state_invalid" };
  }

  const isNeverLinked = claims.atum_link_state === "never_linked";
  const epoch = claims.atum_link_epoch;
  if (
    typeof epoch !== "number" ||
    !Number.isSafeInteger(epoch) ||
    (isNeverLinked
      ? epoch !== 0
      : epoch < 1 || epoch > ATUM_ID_PARAMETERS.linkEpochMax)
  ) {
    return { ok: false, reason: "link_epoch_invalid" };
  }

  const hasAttempt = hasOwn(claims, "atum_link_attempt");
  if (
    isNeverLinked !== hasAttempt ||
    (isNeverLinked &&
      (typeof claims.atum_link_attempt !== "string" ||
        !B64U43_PATTERN.test(claims.atum_link_attempt)))
  ) {
    return { ok: false, reason: "link_attempt_invalid" };
  }

  if (isNeverLinked) {
    return {
      ok: true,
      claims: Object.freeze({
        iss: claims.iss,
        aud: claims.aud,
        sub: claims.sub,
        iat: claims.iat,
        exp: claims.exp,
        nonce: claims.nonce,
        atum_installation_id: claims.atum_installation_id,
        atum_link_state: "never_linked",
        atum_link_epoch: 0,
        atum_link_attempt: claims.atum_link_attempt as string,
      }),
    };
  }

  if (claims.atum_link_state === "linked") {
    return {
      ok: true,
      claims: Object.freeze({
        iss: claims.iss,
        aud: claims.aud,
        sub: claims.sub,
        iat: claims.iat,
        exp: claims.exp,
        nonce: claims.nonce,
        atum_installation_id: claims.atum_installation_id,
        atum_link_state: "linked" as const,
        atum_link_epoch: epoch,
      }),
    };
  }

  return {
    ok: true,
    claims: Object.freeze({
      iss: claims.iss,
      aud: claims.aud,
      sub: claims.sub,
      iat: claims.iat,
      exp: claims.exp,
      nonce: claims.nonce,
      atum_installation_id: claims.atum_installation_id,
      atum_link_state: "unlinked" as const,
      atum_link_epoch: epoch,
    }),
  };
}

export interface ValidateClientAssertionContext {
  readonly kind: "token" | "link_complete" | "link_status";
  readonly clientId: string;
  readonly audience: string;
  readonly clientKeys: readonly unknown[];
  readonly nowSeconds: number;
  readonly seenJti: readonly string[];
  readonly expectedDigest?: string | null | undefined;
}

export type ValidateClientAssertionResult =
  | { readonly ok: true; readonly jti: string }
  | { readonly ok: false; readonly reason: AtumIdAssertionRejectReason };

/**
 * Reference verifier for RFC 7523 ES256 client assertions (`token`, `link_complete`, `link_status`)
 * following `client_assertions.verification_order` from `spec/atum-id/v1/contract.json`.
 */
export async function validateClientAssertion(
  jwt: string,
  context: ValidateClientAssertionContext,
): Promise<ValidateClientAssertionResult> {
  const skew = ATUM_ID_PARAMETERS.assertionFutureSkewSecondsMax;
  const parts = splitCompactJwt(jwt, ATUM_ID_PARAMETERS.jwtBytesMax);
  if (!parts) return { ok: false, reason: "malformed_jwt" };

  const header = decodeStrictJwtJsonObject(parts[0]);
  if (!header || Object.keys(header).some((key) => !JWT_HEADER_ALLOWLIST_SET.has(key))) {
    return { ok: false, reason: "header_invalid" };
  }
  if (header.alg !== "ES256") {
    return { ok: false, reason: "alg_not_allowed" };
  }

  const expectedTyp =
    context.kind === "link_complete"
      ? ATUM_ID_LINK_COMPLETE_ASSERTION_TYP
      : context.kind === "link_status"
        ? ATUM_ID_LINK_STATUS_ASSERTION_TYP
        : "JWT";

  const typOk =
    context.kind === "token"
      ? !hasOwn(header, "typ") || header.typ === "JWT"
      : header.typ === expectedTyp;
  if (!typOk) {
    return { ok: false, reason: "typ_mismatch" };
  }

  const kid = header.kid;
  const candidates = context.clientKeys.filter(
    (candidate): candidate is Record<string, unknown> =>
      isPlainObject(candidate) && typeof kid === "string" && candidate.kid === kid,
  );
  if (candidates.length !== 1 || !isValidPublicJwk(candidates[0])) {
    return { ok: false, reason: "unknown_kid" };
  }

  if (!isEs256Signature(parts[2])) {
    return { ok: false, reason: "bad_signature" };
  }
  const sigOk = await verifyEs256CompactJws(jwt, candidates[0]);
  if (!sigOk) {
    return { ok: false, reason: "bad_signature" };
  }

  const claims = decodeStrictJwtJsonObject(parts[1]);
  if (!claims) {
    return { ok: false, reason: "payload_invalid" };
  }
  const allowlist = ASSERTION_ALLOWLISTS[context.kind];
  if (Object.keys(claims).some((key) => !allowlist.has(key))) {
    return { ok: false, reason: "claim_not_allowed" };
  }

  const required =
    context.kind === "token"
      ? ["iss", "sub", "aud", "iat", "exp", "jti"]
      : ["iss", "sub", "aud", "iat", "exp", "jti", "atum_request_digest"];
  if (required.some((key) => !hasOwn(claims, key))) {
    return { ok: false, reason: "claim_missing" };
  }
  if (claims.iss !== context.clientId) return { ok: false, reason: "iss_mismatch" };
  if (claims.sub !== context.clientId) return { ok: false, reason: "sub_mismatch" };
  if (typeof claims.aud !== "string" || claims.aud !== context.audience) {
    return { ok: false, reason: "aud_mismatch" };
  }
  if (
    !isPositiveSafeInt(claims.iat) ||
    !isPositiveSafeInt(claims.exp) ||
    (hasOwn(claims, "nbf") && !isPositiveSafeInt(claims.nbf))
  ) {
    return { ok: false, reason: "time_malformed" };
  }
  if (
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > ATUM_ID_PARAMETERS.clientAssertionLifetimeSecondsMax
  ) {
    return { ok: false, reason: "lifetime_exceeded" };
  }
  if (claims.exp <= context.nowSeconds) {
    return { ok: false, reason: "expired" };
  }
  if (
    claims.iat > context.nowSeconds + skew ||
    (hasOwn(claims, "nbf") && (claims.nbf as number) > context.nowSeconds)
  ) {
    return { ok: false, reason: "iat_in_future" };
  }
  if (typeof claims.jti !== "string" || !JTI_PATTERN.test(claims.jti)) {
    return { ok: false, reason: "jti_invalid" };
  }
  if (context.seenJti.includes(claims.jti)) {
    return { ok: false, reason: "jti_replayed" };
  }
  if (
    context.kind !== "token" &&
    (typeof context.expectedDigest !== "string" ||
      !HEX64_PATTERN.test(context.expectedDigest) ||
      claims.atum_request_digest !== context.expectedDigest)
  ) {
    return { ok: false, reason: "digest_mismatch" };
  }
  return { ok: true, jti: claims.jti };
}

export interface CallbackValidationRequest {
  readonly method: string;
  readonly query: string;
  readonly headers?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface CallbackValidationContext {
  readonly binding: "match" | "missing" | "duplicate" | "mismatch";
  readonly transaction: "valid" | "unknown" | "spent" | "expired";
}

export type CallbackValidationResult =
  | {
      readonly outcome: "exchange";
      readonly reason: null;
      readonly stateSpent: true;
      readonly state: string;
      readonly code: string;
      readonly iss: string;
    }
  | {
      readonly outcome: "reject";
      readonly reason: AtumIdCallbackRejectReason;
      readonly stateSpent: boolean;
      readonly oauthError?: string;
    };

/**
 * Evaluate an incoming RP callback request in the exact `rp_callback.evaluation_order`
 * (C1–C13) from `spec/atum-id/v1/contract.json`.
 */
export function validateCallbackRequest(
  request: CallbackValidationRequest,
  context: CallbackValidationContext,
  pinnedIssuer: string,
): CallbackValidationResult {
  const reject = (
    reason: AtumIdCallbackRejectReason,
    stateSpent: boolean,
    oauthError?: string,
  ): CallbackValidationResult => ({
    outcome: "reject",
    reason,
    stateSpent,
    ...(oauthError === undefined ? {} : { oauthError }),
  });

  if (request.method !== "GET") return reject("method_not_get", false);

  const normalizedHeaders: Record<string, string> = {};
  if (request.headers) {
    for (const [key, value] of Object.entries(request.headers)) {
      if (value !== undefined) normalizedHeaders[key.toLowerCase()] = value;
    }
  }
  if (
    (hasOwn(normalizedHeaders, "sec-fetch-mode") && normalizedHeaders["sec-fetch-mode"] !== "navigate") ||
    (hasOwn(normalizedHeaders, "sec-fetch-dest") && normalizedHeaders["sec-fetch-dest"] !== "document") ||
    (hasOwn(normalizedHeaders, "sec-purpose") && /prefetch|prerender/u.test(normalizedHeaders["sec-purpose"]!)) ||
    (hasOwn(normalizedHeaders, "purpose") && /prefetch|prerender/u.test(normalizedHeaders["purpose"]!))
  ) {
    return reject("not_navigation", false);
  }

  const pairs = parseStrictFormUrlEncoded(request.query);
  if (!pairs) return reject("duplicate_parameter", false);
  const names = pairs.map(([name]) => name);
  if (new Set(names).size !== names.length) {
    return reject("duplicate_parameter", false);
  }
  const query = Object.fromEntries(pairs) as Record<string, string>;

  if (!hasOwn(query, "state") || !STATE_PATTERN.test(query.state!)) {
    return reject("missing_state", false);
  }
  if (context.binding === "missing" || context.binding === "duplicate") {
    return reject("binding_missing", false);
  }
  if (context.transaction === "unknown") return reject("state_unknown", false);
  if (context.binding === "mismatch") return reject("binding_mismatch", false);
  if (context.transaction === "spent") return reject("state_spent", false);
  if (context.transaction === "expired") return reject("state_expired", false);

  // C7: Transaction is now atomically spent. Every refusal from here reports stateSpent: true.
  if (names.some((name) => !CALLBACK_ALLOWED_PARAMS_SET.has(name)) ||
      (hasOwn(query, "error_description") && !hasOwn(query, "error"))) {
    return reject("unknown_parameter", true);
  }
  const hasCode = hasOwn(query, "code");
  const hasError = hasOwn(query, "error");
  if (hasCode === hasError) {
    return reject("mixed_code_and_error", true);
  }
  if (!hasOwn(query, "iss")) {
    return reject("missing_iss", true);
  }
  if (query.iss !== pinnedIssuer) {
    return reject("iss_mismatch", true);
  }
  if (hasError) {
    return reject("authorization_error", true, query.error);
  }
  if (!AUTH_CODE_PATTERN.test(query.code!)) {
    return reject("invalid_code", true);
  }

  return {
    outcome: "exchange",
    reason: null,
    stateSpent: true,
    state: query.state!,
    code: query.code!,
    iss: query.iss,
  };
}

export interface ValidatedTokenResponseBody {
  readonly access_token: string;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly id_token: string;
  readonly scope: "openid";
}

export type TokenResponseValidationResult =
  | { readonly ok: true; readonly body: ValidatedTokenResponseBody }
  | { readonly ok: false; readonly violations: readonly string[] };

/**
 * Strict closed validation of `POST <issuer>token` 200 JSON body per `token_endpoint.success.body`.
 * Rejects `refresh_token`, non-opaque access tokens, `expires_in > 300`, extra fields, and non-`openid` scope.
 */
export function validateTokenResponseBody(body: unknown): TokenResponseValidationResult {
  if (!isPlainObject(body)) {
    return { ok: false, violations: ["type:$"] };
  }
  const violations: string[] = [];

  if (!hasOwn(body, "access_token")) {
    violations.push("missing:$.access_token");
  } else if (typeof body.access_token !== "string") {
    violations.push("type:$.access_token");
  } else if (!OPAQUE_ACCESS_TOKEN_PATTERN.test(body.access_token)) {
    violations.push("pattern:$.access_token");
  }

  if (!hasOwn(body, "token_type")) {
    violations.push("missing:$.token_type");
  } else if (body.token_type !== "Bearer") {
    violations.push("const:$.token_type");
  }

  if (!hasOwn(body, "expires_in")) {
    violations.push("missing:$.expires_in");
  } else if (typeof body.expires_in !== "number" || !Number.isSafeInteger(body.expires_in)) {
    violations.push("type:$.expires_in");
  } else if (
    body.expires_in < 1 ||
    body.expires_in > ATUM_ID_PARAMETERS.accessTokenTtlSecondsMax
  ) {
    violations.push("bound:$.expires_in");
  }

  if (!hasOwn(body, "id_token")) {
    violations.push("missing:$.id_token");
  } else if (typeof body.id_token !== "string") {
    violations.push("type:$.id_token");
  } else {
    const length = [...body.id_token].length;
    if (length < 1 || length > ATUM_ID_PARAMETERS.jwtBytesMax) {
      violations.push("bound:$.id_token");
    }
  }

  if (!hasOwn(body, "scope")) {
    violations.push("missing:$.scope");
  } else if (body.scope !== ATUM_ID_SCOPE) {
    violations.push("const:$.scope");
  }

  for (const key of Object.keys(body)) {
    if (!TOKEN_RESPONSE_KEYS.has(key)) {
      violations.push(`unknown_field:$.${key}`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations: violations.sort() };
  }
  return {
    ok: true,
    body: Object.freeze({
      access_token: body.access_token as string,
      token_type: "Bearer",
      expires_in: body.expires_in as number,
      id_token: body.id_token as string,
      scope: ATUM_ID_SCOPE,
    }),
  };
}

function sameCanonical(left: unknown, right: unknown): boolean {
  if (Array.isArray(right)) {
    if (!Array.isArray(left) || new Set(left).size !== left.length) return false;
    const sortedLeft = [...left].sort();
    const sortedRight = [...right].sort();
    return (
      sortedLeft.length === sortedRight.length &&
      sortedLeft.every((item, idx) => item === sortedRight[idx])
    );
  }
  return left === right;
}

/**
 * Validate an Atum ID discovery document (`<issuer>.well-known/openid-configuration`)
 * against the closed allowlist in `spec/atum-id/v1/contract.json`.
 */
export function validateDiscoveryDocument(
  document: unknown,
  expectedIssuer: string,
): readonly string[] {
  if (!isPlainObject(document)) return ["invalid_document"];
  const expected: Record<string, unknown> = {
    ...ATUM_ID_DISCOVERY_REQUIRED_DEFAULTS,
    issuer: expectedIssuer,
    authorization_endpoint: `${expectedIssuer}authorize`,
    token_endpoint: `${expectedIssuer}token`,
    jwks_uri: `${expectedIssuer}jwks`,
  };
  const optional = ATUM_ID_DISCOVERY_OPTIONAL_PINNED as Record<string, unknown>;
  const reasons: string[] = [];

  for (const key of Object.keys(expected)) {
    if (!hasOwn(document, key)) {
      reasons.push(`missing_key:${key}`);
    } else if (!sameCanonical(document[key], expected[key])) {
      reasons.push(`value_mismatch:${key}`);
    }
  }
  for (const key of Object.keys(document)) {
    if (hasOwn(expected, key)) continue;
    if (!hasOwn(optional, key)) {
      reasons.push(`forbidden_key:${key}`);
    } else if (!sameCanonical(document[key], optional[key])) {
      reasons.push(`value_mismatch:${key}`);
    }
  }
  return reasons.sort();
}
