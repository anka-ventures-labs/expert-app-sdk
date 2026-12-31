export type AtumIdLinkState = "never_linked" | "linked" | "unlinked";
export type AtumIdLoginIntent = "sign_in" | "create_account";

export interface AtumIdPublicJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
  readonly kid: string;
  readonly alg: "ES256";
  readonly use: "sig";
}

export interface AtumIdPrivateJwk extends AtumIdPublicJwk {
  readonly d: string;
}

export interface AtumIdJwks {
  readonly keys: readonly AtumIdPublicJwk[];
}

export interface AtumIdClientMetadata {
  readonly client_id: string;
  readonly application_type: "web";
  readonly redirect_uris: readonly [string];
  readonly response_types: readonly ["code"];
  readonly grant_types: readonly ["authorization_code"];
  readonly scope: "openid";
  readonly subject_type: "pairwise";
  readonly token_endpoint_auth_method: "private_key_jwt";
  readonly token_endpoint_auth_signing_alg: "ES256";
  readonly id_token_signed_response_alg: "ES256";
  readonly jwks: AtumIdJwks;
}

export interface AtumIdGeneratedKeyPair {
  readonly kid: string;
  readonly publicJwk: AtumIdPublicJwk;
  readonly privateJwk: AtumIdPrivateJwk;
}

export interface AtumIdClientConfig {
  /**
   * Exact Atum ID issuer URL including trailing slash.
   * Defaults to `"https://id.atumplatform.com/"`.
   */
  readonly issuer?: string | undefined;
  /** Registered scalar client_id matching `^[a-z][a-z0-9-]{2,62}$`. */
  readonly clientId: string;
  /** Single exact HTTPS callback URL registered with Atum ID. */
  readonly redirectUri: string;
  /** Local pinned OP JWKS used to verify ID token signatures (1 to 3 ES256 keys). */
  readonly opJwks?: AtumIdJwks | undefined;
  /**
   * Optional flag to fetch and cache OP JWKS from `<issuer>jwks` with bounded TTL
   * (`<= 300s` cache, `>= 60s` min refresh interval, `900s` stale fail-closed)
   * when `opJwks` is not statically pinned.
   */
  readonly fetchOpJwks?: boolean | undefined;
  /** Client ES256 P-256 private JWK (with `kid`) for RFC 7523 `private_key_jwt`. */
  readonly clientPrivateJwk: AtumIdPrivateJwk;
  /** Optional bounded timeout in milliseconds for back-channel requests (default 8000). */
  readonly timeoutMs?: number | undefined;
  /** Optional custom fetch implementation for testing or custom TLS CA. */
  readonly fetch?: typeof fetch | undefined;
  /** Optional clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
  /**
   * Test-only escape hatch permitting `https://127.0.0.1:<port>/` or `https://localhost:<port>/`
   * issuers and redirect URIs. Never enable in production.
   */
  readonly allowLocalTestEndpoints?: boolean | undefined;
}

export interface BeginAuthorizationOptions {
  readonly intent?: AtumIdLoginIntent | undefined;
  readonly destination?: string | undefined;
  readonly browserBindingId?: string | undefined;
  /** Transaction TTL in seconds (1..600, defaults to 600). */
  readonly ttlSeconds?: number | undefined;
}

export interface AtumIdAuthorizationTransaction {
  readonly version: 1;
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly intent?: AtumIdLoginIntent;
  readonly destination?: string;
  readonly browserBindingId?: string;
}

export interface BeginAuthorizationResult {
  readonly authorizationUrl: string;
  readonly transaction: AtumIdAuthorizationTransaction;
}

export interface AtumIdCallbackRequestLike {
  readonly method: string;
  readonly url: string;
  readonly headers?: Headers | Readonly<Record<string, string | undefined>> | undefined;
}

export type AtumIdConsumeTransactionResult =
  | { readonly status: "ok"; readonly transaction: AtumIdAuthorizationTransaction }
  | { readonly status: "unknown" | "binding_mismatch" | "spent" | "expired" };

export interface HandleCallbackParams {
  /** Incoming callback `Request` (or equivalent `{ method, url, headers }`). */
  readonly request?: Request | AtumIdCallbackRequestLike | undefined;
  /** Convenience URL alternative when `request` is not supplied (assumed GET). */
  readonly callbackUrl?: string | URL | undefined;
  /** Optional request headers when `callbackUrl` is supplied. */
  readonly headers?: Headers | Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Browser binding cookie value (`__Host-atum-id-rp`).
   * Omit only if passing a pre-validated `transaction` directly without `consumeTransaction`.
   */
  readonly browserBindingId?: string | null | undefined;
  /** Set true if the HTTP request carried more than one browser binding cookie. */
  readonly duplicateBrowserBindingCookie?: boolean | undefined;
  /**
   * Recommended production hook: atomically look up, verify binding & expiry,
   * and spend the stored transaction for `state` before any token exchange.
   */
  readonly consumeTransaction?: (
    state: string,
    browserBindingId: string,
  ) => Promise<AtumIdConsumeTransactionResult> | AtumIdConsumeTransactionResult;
  /**
   * Direct transaction object when the caller has already atomically looked up
   * and spent the transaction before invoking `handleCallback`.
   */
  readonly transaction?: AtumIdAuthorizationTransaction | undefined;
}

export interface AtumIdVerifiedClaimsBase {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly iat: number;
  readonly exp: number;
  readonly nonce: string;
  readonly atum_installation_id: string;
}

export type AtumIdVerifiedClaims =
  | (AtumIdVerifiedClaimsBase & {
      readonly atum_link_state: "never_linked";
      readonly atum_link_epoch: 0;
      readonly atum_link_attempt: string;
    })
  | (AtumIdVerifiedClaimsBase & {
      readonly atum_link_state: "linked";
      readonly atum_link_epoch: number;
    })
  | (AtumIdVerifiedClaimsBase & {
      readonly atum_link_state: "unlinked";
      readonly atum_link_epoch: number;
    });

export interface AtumIdCallbackResult {
  readonly claims: AtumIdVerifiedClaims;
  readonly accessToken: string;
  readonly expiresIn: number;
  /** Lowercase hex SHA-256 of the raw verified ID token string. */
  readonly tokenFingerprint: string;
  /** True strictly when `claims.atum_link_state === "never_linked"`. */
  readonly hasCompletionAuthority: boolean;
}

export interface CompleteLinkParams {
  readonly accessToken: string;
  readonly claimId: string;
  readonly claimToken: string;
}

export interface AtumIdLinkCompleteReceipt {
  readonly claimId: string;
  readonly installationId: string;
  readonly linkEpoch: number;
}

export interface CheckClaimStatusParams {
  readonly claimId: string;
  readonly linkAttempt: string;
}

export type AtumIdClaimStatusResult =
  | {
      readonly claimId: string;
      readonly status: "committed";
      readonly installationId: string;
      readonly linkEpoch: number;
    }
  | {
      readonly claimId: string;
      readonly status: "open" | "fenced" | "unknown";
    };

export type AtumIdCallbackRejectReason =
  | "method_not_get"
  | "not_navigation"
  | "duplicate_parameter"
  | "missing_state"
  | "binding_missing"
  | "state_unknown"
  | "binding_mismatch"
  | "state_spent"
  | "state_expired"
  | "unknown_parameter"
  | "mixed_code_and_error"
  | "missing_iss"
  | "iss_mismatch"
  | "authorization_error"
  | "invalid_code";

export type AtumIdTokenRejectReason =
  | "malformed_jwt"
  | "header_invalid"
  | "alg_not_allowed"
  | "unknown_kid"
  | "key_policy"
  | "bad_signature"
  | "payload_invalid"
  | "claim_not_allowed"
  | "claim_missing"
  | "iss_mismatch"
  | "aud_mismatch"
  | "sub_malformed"
  | "time_malformed"
  | "lifetime_exceeded"
  | "expired"
  | "iat_in_future"
  | "nonce_mismatch"
  | "installation_malformed"
  | "link_state_invalid"
  | "link_epoch_invalid"
  | "link_attempt_invalid";

export type AtumIdAssertionRejectReason =
  | "malformed_jwt"
  | "header_invalid"
  | "alg_not_allowed"
  | "typ_mismatch"
  | "unknown_kid"
  | "bad_signature"
  | "payload_invalid"
  | "claim_not_allowed"
  | "claim_missing"
  | "iss_mismatch"
  | "sub_mismatch"
  | "aud_mismatch"
  | "time_malformed"
  | "lifetime_exceeded"
  | "expired"
  | "iat_in_future"
  | "jti_invalid"
  | "jti_replayed"
  | "digest_mismatch";

export type AtumIdErrorCode =
  | "invalid_configuration"
  | "callback_rejected"
  | "authorization_error"
  | "token_exchange_failed"
  | "invalid_token_response"
  | "id_token_invalid"
  | "jwks_unavailable"
  | "jwks_stale"
  | "invalid_request"
  | "invalid_token"
  | "invalid_client"
  | "link_denied"
  | "link_conflict"
  | "rate_limited"
  | "temporarily_unavailable"
  | "server_error"
  | "invalid_response";

export interface AtumIdErrorOptions {
  readonly status?: number | undefined;
  readonly reason?: string | undefined;
  readonly oauthError?: string | undefined;
  readonly stateSpent?: boolean | undefined;
  readonly retryable?: boolean | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly cause?: unknown;
}

export class AtumIdError extends Error {
  readonly code: AtumIdErrorCode;
  readonly status: number;
  readonly reason?: string;
  readonly oauthError?: string;
  readonly stateSpent?: boolean;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(code: AtumIdErrorCode, message: string, options?: AtumIdErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AtumIdError";
    this.code = code;
    this.status = options?.status ?? 400;
    if (options?.reason !== undefined) this.reason = options.reason;
    if (options?.oauthError !== undefined) this.oauthError = options.oauthError;
    if (options?.stateSpent !== undefined) this.stateSpent = options.stateSpent;
    this.retryable = options?.retryable ?? false;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface AtumIdClient {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly endpoints: Readonly<{
    authorizationEndpoint: string;
    tokenEndpoint: string;
    jwksUri: string;
    linkCompleteUrl: string;
    linkStatusUrl: string;
  }>;
  beginAuthorization(options?: BeginAuthorizationOptions): Promise<BeginAuthorizationResult>;
  handleCallback(params: HandleCallbackParams): Promise<AtumIdCallbackResult>;
  completeLink(params: CompleteLinkParams): Promise<AtumIdLinkCompleteReceipt>;
  checkClaimStatus(params: CheckClaimStatusParams): Promise<AtumIdClaimStatusResult>;
}
