import {
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  clockSkew,
  Configuration,
  customFetch,
  enableNonRepudiationChecks,
  modifyAssertion,
  PrivateKeyJwt,
} from "openid-client";

import {
  ATUM_ID_CLIENT_ASSERTION_TYPE,
  ATUM_ID_PARAMETERS,
  ATUM_ID_PRODUCTION_ISSUER,
  ATUM_ID_SCOPE,
  B64U43_PATTERN,
  CLIENT_ID_PATTERN,
  DESTINATION_KEY_PATTERN,
  HTTPS_ISSUER_PATTERN,
  LOCAL_TEST_ISSUER_PATTERN,
  LOCAL_TEST_REDIRECT_URI_PATTERN,
  OPAQUE_ACCESS_TOKEN_PATTERN,
  REDIRECT_URI_PATTERN,
  UUID_PATTERN,
} from "./constants.js";
import {
  computeLinkCompleteRequestDigest,
  computeLinkStatusRequestDigest,
  hasOwn,
  isValidPrivateJwk,
  parseStrictJsonObject,
  randomBase64url,
  sha256Hex,
  signLinkClientAssertion,
  validateOpJwks,
} from "./crypto.js";
import { assertServerOnly } from "./server-only.js";
import {
  AtumIdError,
  type AtumIdAuthorizationTransaction,
  type AtumIdCallbackRequestLike,
  type AtumIdCallbackResult,
  type AtumIdClaimStatusResult,
  type AtumIdClient,
  type AtumIdClientConfig,
  type AtumIdErrorCode,
  type AtumIdJwks,
  type AtumIdLinkCompleteReceipt,
  type BeginAuthorizationOptions,
  type BeginAuthorizationResult,
  type CheckClaimStatusParams,
  type CompleteLinkParams,
  type HandleCallbackParams,
} from "./types.js";
import {
  parseStrictFormUrlEncoded,
  validateCallbackRequest,
  validateTokenResponseBody,
  verifyIdToken,
} from "./validators.js";

const DEFAULT_TIMEOUT_MS = 8_000;
const LINK_COMPLETE_ERRORS = new Set<AtumIdErrorCode>([
  "invalid_request",
  "invalid_token",
  "invalid_client",
  "link_denied",
  "link_conflict",
  "rate_limited",
  "temporarily_unavailable",
  "server_error",
]);
const LINK_STATUS_ERRORS = new Set<AtumIdErrorCode>([
  "invalid_request",
  "invalid_client",
  "rate_limited",
  "temporarily_unavailable",
  "server_error",
]);

function validateIssuer(issuer: string, allowLocalTestEndpoints: boolean): string {
  const valid =
    HTTPS_ISSUER_PATTERN.test(issuer) ||
    (allowLocalTestEndpoints && LOCAL_TEST_ISSUER_PATTERN.test(issuer));
  if (!valid) {
    throw new AtumIdError(
      "invalid_configuration",
      `Invalid Atum ID issuer "${issuer}": must be an exact canonical HTTPS origin with trailing slash`,
    );
  }
  const parsed = new URL(issuer);
  if (
    parsed.protocol !== "https:" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new AtumIdError("invalid_configuration", "Invalid Atum ID issuer URL");
  }
  if (
    !allowLocalTestEndpoints &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname.endsWith(".localhost"))
  ) {
    throw new AtumIdError("invalid_configuration", "Loopback issuer is forbidden in production");
  }
  return issuer;
}

function validateRedirectUri(redirectUri: string, allowLocalTestEndpoints: boolean): string {
  const valid =
    REDIRECT_URI_PATTERN.test(redirectUri) ||
    (allowLocalTestEndpoints && LOCAL_TEST_REDIRECT_URI_PATTERN.test(redirectUri));
  if (!valid) {
    throw new AtumIdError(
      "invalid_configuration",
      "redirectUri must be an exact HTTPS URL with lowercase host and no query, fragment, percent-encoding, or userinfo",
    );
  }
  const parsed = new URL(redirectUri);
  if (
    parsed.protocol !== "https:" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    redirectUri.includes("%") ||
    redirectUri.includes("..") ||
    /\/\.\/|\/\.$/.test(parsed.pathname)
  ) {
    throw new AtumIdError("invalid_configuration", "Invalid redirectUri");
  }
  if (
    !allowLocalTestEndpoints &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname.endsWith(".localhost"))
  ) {
    throw new AtumIdError(
      "invalid_configuration",
      "Loopback redirectUri is forbidden in production",
    );
  }
  return redirectUri;
}

function headersToRecord(
  headers: Headers | Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string | undefined> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const out: Record<string, string | undefined> = {};
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^[0-9]{1,6}$/u.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  return undefined;
}

function extractRawQuery(urlString: string): string {
  const hashIndex = urlString.indexOf("#");
  const withoutHash = hashIndex === -1 ? urlString : urlString.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  return queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1);
}

function resolveCallbackRequest(params: HandleCallbackParams): {
  readonly method: string;
  readonly rawQuery: string;
  readonly headers: Record<string, string | undefined>;
} {
  if (params.request) {
    const req = params.request as Request | AtumIdCallbackRequestLike;
    return {
      method: req.method,
      rawQuery: extractRawQuery(req.url),
      headers: headersToRecord(req.headers),
    };
  }
  if (params.callbackUrl !== undefined) {
    const urlText =
      params.callbackUrl instanceof URL ? params.callbackUrl.href : params.callbackUrl;
    return {
      method: "GET",
      rawQuery: extractRawQuery(urlText),
      headers: headersToRecord(params.headers),
    };
  }
  throw new AtumIdError(
    "invalid_request",
    "handleCallback requires either `request` or `callbackUrl`",
  );
}

function extractStateFromRawQuery(rawQuery: string): string | null {
  const pairs = parseStrictFormUrlEncoded(rawQuery);
  if (!pairs) return null;
  const names = pairs.map(([name]) => name);
  if (new Set(names).size !== names.length) return null;
  const entry = pairs.find(([name]) => name === "state");
  return entry ? entry[1] : null;
}

/**
 * Create a server-only Atum ID (`atum.id/1`) relying party client.
 *
 * Uses `openid-client` 6.8.8 (`buildAuthorizationUrl`, `calculatePKCECodeChallenge`,
 * `PrivateKeyJwt` with `modifyAssertion`, `enableNonRepudiationChecks`) and `jose` 6.3.1
 * for strict ES256 signature verification and back-channel client assertions.
 */
export function createAtumIdClient(config: AtumIdClientConfig): AtumIdClient {
  assertServerOnly();

  const allowLocalTest = Boolean(config.allowLocalTestEndpoints);
  const issuer = validateIssuer(config.issuer ?? ATUM_ID_PRODUCTION_ISSUER, allowLocalTest);

  if (typeof config.clientId !== "string" || !CLIENT_ID_PATTERN.test(config.clientId)) {
    throw new AtumIdError(
      "invalid_configuration",
      "clientId must be a scalar string matching ^[a-z][a-z0-9-]{2,62}$",
    );
  }
  const clientId = config.clientId;
  const redirectUri = validateRedirectUri(config.redirectUri, allowLocalTest);

  if (!isValidPrivateJwk(config.clientPrivateJwk)) {
    throw new AtumIdError(
      "invalid_configuration",
      "clientPrivateJwk must be a valid ES256 P-256 private JWK with kid, alg, use=sig, x, y, and d",
    );
  }
  const clientPrivateJwk = Object.freeze({ ...config.clientPrivateJwk });

  if (!config.opJwks && !config.fetchOpJwks) {
    throw new AtumIdError(
      "invalid_configuration",
      "Provide pinned `opJwks` or explicitly enable `fetchOpJwks: true`",
    );
  }
  const pinnedOpJwks = config.opJwks ? validateOpJwks(config.opJwks) : null;

  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    throw new AtumIdError("invalid_configuration", "timeoutMs must be an integer between 100 and 60000");
  }

  const fetchImpl = config.fetch ?? globalThis.fetch;
  const nowMs = config.now ?? Date.now;
  const nowSeconds = (): number => Math.floor(nowMs() / 1_000);

  const endpoints = Object.freeze({
    authorizationEndpoint: `${issuer}authorize`,
    tokenEndpoint: `${issuer}token`,
    jwksUri: `${issuer}jwks`,
    linkCompleteUrl: `${issuer}link/complete`,
    linkStatusUrl: `${issuer}link/status`,
  });

  // Lazy-imported WebCrypto signing key for openid-client PrivateKeyJwt
  let cachedCryptoKeyPromise: Promise<CryptoKey> | null = null;
  const getSigningCryptoKey = (): Promise<CryptoKey> => {
    if (!cachedCryptoKeyPromise) {
      cachedCryptoKeyPromise = crypto.subtle.importKey(
        "jwk",
        clientPrivateJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
    }
    return cachedCryptoKeyPromise;
  };

  // Bounded-TTL OP JWKS cache (only used when fetchOpJwks: true and no static opJwks)
  let cachedJwks: AtumIdJwks | null = pinnedOpJwks;
  let cachedJwksFetchedAtSec = pinnedOpJwks ? Number.POSITIVE_INFINITY : 0;
  let lastRefreshAttemptSec = -Infinity;
  let refreshInFlight: Promise<void> | undefined;

  async function refreshOpJwks(): Promise<void> {
    try {
      const res = await fetchImpl(endpoints.jwksUri, {
        method: "GET",
        headers: { accept: "application/json" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return;
      cachedJwks = validateOpJwks(parseStrictJsonObject(await res.text()));
      cachedJwksFetchedAtSec = nowSeconds();
    } catch {
      // The caller checks the last successful fetch after the request settles.
    }
  }

  async function resolveOpJwks(forceRefreshForUnknownKid = false): Promise<AtumIdJwks> {
    if (pinnedOpJwks) return pinnedOpJwks;

    const currentSec = nowSeconds();
    const isFresh =
      cachedJwks !== null &&
      currentSec - cachedJwksFetchedAtSec < ATUM_ID_PARAMETERS.jwksCacheSecondsMax;

    const canRefresh =
      currentSec - lastRefreshAttemptSec >= ATUM_ID_PARAMETERS.jwksRefreshIntervalSecondsMin;

    // One refresh per interval, including outages and concurrent unknown kids.
    if (!refreshInFlight && canRefresh && (!isFresh || forceRefreshForUnknownKid)) {
      lastRefreshAttemptSec = currentSec;
      refreshInFlight = refreshOpJwks().finally(() => { refreshInFlight = undefined; });
    }
    if (refreshInFlight) await refreshInFlight;

    if (
      cachedJwks !== null &&
      nowSeconds() - cachedJwksFetchedAtSec <= ATUM_ID_PARAMETERS.jwksStaleFailClosedSeconds
    ) {
      return cachedJwks;
    }
    throw new AtumIdError(
      cachedJwks === null ? "jwks_unavailable" : "jwks_stale",
      "Atum ID OP JWKS is unavailable or past the fail-closed staleness window",
      { status: 503, retryable: true },
    );
  }

  async function buildOidcConfiguration(): Promise<{
    readonly oidcConfig: Configuration;
    readonly clientAuth: ReturnType<typeof PrivateKeyJwt>;
  }> {
    const signingKey = await getSigningCryptoKey();
    const skewSec = config.now
      ? Math.floor(config.now() / 1_000) - Math.floor(Date.now() / 1_000)
      : 0;

    // Frozen G1-05 & G1-11: openid-client PrivateKeyJwt defaults aud to bare issuer;
    // use modifyAssertion to pin scalar aud to exact <issuer>token!
    const clientAuth = PrivateKeyJwt(
      { key: signingKey, kid: clientPrivateJwk.kid },
      {
        [modifyAssertion](_header, payload) {
          payload.aud = endpoints.tokenEndpoint;
          if (config.now) {
            const current = nowSeconds();
            payload.iat = current;
            payload.nbf = current;
            payload.exp = current + ATUM_ID_PARAMETERS.clientAssertionLifetimeSecondsMax;
          }
        },
      },
    );

    const oidcConfig = new Configuration(
      {
        issuer,
        authorization_endpoint: endpoints.authorizationEndpoint,
        token_endpoint: endpoints.tokenEndpoint,
        jwks_uri: endpoints.jwksUri,
        authorization_response_iss_parameter_supported: true,
        id_token_signing_alg_values_supported: ["ES256"],
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
        token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      },
      clientId,
      {
        redirect_uris: [redirectUri],
        id_token_signed_response_alg: "ES256",
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_signing_alg: "ES256",
        ...(skewSec === 0 ? {} : { [clockSkew]: skewSec }),
      },
      clientAuth,
    );
    enableNonRepudiationChecks(oidcConfig);
    oidcConfig[customFetch] = (url, init) => {
      const requestInit: RequestInit = {
        method: init.method,
        headers: init.headers,
        redirect: init.redirect,
        ...(init.body === undefined
          ? {}
          : {
              body:
                init.body instanceof Uint8Array
                  ? new Uint8Array(init.body)
                  : init.body,
            }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      };
      return fetchImpl(url, requestInit);
    };
    oidcConfig.timeout = Math.ceil(timeoutMs / 1_000);

    return { oidcConfig, clientAuth };
  }

  async function beginAuthorization(
    options?: BeginAuthorizationOptions,
  ): Promise<BeginAuthorizationResult> {
    const ttlSeconds = options?.ttlSeconds ?? ATUM_ID_PARAMETERS.rpTransactionTtlSecondsMax;
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > ATUM_ID_PARAMETERS.rpTransactionTtlSecondsMax
    ) {
      throw new AtumIdError(
        "invalid_request",
        `ttlSeconds must be an integer between 1 and ${ATUM_ID_PARAMETERS.rpTransactionTtlSecondsMax}`,
      );
    }
    if (
      options?.destination !== undefined &&
      !DESTINATION_KEY_PATTERN.test(options.destination)
    ) {
      throw new AtumIdError(
        "invalid_request",
        "destination must be an approved local destination key matching ^[a-z][a-z0-9_-]{0,31}$",
      );
    }

    const state = randomBase64url(32);
    const nonce = randomBase64url(32);
    const codeVerifier = randomBase64url(32);
    const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);

    const { oidcConfig } = await buildOidcConfiguration();
    const url = buildAuthorizationUrl(oidcConfig, {
      redirect_uri: redirectUri,
      scope: ATUM_ID_SCOPE,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    const createdAt = nowMs();
    const transaction: AtumIdAuthorizationTransaction = Object.freeze({
      version: 1,
      issuer,
      clientId,
      redirectUri,
      state,
      nonce,
      codeVerifier,
      codeChallenge,
      createdAt,
      expiresAt: createdAt + ttlSeconds * 1_000,
      ...(options?.intent === undefined ? {} : { intent: options.intent }),
      ...(options?.destination === undefined ? {} : { destination: options.destination }),
      ...(options?.browserBindingId === undefined
        ? {}
        : { browserBindingId: options.browserBindingId }),
    });

    return Object.freeze({
      authorizationUrl: url.href,
      transaction,
    });
  }

  async function handleCallback(params: HandleCallbackParams): Promise<AtumIdCallbackResult> {
    const incoming = resolveCallbackRequest(params);
    const candidateState = extractStateFromRawQuery(incoming.rawQuery);

    let bindingState: "match" | "missing" | "duplicate" | "mismatch" = "match";
    let txState: "valid" | "unknown" | "spent" | "expired" = "valid";
    let spentTransaction: AtumIdAuthorizationTransaction | null = null;

    if (params.consumeTransaction) {
      if (params.duplicateBrowserBindingCookie) {
        bindingState = "duplicate";
      } else if (!params.browserBindingId || params.browserBindingId.trim() === "") {
        bindingState = "missing";
      } else if (candidateState !== null) {
        // Pre-validate C1..C4 before spending transaction so malformed/non-navigation requests never spend state!
        const precheck = validateCallbackRequest(
          { method: incoming.method, query: incoming.rawQuery, headers: incoming.headers },
          { binding: "match", transaction: "valid" },
          issuer,
        );
        if (precheck.outcome === "reject" && !precheck.stateSpent) {
          throw new AtumIdError("callback_rejected", `Callback rejected: ${precheck.reason}`, {
            status: precheck.reason === "method_not_get" ? 405 : 400,
            reason: precheck.reason,
            stateSpent: false,
          });
        }
        const consumed = await params.consumeTransaction(candidateState, params.browserBindingId);
        if (consumed.status === "ok") {
          spentTransaction = consumed.transaction;
          if (spentTransaction.expiresAt <= nowMs()) {
            txState = "expired";
            spentTransaction = null;
          }
        } else if (consumed.status === "binding_mismatch") {
          bindingState = "mismatch";
        } else {
          txState = consumed.status;
        }
      }
    } else if (params.transaction) {
      const tx = params.transaction;
      if (params.duplicateBrowserBindingCookie) {
        bindingState = "duplicate";
      } else if (tx.browserBindingId !== undefined) {
        if (!params.browserBindingId) {
          bindingState = "missing";
        } else if (params.browserBindingId !== tx.browserBindingId) {
          bindingState = "mismatch";
        }
      }
      if (candidateState !== tx.state) {
        txState = "unknown";
      } else if (tx.expiresAt <= nowMs()) {
        txState = "expired";
      } else {
        spentTransaction = tx;
      }
    } else {
      throw new AtumIdError(
        "invalid_request",
        "handleCallback requires either `consumeTransaction` or `transaction`",
      );
    }

    const validation = validateCallbackRequest(
      { method: incoming.method, query: incoming.rawQuery, headers: incoming.headers },
      { binding: bindingState, transaction: txState },
      issuer,
    );

    if (validation.outcome === "reject") {
      if (validation.reason === "authorization_error") {
        throw new AtumIdError(
          "authorization_error",
          `Authorization server returned error: ${validation.oauthError ?? "unknown"}`,
          {
            status: 400,
            reason: validation.reason,
            oauthError: validation.oauthError,
            stateSpent: validation.stateSpent,
            retryable: validation.oauthError === "temporarily_unavailable",
          },
        );
      }
      throw new AtumIdError("callback_rejected", `Callback rejected: ${validation.reason}`, {
        status: validation.reason === "method_not_get" ? 405 : 400,
        reason: validation.reason,
        stateSpent: validation.stateSpent,
      });
    }

    if (
      !spentTransaction ||
      spentTransaction.issuer !== issuer ||
      spentTransaction.clientId !== clientId ||
      spentTransaction.redirectUri !== redirectUri ||
      spentTransaction.state !== validation.state
    ) {
      throw new AtumIdError(
        "callback_rejected",
        "Stored authorization transaction does not match client configuration",
        { status: 400, reason: "state_unknown", stateSpent: true },
      );
    }

    // Build token exchange form using openid-client's PrivateKeyJwt + modifyAssertion (frozen G1-05 & G1-11)
    const { oidcConfig, clientAuth } = await buildOidcConfiguration();
    const formBody = new URLSearchParams({
      grant_type: "authorization_code",
      code: validation.code,
      redirect_uri: redirectUri,
      code_verifier: spentTransaction.codeVerifier,
    });
    const reqHeaders = new Headers({
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    });
    await clientAuth(
      oidcConfig.serverMetadata(),
      oidcConfig.clientMetadata(),
      formBody,
      reqHeaders,
    );

    let response: Response;
    try {
      response = await fetchImpl(endpoints.tokenEndpoint, {
        method: "POST",
        headers: reqHeaders,
        body: formBody.toString(),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AtumIdError(
        "temporarily_unavailable",
        "Token endpoint request failed",
        { status: 503, retryable: true, stateSpent: true, cause: error },
      );
    }

    const rawText = await response.text();
    const parsedBody = parseStrictJsonObject(rawText);

    if (response.status !== 200) {
      const oauthError =
        parsedBody && typeof parsedBody.error === "string" ? parsedBody.error : undefined;
      const retryAfterSeconds = parseRetryAfter(response.headers);
      throw new AtumIdError(
        "token_exchange_failed",
        `Token endpoint rejected code exchange (${response.status}${oauthError ? ` ${oauthError}` : ""})`,
        {
          status: response.status,
          oauthError,
          stateSpent: true,
          retryable: response.status === 429 || response.status === 503,
          retryAfterSeconds,
        },
      );
    }

    const validatedBody = validateTokenResponseBody(parsedBody);
    if (!validatedBody.ok) {
      throw new AtumIdError(
        "invalid_token_response",
        `Token response violated atum.id/1 contract: ${validatedBody.violations.join(", ")}`,
        { status: 502, reason: validatedBody.violations[0], stateSpent: true },
      );
    }

    let jwks = await resolveOpJwks(false);
    let verified = await verifyIdToken(validatedBody.body.id_token, {
      issuer,
      clientId,
      nonce: spentTransaction.nonce,
      nowSeconds: nowSeconds(),
      jwks: jwks.keys,
    });

    if (!verified.ok && verified.reason === "unknown_kid" && !pinnedOpJwks) {
      jwks = await resolveOpJwks(true);
      verified = await verifyIdToken(validatedBody.body.id_token, {
        issuer,
        clientId,
        nonce: spentTransaction.nonce,
        nowSeconds: nowSeconds(),
        jwks: jwks.keys,
      });
    }

    if (!verified.ok) {
      throw new AtumIdError(
        "id_token_invalid",
        `ID token verification failed: ${verified.reason}`,
        { status: 401, reason: verified.reason, stateSpent: true },
      );
    }

    return Object.freeze({
      claims: verified.claims,
      accessToken: validatedBody.body.access_token,
      expiresIn: validatedBody.body.expires_in,
      tokenFingerprint: sha256Hex(validatedBody.body.id_token),
      hasCompletionAuthority: verified.claims.atum_link_state === "never_linked",
    });
  }

  async function completeLink(params: CompleteLinkParams): Promise<AtumIdLinkCompleteReceipt> {
    if (!OPAQUE_ACCESS_TOKEN_PATTERN.test(params.accessToken)) {
      throw new AtumIdError("invalid_request", "accessToken must be a 43-character opaque base64url token");
    }
    if (!UUID_PATTERN.test(params.claimId)) {
      throw new AtumIdError("invalid_request", "claimId must be a lowercase UUID");
    }
    if (!B64U43_PATTERN.test(params.claimToken)) {
      throw new AtumIdError("invalid_request", "claimToken must be a 43-character base64url secret");
    }

    const requestDigest = computeLinkCompleteRequestDigest({
      url: endpoints.linkCompleteUrl,
      accessToken: params.accessToken,
      claimId: params.claimId,
      claimToken: params.claimToken,
    });

    const clientAssertion = await signLinkClientAssertion({
      kind: "link_complete",
      clientId,
      audience: endpoints.linkCompleteUrl,
      requestDigest,
      privateJwk: clientPrivateJwk,
      nowSeconds: nowSeconds(),
    });

    const body = new URLSearchParams({
      client_id: clientId,
      client_assertion_type: ATUM_ID_CLIENT_ASSERTION_TYPE,
      client_assertion: clientAssertion,
      claim_id: params.claimId,
      claim_token: params.claimToken,
    });

    let response: Response;
    try {
      response = await fetchImpl(endpoints.linkCompleteUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AtumIdError(
        "temporarily_unavailable",
        "Link completion request failed; reconcile via checkClaimStatus before retrying",
        { status: 503, retryable: true, cause: error },
      );
    }

    const parsed = parseStrictJsonObject(await response.text());
    if (response.status !== 200) {
      const errCode =
        parsed && typeof parsed.error === "string" && LINK_COMPLETE_ERRORS.has(parsed.error as AtumIdErrorCode)
          ? (parsed.error as AtumIdErrorCode)
          : "server_error";
      const retryAfterSeconds = parseRetryAfter(response.headers);
      throw new AtumIdError(errCode, `Link completion failed (${response.status} ${errCode})`, {
        status: response.status,
        oauthError: errCode,
        retryable: errCode === "rate_limited" || errCode === "temporarily_unavailable",
        retryAfterSeconds,
      });
    }

    if (
      !parsed ||
      Object.keys(parsed).length !== 3 ||
      !hasOwn(parsed, "claim_id") ||
      !hasOwn(parsed, "installation_id") ||
      !hasOwn(parsed, "link_epoch") ||
      parsed.claim_id !== params.claimId ||
      typeof parsed.installation_id !== "string" ||
      !UUID_PATTERN.test(parsed.installation_id) ||
      typeof parsed.link_epoch !== "number" ||
      !Number.isSafeInteger(parsed.link_epoch) ||
      parsed.link_epoch < 1 ||
      parsed.link_epoch > ATUM_ID_PARAMETERS.linkEpochMax
    ) {
      throw new AtumIdError(
        "invalid_response",
        "Link completion returned a malformed receipt; reconcile via checkClaimStatus",
        { status: 502, retryable: false },
      );
    }

    return Object.freeze({
      claimId: parsed.claim_id,
      installationId: parsed.installation_id,
      linkEpoch: parsed.link_epoch,
    });
  }

  async function checkClaimStatus(
    params: CheckClaimStatusParams,
  ): Promise<AtumIdClaimStatusResult> {
    if (!UUID_PATTERN.test(params.claimId)) {
      throw new AtumIdError("invalid_request", "claimId must be a lowercase UUID");
    }
    if (!B64U43_PATTERN.test(params.linkAttempt)) {
      throw new AtumIdError("invalid_request", "linkAttempt must be a 43-character base64url token");
    }

    const requestDigest = computeLinkStatusRequestDigest({
      url: endpoints.linkStatusUrl,
      claimId: params.claimId,
      linkAttempt: params.linkAttempt,
    });

    const clientAssertion = await signLinkClientAssertion({
      kind: "link_status",
      clientId,
      audience: endpoints.linkStatusUrl,
      requestDigest,
      privateJwk: clientPrivateJwk,
      nowSeconds: nowSeconds(),
    });

    const body = new URLSearchParams({
      client_id: clientId,
      client_assertion_type: ATUM_ID_CLIENT_ASSERTION_TYPE,
      client_assertion: clientAssertion,
      claim_id: params.claimId,
      link_attempt: params.linkAttempt,
    });

    let response: Response;
    try {
      response = await fetchImpl(endpoints.linkStatusUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AtumIdError(
        "temporarily_unavailable",
        "Claim status check failed; keep claim pending and retry",
        { status: 503, retryable: true, cause: error },
      );
    }

    const parsed = parseStrictJsonObject(await response.text());
    if (response.status !== 200) {
      const errCode =
        parsed && typeof parsed.error === "string" && LINK_STATUS_ERRORS.has(parsed.error as AtumIdErrorCode)
          ? (parsed.error as AtumIdErrorCode)
          : "server_error";
      const retryAfterSeconds = parseRetryAfter(response.headers);
      throw new AtumIdError(errCode, `Claim status check failed (${response.status} ${errCode})`, {
        status: response.status,
        oauthError: errCode,
        retryable: errCode === "rate_limited" || errCode === "temporarily_unavailable",
        retryAfterSeconds,
      });
    }

    if (!parsed || parsed.claim_id !== params.claimId || typeof parsed.status !== "string") {
      throw new AtumIdError("invalid_response", "Link status returned a malformed body", {
        status: 502,
      });
    }

    if (parsed.status === "committed") {
      if (
        Object.keys(parsed).length !== 4 ||
        typeof parsed.installation_id !== "string" ||
        !UUID_PATTERN.test(parsed.installation_id) ||
        typeof parsed.link_epoch !== "number" ||
        !Number.isSafeInteger(parsed.link_epoch) ||
        parsed.link_epoch < 1 ||
        parsed.link_epoch > ATUM_ID_PARAMETERS.linkEpochMax
      ) {
        throw new AtumIdError("invalid_response", "Malformed committed link status body", {
          status: 502,
        });
      }
      return Object.freeze({
        claimId: parsed.claim_id,
        status: "committed",
        installationId: parsed.installation_id,
        linkEpoch: parsed.link_epoch,
      });
    }

    if (
      (parsed.status === "open" || parsed.status === "fenced" || parsed.status === "unknown") &&
      Object.keys(parsed).length === 2
    ) {
      return Object.freeze({
        claimId: parsed.claim_id,
        status: parsed.status,
      });
    }

    throw new AtumIdError("invalid_response", "Unexpected link status response shape", {
      status: 502,
    });
  }

  return Object.freeze({
    issuer,
    clientId,
    redirectUri,
    endpoints,
    beginAuthorization,
    handleCallback,
    completeLink,
    checkClaimStatus,
  });
}
