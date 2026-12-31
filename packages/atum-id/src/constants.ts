export const ATUM_ID_PROFILE = "atum.id/1" as const;
export const ATUM_ID_PRODUCTION_ISSUER = "https://id.atumplatform.com/" as const;
export const ATUM_ID_CLIENT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" as const;
export const ATUM_ID_LINK_COMPLETE_ASSERTION_TYP = "atum-id-link-complete+jwt" as const;
export const ATUM_ID_LINK_STATUS_ASSERTION_TYP = "atum-id-link-status+jwt" as const;
export const ATUM_ID_LINK_COMPLETE_DOMAIN = "atum.id/1 link.complete" as const;
export const ATUM_ID_LINK_STATUS_DOMAIN = "atum.id/1 link.status" as const;
export const ATUM_ID_RP_BINDING_COOKIE = "__Host-atum-id-rp" as const;
export const ATUM_ID_SCOPE = "openid" as const;

export const ATUM_ID_PARAMETERS = Object.freeze({
  authorizationCodeTtlSecondsMax: 60,
  accessTokenTtlSecondsMax: 300,
  idTokenLifetimeSecondsMax: 300,
  opInteractionTtlSecondsMax: 600,
  opSessionTtlSecondsMax: 600,
  rpTransactionTtlSecondsMax: 600,
  clientAssertionLifetimeSecondsMax: 60,
  clockSkewSecondsMax: 60,
  assertionFutureSkewSecondsMax: 5,
  authorizationQueryBytesMax: 2_048,
  jwtBytesMax: 4_096,
  formBodyBytesMax: 8_192,
  jwksKeysMax: 3,
  jwksCacheSecondsMax: 300,
  jwksRefreshIntervalSecondsMin: 60,
  jwksStaleFailClosedSeconds: 900,
  linkEpochMax: 2_147_483_647,
} as const);

export const ATUM_ID_JWT_HEADER_ALLOWLIST = Object.freeze(["alg", "kid", "typ"] as const);

export const ATUM_ID_TOKEN_CLAIM_ALLOWLIST = Object.freeze([
  "iss",
  "aud",
  "sub",
  "iat",
  "exp",
  "nonce",
  "atum_installation_id",
  "atum_link_state",
  "atum_link_epoch",
  "atum_link_attempt",
] as const);

export const ATUM_ID_TOKEN_REQUIRED_CLAIMS = Object.freeze([
  "iss",
  "aud",
  "sub",
  "iat",
  "exp",
  "nonce",
  "atum_installation_id",
  "atum_link_state",
  "atum_link_epoch",
] as const);

export const ATUM_ID_CALLBACK_ALLOWED_PARAMS = Object.freeze([
  "code",
  "state",
  "iss",
  "error",
  "error_description",
] as const);

export const ATUM_ID_LINK_STATES = Object.freeze([
  "never_linked",
  "linked",
  "unlinked",
] as const);

export const B64U_PATTERN = /^[A-Za-z0-9_-]*$/u;
export const B64U43_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const HEX64_PATTERN = /^[0-9a-f]{64}$/u;
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const CLIENT_ID_PATTERN = /^[a-z][a-z0-9-]{2,62}$/u;
export const KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
export const PAIRWISE_SUBJECT_PATTERN = /^ps_[A-Za-z0-9_-]{43}$/u;
export const STATE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
export const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/u;
export const AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const OPAQUE_ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const JTI_PATTERN = /^[A-Za-z0-9_-]{22,128}$/u;
export const HTTPS_ISSUER_PATTERN = /^https:\/\/[a-z0-9.-]{1,253}\/$/u;
export const LOCAL_TEST_ISSUER_PATTERN =
  /^https:\/\/(?:127\.0\.0\.1|localhost)(?::[1-9][0-9]{0,4})?\/$/u;
export const REDIRECT_URI_PATTERN =
  /^https:\/\/[a-z0-9.-]{1,253}(?:\/[A-Za-z0-9._~/-]{0,200})?$/u;
export const LOCAL_TEST_REDIRECT_URI_PATTERN =
  /^https:\/\/(?:127\.0\.0\.1|localhost)(?::[1-9][0-9]{0,4})?(?:\/[A-Za-z0-9._~/-]{0,200})?$/u;
export const DESTINATION_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
export const NUMERIC_DATE_MAX = 4_102_444_800;

export const ATUM_ID_DISCOVERY_REQUIRED_DEFAULTS = Object.freeze({
  response_types_supported: ["code"],
  response_modes_supported: ["query"],
  grant_types_supported: ["authorization_code"],
  subject_types_supported: ["pairwise"],
  id_token_signing_alg_values_supported: ["ES256"],
  scopes_supported: ["openid"],
  token_endpoint_auth_methods_supported: ["private_key_jwt"],
  token_endpoint_auth_signing_alg_values_supported: ["ES256"],
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
} as const);

export const ATUM_ID_DISCOVERY_OPTIONAL_PINNED = Object.freeze({
  claims_supported: [
    "atum_installation_id",
    "atum_link_attempt",
    "atum_link_epoch",
    "atum_link_state",
    "aud",
    "exp",
    "iat",
    "iss",
    "nonce",
    "sub",
  ],
  claim_types_supported: ["normal"],
  claims_parameter_supported: false,
  request_parameter_supported: false,
  request_uri_parameter_supported: false,
} as const);
