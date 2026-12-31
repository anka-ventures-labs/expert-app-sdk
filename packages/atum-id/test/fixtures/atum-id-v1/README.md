# `atum.id/1` — Log in with Atum for external web apps

**FROZEN_G1 · 2026-12-31 · revision 2.** This immutable pack fixes the private G1 wire contract
for the provider, relying parties and WS-P1. Amend it in a new version directory. Registration,
migration, real MAS verification and rollout are separate steps.

`contract.json` is the machine-readable contract and wins over this summary. `vectors.json` holds the positive
and negative vectors. Both are pinned by `PINNED-SHA256`.

```bash
(cd spec/atum-id/v1 && shasum -a 256 -c PINNED-SHA256)   # exact bytes
node spec/atum-id/v1/verify.mjs                         # pins, contract, every vector; needs no install
```

## What it is

One confidential web journey. An app (the relying party, first Moon) sends the browser to Atum ID. Atum ID
authenticates the person only through the existing account service, shows the account and the app, records an
explicit decision, and returns a five-minute, app-specific identity plus a short opaque access token. For a new
person the app reserves one local account, creates a bound `atum.claims/2` claim and completes the link over an
authenticated back channel. **Only a signed lifecycle event at the token's epoch releases an app session.** A
token, a receipt, a shadow or a pending claim never does.

| Item | Pinned value |
|---|---|
| Issuer | `https://id.atumplatform.com/`, compared byte for byte including the trailing slash |
| Endpoints | `authorize`, `token`, `jwks`, `link/complete`, `link/status`, `upstream/callback`, each the issuer plus that path |
| Profile | ES256 only (P-256, SHA-256). A closed profile, not a general OpenID Connect certification claim |
| Flow | authorization code, response mode `query`, PKCE `S256` mandatory, `state` and `nonce` mandatory |
| Scope | exactly `openid`. No email, profile, phone or offline scope, no claims parameter, no UserInfo |
| Client | one static confidential web client per app per environment, one exact https redirect URI, no secret |
| Client authentication | `private_key_jwt`, ES256, reviewed static public JWKs |
| Subject | pairwise, `^ps_[A-Za-z0-9_-]{43}$`, the same token the launch and lifecycle contracts carry |
| Ceilings | code 60 s, access token and ID token 300 s, interaction and session 600 s, client assertion 60 s, clock skew 60 s |
| Off | refresh, UserInfo, registration, introspection, revocation, end session, device, pushed requests, CIBA, token exchange, client credentials, implicit and hybrid, request objects, development interactions |

Discovery is an exact allowlist (`discovery.required` plus `discovery.optional_pinned`); any other key fails.
Each forbidden endpoint is probed with valid methods and credentials and answers 404, advertised or not.

## Authorization request

`GET <issuer>authorize` with exactly `client_id`, `response_type=code`, `redirect_uri`, `scope=openid`, `state`,
`nonce`, `code_challenge`, `code_challenge_method=S256`, and optionally `response_mode=query`. `state` and `nonce`
are opaque base64url values of 43 to 128 characters, so neither can carry a URL or personal data. `prompt`,
`max_age`, `claims`, `resource`, `login_hint` and every other parameter are refused.

The checks run in a fixed order (`authorization_request.evaluation_order`), so each fault has one answer:

- **Rendered, never redirected** (steps A1–A7): wrong method, malformed or repeated parameters, an unknown,
  disabled or dark client, a `redirect_uri` that is not byte-equal to the registered one, a response type other
  than `code`, a response mode other than `query`. The page carries the code in the `Atum-Id-Error` header. No
  interaction, cookie or upstream request is made. Unknown, disabled and dark clients are indistinguishable.
- **Redirected to the verified redirect URI** (steps B1–B7 and every later refusal) with `error`, `iss` and the
  request's `state`: `request_not_supported`, `request_uri_not_supported`, `registration_not_supported`,
  `invalid_scope`, `invalid_request`, and after identity verification `access_denied`,
  `temporarily_unavailable` or `server_error`.

Success is a 303 to the registered redirect URI with exactly `code`, `state` and `iss`.

## Browser contract

- **Cookies.** Every cookie from the Atum ID origin is `__Host-` prefixed, `Secure`, `HttpOnly`, `Path=/`,
  `SameSite=Lax`, with no `Domain`, and lives at most 600 seconds. A cookie is only a browser handle. The
  interaction, the upstream transaction, the displayed account and the CSRF secret are bound to it in server
  state, keyed by interaction, so two tabs complete independently. A repeated security cookie name is refused. An
  Atum ID session cookie never skips the upstream re-entry or the decision.
- **Routes.** `authorize` → `interaction/{uid}` → the upstream provider → `upstream/callback` →
  `interaction/{uid}/consent` → `POST interaction/{uid}/decision` or `POST interaction/{uid}/switch` →
  `authorize/{uid}` → the app. Every mutation is a POST with an exact `Origin` and a one-time CSRF value bound to
  the interaction, the browser handle, the displayed account and the server-known versions. A GET never approves a grant or records a decision.
  Switch starts a new upstream transaction with `prompt=login`; an account the person did not choose is shown,
  never continued silently.
- **Upstream leg.** Every authorization re-enters the upstream provider through one static confidential client
  with one callback, scope `openid`, fresh state, nonce and S256 verifier. The upstream access token, and any
  unexpected refresh token, is revoked and discarded; a failed revocation fails closed. No upstream token,
  subject, email, name or relay address reaches an app or a log.
- **App callback.** The app accepts its callback only as a top-level GET navigation, refuses prefetch, embeds,
  repeated keys and unknown parameters, and spends the stored transaction atomically before anything else
  (`rp_callback.evaluation_order`). It requires `iss` to equal the pinned issuer on success and on error. A
  request it cannot tie to this browser's own unspent transaction changes nothing. A refusal is a 303 to a fixed
  local destination with no session cookie.

## Token endpoint and ID token

`POST <issuer>token` as a form with `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`,
`client_id`, `client_assertion_type` and `client_assertion`, checked in the fixed order of
`token_endpoint.evaluation_order`. The response has exactly `access_token`,
`token_type=Bearer`, `expires_in` (at most 300), `id_token`, and `scope=openid`. A code is single use;
of several exchanges exactly one wins, and a second presentation revokes the grant and its completion authority.

The ID token header is `alg=ES256` and a `kid` from the pinned issuer JWKS with no `typ`. The
claim allowlist is closed:

| Claim | Rule |
|---|---|
| `iss` | the pinned issuer |
| `aud` | the app's own `client_id` as one string; an array is refused |
| `sub` | `^ps_[A-Za-z0-9_-]{43}$`, from the principal's primary pair; never derived or reassigned |
| `iat`, `exp` | integers; `exp` at most `iat` + 300 |
| `nonce` | the stored transaction's nonce |
| `atum_installation_id` | lowercase UUID of that pair's installation |
| `atum_link_state` | `never_linked`, `linked` or `unlinked` |
| `atum_link_epoch` | `0` exactly for `never_linked`; `1`…`2147483647` otherwise |
| `atum_link_attempt` | 43 base64url characters, present exactly for `never_linked`; a correlation value with no account authority |

Every other claim is refused, in particular `at_hash`, `auth_time`, `azp`, `sid`, `email`, `phone`, `phone_number`, `preferred_username`,
`name`, `picture`, `jti`, and any principal, upstream or matching identifier. The signature is verified over the
received bytes before the payload is parsed. The order of checks and the reason for each refusal are in
`id_token.verification_order`.

The access token is opaque (never a JWT). Its only resource is `link/complete`, and it carries completion
authority only when the state is `never_linked`.

## Client assertions

Three RFC 7523 assertion kinds, ES256, each with `iss = sub = client_id`, one string `aud`, `exp ≤ iat + 60`, and a
`jti` that is single use per client across all three kinds, across processes and restarts. They are never
interchangeable:

| Kind | Header `typ` | `aud` | Extra claim |
|---|---|---|---|
| token endpoint | absent or `JWT` | `<issuer>token` | none (`nbf` allowed) |
| link completion | `atum-id-link-complete+jwt` | `<issuer>link/complete` | `atum_request_digest` |
| link status | `atum-id-link-status+jwt` | `<issuer>link/status` | `atum_request_digest` |

Assertion validation failures answer 401 `invalid_client`. An unsupported token form
`client_assertion_type` is a malformed request (400). Assertion expiry is strict, `iat` can be at
most five seconds ahead and a supplied `nbf` must already have passed.

## `POST /link/complete`

Server to server only. The request needs **both** credentials: `Authorization: Bearer <opaque access token>` of
the consented `never_linked` grant, and a fresh link-completion assertion. The form has exactly `client_id`,
`client_assertion_type`, `client_assertion`, `claim_id` and `claim_token`. No cookie, no `Origin` header, no query
string, no CORS.

The assertion signs `atum_request_digest`, the lowercase hex SHA-256 of these UTF-8 lines, each followed by one LF
(0x0A), including the last, with no CR and no byte order mark:

```text
atum.id/1 link.complete
POST
https://id.atumplatform.com/link/complete
<lowercase hex SHA-256 of the UTF-8 access token>
<claim_id, lowercase UUID>
<lowercase hex SHA-256 of the UTF-8 claim_token>
```

The first line is a domain separator. The service recomputes the digest from the request it received. The two
inner digests follow the shell's existing convention (`linkInitiationTokenHash`, `claimTokenHash`). `vectors.json`
pins the exact bytes and digests, and the digests that common wrong encodings would produce.

One commit writes one receipt, one canonical redemption and one lifecycle outbox transition. The answer is 200
with exactly `{"claim_id","installation_id","link_epoch"}`. An exact retry with a **new** assertion and the same
token, claim id and claim token returns the same receipt bytes while the token is unexpired. A receipt is never a
session and never revives an expired bearer.

| Error | HTTP | Meaning |
|---|---:|---|
| `invalid_request` | 400, 405 | transport or form is malformed |
| `invalid_token` | 401 | bearer missing, malformed, unknown, expired, revoked, foreign, or without completion authority |
| `invalid_client` | 401 | client unknown, disabled or dark; assertion refused, replayed, or its digest does not match the request |
| `link_denied` | 403 | the link authority refuses; one code for every cause, which the response never names |
| `link_conflict` | 409 | a receipt exists for this grant, token or claim with other inputs |
| `rate_limited` | 429 | with `Retry-After` |
| `temporarily_unavailable` | 503 | with `Retry-After`; retry with a new assertion |
| `server_error` | 500 | outcome unknown; read link status first |

`POST /link/status` is the read-only reconciliation for a lost completion response: client assertion only, form
`claim_id` and `link_attempt`, answer `committed` (with installation and epoch), `open`, `fenced` or `unknown`.
`unknown` never means "not redeemed". It carries no account field and changes nothing.

## Web extension to `atum.claims/2`

`spec/claims/v2` is unchanged. The app still creates the claim with `POST /api/platform/identity/claims`, profile
`atum.claims/2`, its app credential and scope `identity.claim.create`. This pack adds one way to complete it:

- `link_attempt` is the verified ID token's `atum_link_attempt`, sent after the app recorded a CSRF-protected,
  authenticated choice for the exact pending new account.
- The claim token never enters a browser. There is no `/link/claim#` navigation, no handoff, no return code. The
  claim is redeemed only by `link/complete`.
- The initiation has the distinct origin `atum_id`, a null redirect, and the one-use access token digest as its
  return proof. Issue, bind, attach, consume and the guarded canonical redemption happen inside one
  `atum_id_complete_link` transaction.
- Preserved: the native return trigger and the desktop and iOS grammars for every other origin; an `atum_id`
  initiation is refused at native confirm; a native initiation is never consumed, superseded or cancelled by a
  login; no fallback to `atum.claims/1`; delivery is the unchanged `atum.app-lifecycle/2` `claim.redeemed`.

## SQL surface

Seven fixed functions in the private, unexposed schema `atum_id`, executable only by `atum_id_provider`:
`atum_id_client_states`, `atum_id_begin`, `atum_id_authorize`, `atum_id_bind_token`, `atum_id_complete_link`,
`atum_id_claim_status` and `atum_id_revoke_grant`. `contract.json` pins each signature, argument schema, result shape and refusal list.

A policy refusal is the **committed** result `{"outcome":"refused","reason":…}`, so the rate counters, replay keys
and revocations it recorded survive. Exactly two exceptions exist and write nothing: `atum_id_invalid_request`
(22023) and `atum_id_busy` (40001, retry the whole transaction). Anything else is an unknown outcome, never a
refusal. `sql.refusal_mapping` maps each reason to its HTTP answer.

## State matrix

| State | Decided by | Atum ID answer | App result |
|---|---|---|---|
| `never_linked` | link authority, at authorization | code; epoch 0, attempt, completion authority | offer existing-account sign-in or an explicit new account; session only after signed delivery |
| `linked` | link authority | code; epoch N | session only when local evidence matches subject, installation, user and epoch N |
| `unlinked` | link authority | code; epoch N | independent app reauthentication and explicit reconnect; never a new account |
| `disabled` | client status, every boundary | rendered `invalid_client`; 401 at token and completion | no creation; other sign-in methods; unspent grants fenced |
| `dark` | client status, every boundary | the same as an unknown client | entry hidden; direct starts refused |
| `cohort_denied` | after identity verification | redirect `access_denied`; no principal created | refusal without a reason |
| `outage` | bounded timeouts | redirect `temporarily_unavailable`, or 503 | retryable message; nothing created; unknown outcomes stay pending |
| `pending_delivery` | the app | code or receipt | pending page with bounded retry; no session |
| `conflict` | the app, under its lock | code | refusal; no creation, no cookies, no disclosure of another account |

## Vectors

`vectors.json` covers `N-A1..A8`, `N-T1..T7`, `N-E1..E2`, `N-C1..C5`, `N-K1..K2`, `N-U1..U6`, `N-L1..L5` and
`N-O1`. Each negative names one fault, one HTTP status, one error code and whether a redirect is allowed.

- Signed ID tokens, client assertions, request digests, authorization requests, app callbacks, discovery
  documents and token responses are decided by the reference functions in `verify.mjs`, which read their rules
  from `contract.json`. A provider or app proves conformance by producing or accepting every `accept` vector and
  refusing every other vector with the stated reason or response.
- `scenario` vectors are stateful cases for the real pinned provider with a recording fake upstream provider:
  replay, races, restarts, rotation, upstream faults, swaps and the native regression.

Every key and value is synthetic and labelled `TEST_ONLY_SYNTHETIC`. Private keys are published on purpose, each
derived from its seed, and signatures are deterministic (RFC 6979), so `node verify.mjs --rederive` reproduces
every JWT byte for byte. The fixture issuer is `https://id.atum.example/`. None of it may be configured anywhere
deployed.

## G1 freeze

The proof used two live synthetic RPs, a cohort and two inactive registrations, disposable
authority tables, an encrypted in-process vault and a recording fake MAS over HTTPS.
`g1.proof` identifies the original provider commit and the assembled Git tree under
`apps/atum-id`. Run `pnpm --filter @atum/atum-id test:g1`, then
`ATUM_ID_REQUIRE_LIVE_OP=true pnpm --filter @atum/atum-id test:conformance` and
`pnpm --filter @atum/atum-id test:e2e` with Node 24, OpenSSL 3 and Chrome installed.
The harness passed five groups. Conformance passed 41 tests including all 39 original tests.
Chrome passed one two-tab test. Neither suite skipped a case. G2 still needs PG17 persistence,
cross-process concurrency, rollback and privileges. The 32 scenario vectors describe acceptance
cases, including later SQL and RP evidence. The offline verifier checks their structure.

| Decision | Resolution |
|---|---|
| G1-01 | oidc-provider 9.16.4 serves /authorize, /token and /jwks. Discovery is limited to the pinned fields. Every forbidden method and path in the probe matrix returned 404. |
| G1-02 | ID token headers contain alg and kid only. The signer omits at_hash, auth_time, azp, sid and jti. The response contains access_token, expires_in, id_token, scope=openid and token_type=Bearer only. |
| G1-03 | All 67 authorization vectors matched. A1–A7 render locally without cookies, including duplicate keys and unsupported response modes. B1–B7 redirect only to the verified URI. App prompts are refused. |
| G1-04 | Chrome 159 accepted both signed interaction and resume pairs for two tabs, then retained only the session pair. All names, the per-UID suffix and the .sig companions are pinned in browser.cookies. |
| G1-05 | openid-client 6.8.8 PrivateKeyJwt defaults to the bare issuer without typ. Use its public modifyAssertion hook to set the scalar aud to the exact token URL before signing. This exchange succeeded. |
| G1-06 | Interaction UID, authorization code and opaque access token each contain exactly 43 unpadded base64url characters. |
| G1-07 | Seven fixed functions are required. The adapter calls atum_id_revoke_grant before deleting grant state on destruction or reuse. Authority checks enforce expiry independently of cleanup. |
| G1-08 | WS-P4 fixes MAS client 01MGATVM7D4N2P9Q6R8S3V5W7X and the single upstream callback. Reserve moon-web for the first production RP. No production RP was registered or enabled at G1. |
| G1-09 | Chrome 159 followed both decision and switch redirects. Consent alone uses same-origin referrers and form-action restricted to self, the registered RP origin and configured MAS origin. Callback, error and token responses use no-referrer. |
| G1-10 | Authentication, unsupported grant and PKCE refusals precede consumption. Corrected requests with fresh assertions succeeded. Successful exchange consumes the code. Subsequent valid reuse revokes the grant and completion authority. |
| G1-11 | Only the exact scalar https://id.atumplatform.com/token is accepted in production. Fixture issuers substitute their own origin. Bare issuer, arrays and either link audience are invalid for token authentication. |

A consent GET may select `?lang=vi` or `?lang=en`. A language change rotates the screen CSRF
value and binds the new locale and digest, including the displayed legal placeholders. Switching
accounts retains that selection. Local CSS and SVG are the only cacheable UI assets.

The seven existing packs this contract relies on are cross-pinned in `related_contracts` and re-checked by
`verify.mjs`: `claims/v2`, `claims/v2.1`, `lifecycle/v2`, `app-launch/v1`, `app-launch/v2`, `apple-identity/v1`
and `account-deletion/v1`. They are unchanged.
