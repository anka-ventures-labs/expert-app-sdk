# Log in with Atum (`atum.id/1`)

Add optional, server-only **Log in with Atum** sign-in to a confidential web application using [`@anka-ventures/expert-atum-id`](../packages/atum-id/README.md).

Log in with Atum is an **optional, additive** sign-in method alongside your app's existing login options (email/OTP, passkey, Google, Apple, etc.). It uses a closed ES256 OpenID Connect profile (`atum.id/1`) backed by `https://id.atumplatform.com/` so users can sign in or link an app account without exposing email addresses, phone numbers, or upstream OAuth tokens to your application.

---

## Why Atum never shares email or phone by default

- **Scope is strictly `openid`.** Atum ID refuses `email`, `profile`, `phone`, `offline_access`, `claims`, and UserInfo requests.
- **Pairwise pseudonymous subjects (`ps_…`).** Each user receives a distinct, immutable, app-specific `sub` matching `^ps_[A-Za-z0-9_-]{43}$` paired with an `atum_installation_id` UUID. Two apps cannot correlate the same person by subject.
- **No account guessing or silent merges.** Never infer or merge a local account from an email, phone, name, or matching hint. Returning users match strictly on `(sub, atum_installation_id)` against a verified active link at the signed `atum_link_epoch`.
- **Zero incremental Google/Apple OAuth surface for your web app.** Upstream authentication stays inside Atum's account service; no upstream tokens, subjects, or Apple relay addresses cross the relying-party boundary.

---

## 1. Install and generate your ES256 client keypair

`@anka-ventures/expert-atum-id` is **server-only**. Never import it in client/browser bundles (its `"browser"` export resolves to a guard that throws immediately).

```sh
npm install @anka-ventures/expert-atum-id @anka-ventures/expert-atum
```

Generate a static P-256 (`ES256`) keypair once per environment and keep `privateJwk` in your server secret store:

```ts
import { generateClientKeyPair } from "@anka-ventures/expert-atum-id";

const { kid, publicJwk, privateJwk } = await generateClientKeyPair({
  kid: "your-app-web-2027-01",
});
```

Register `publicJwk` and your single exact HTTPS callback URL (`https://your-app.example/auth/atum/callback`) with Atum static client registration. Atum ID has no client secrets and no dynamic registration—every back-channel call uses RFC 7523 `private_key_jwt` signed with ES256:

| Endpoint | Assertion `typ` | Exact scalar `aud` | Extra signed claim |
| --- | --- | --- | --- |
| `POST /token` | absent or `JWT` | `https://id.atumplatform.com/token` | none (`nbf` allowed) |
| `POST /link/complete` | `atum-id-link-complete+jwt` | `https://id.atumplatform.com/link/complete` | `atum_request_digest` |
| `POST /link/status` | `atum-id-link-status+jwt` | `https://id.atumplatform.com/link/status` | `atum_request_digest` |

The SDK configures `openid-client`'s `PrivateKeyJwt` with `modifyAssertion` to pin `aud` to the exact `/token` URL and mints fresh unique `jti` values on every call.

---

## 2. Configure the server-only client

```ts
import { createAtumIdClient } from "@anka-ventures/expert-atum-id";

export const atumId = createAtumIdClient({
  // Defaults to exact "https://id.atumplatform.com/" (including trailing slash)
  clientId: process.env.ATUM_ID_CLIENT_ID!,
  redirectUri: "https://your-app.example/auth/atum/callback",
  // Provide pinned opJwks OR enable bounded-TTL caching (<=300s cache, 900s stale fail-closed)
  fetchOpJwks: true,
  clientPrivateJwk: JSON.parse(process.env.ATUM_ID_CLIENT_PRIVATE_JWK!),
});
```

---

## 3. Start authorization (`POST /auth/atum/start`)

1. Accept only an intentional same-origin `POST` with exact `Origin` validation.
2. Bind the transaction to a random browser handle stored in a host-only cookie (`__Host-atum-id-rp`; `Secure; HttpOnly; Path=/; SameSite=Lax`; no `Domain`; `Max-Age <= 600`).
3. Call `atumId.beginAuthorization(...)` to mint fresh PKCE `S256`, `state`, and `nonce`, persist the returned `transaction` server-side (keyed by `state`, TTL `<= 600s`), and respond with `303 See Other` to `authorizationUrl`.
4. Never store URLs, credentials, phone numbers, or personal data inside `state`.

```ts
const { authorizationUrl, transaction } = await atumId.beginAuthorization({
  intent: "sign_in", // or "create_account"
  destination: "home", // allowlisted local destination key
  browserBindingId,
});
await txStore.put(transaction);
return new Response(null, {
  status: 303,
  headers: {
    location: authorizationUrl,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "set-cookie": `__Host-atum-id-rp=${browserBindingId}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
  },
});
```

---

## 4. Handle callback (`GET /auth/atum/callback`)

1. Accept `GET` top-level navigations only (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`, never prefetch/prerender or iframes).
2. Pass an atomic `consumeTransaction(state, browserBindingId)` callback so the stored transaction is spent **before** any token exchange.
3. `atumId.handleCallback(...)` enforces RFC 9207 exact `iss` on **both** success and error callbacks, exchanges the authorization code using ES256 `private_key_jwt`, rejects refresh tokens and non-opaque access tokens, verifies the ID token ES256 signature before parsing JSON, and enforces the closed `atum.id/1` claim allowlist.
4. Keep the ID token, opaque access token, and `atum_link_attempt` strictly server-side. Immediately replace the callback URL with a clean `303` redirect.

```ts
const result = await atumId.handleCallback({
  request,
  browserBindingId,
  duplicateBrowserBindingCookie,
  consumeTransaction: (state, binding) => txStore.consumeAtomic(state, binding),
});
```

Branch explicitly on `result.claims.atum_link_state`:

| `atum_link_state` | `atum_link_epoch` | Required app behavior |
| --- | --- | --- |
| `linked` | `N >= 1` | Mint a session **only** if your local link table has an active link for `(sub, atum_installation_id)` with exact greatest epoch `N` and last operation `claim.redeemed`. Otherwise wait for signed lifecycle delivery or refuse on conflict. |
| `never_linked` | `0` | Present an explicit choice (sign into an existing app account via your bridge, or create a new local account). Never silently merge or replace an active session. |
| `unlinked` | `N >= 1` | Require fresh Atum consent + independent local reauthentication to reconnect. Never auto-provision a new account. |

---

## 5. Complete a new account link and reconcile crashes

When a `never_linked` user explicitly confirms creating a new local account:

1. Reserve the local account and persist a pending claim record.
2. Server-to-server, create a bound `atum.claims/2` claim via `POST /api/platform/identity/claims` (passing `link_attempt = result.claims.atum_link_attempt` and an HMAC-keyed `external_account_ref_hash` from `hashExternalAccountRef` in `@anka-ventures/expert-atum/claims`). Never send `claim_token` to a browser.
3. Complete the link over the authenticated back channel using **both** the opaque Bearer access token and a fresh ES256 `client_assertion`:

```ts
const receipt = await atumId.completeLink({
  accessToken: result.accessToken,
  claimId,
  claimToken,
});
```

4. **Do not mint an app session from the ID token or completion receipt alone.** Wait for the signed `atum.app-lifecycle/2` `claim.redeemed` webhook at `receipt.linkEpoch` to commit your active link, then mint the session.
5. **Crash reconciliation:** If `completeLink` times out or loses its response, keep the claim pending and call `atumId.checkClaimStatus({ claimId, linkAttempt })`:
   - `committed` -> wait for signed lifecycle delivery at `linkEpoch`.
   - `open` -> grant is still active; keep pending.
   - `fenced` -> grant can never commit; confirm non-redemption before replacing the claim.
   - `unknown` -> never assume "not redeemed"; keep pending.

---

## 6. Verify lifecycle webhooks (redemption & revocation)

Reuse `@anka-ventures/expert-atum`'s verified Ed25519 lifecycle receiver via `@anka-ventures/expert-atum-id/lifecycle` (never reimplement signature verification):

```ts
import {
  createAtumLifecycleHandler,
  evaluateLinkEpochFence,
  loadEd25519KeyRingFromEnv,
  matchesVerifiedAtumIdIdentity,
} from "@anka-ventures/expert-atum-id/lifecycle";

export const POST = createAtumLifecycleHandler({
  bearerToken: process.env.ATUM_LIFECYCLE_BEARER!,
  issuer: "https://atumplatform.com",
  audience: "https://your-app.example",
  appId: process.env.ATUM_APP_ID!,
  appVersionId: process.env.ATUM_APP_VERSION_ID!,
  publicKeys: loadEd25519KeyRingFromEnv(process.env, {
    currentKeyIdVar: "ATUM_LIFECYCLE_KEY_ID",
    currentPublicKeyVar: "ATUM_LIFECYCLE_PUBLIC_KEY",
  }),
  apply: async (verified) => {
    const { operation, event } = verified.payload;
    if (evaluateLinkEpochFence(event.data.link_epoch, currentEpoch) !== "apply") {
      return "replayed";
    }
    if (operation === "claim.redeemed") {
      // Activate local link at event.data.link_epoch so the pending login can release a session
    } else {
      // link.unlinked: revoke Atum-ID-linked sessions and preserve standalone recovery options
    }
    return "applied";
  },
});
```

Keep Atum ID sessions revocable on `link.unlinked` (and enforce an absolute session TTL, e.g. 24 hours, for Atum-ID-tagged sessions while preserving standalone credentials/recovery codes so users can never be locked out after unlinking).

---

## 7. Embedded WebViews

**Do not launch Log in with Atum inside an embedded WebView** (such as in-app browsers on iOS/Android, Telegram/Zalo webviews, or Atum's own embedded panel):

- Upstream identity providers (including Google) block or break OAuth flows in embedded user agents, and embedded views break `__Host-` cookie isolation.
- Hide the Atum ID button inside embedded panels where the user is already authenticated through Atum launch.
- When a user taps **Log in with Atum** inside an in-app browser/WebView, detect the embedded UA both client- and server-side and offer a handoff to the system browser at your fixed first-party sign-in URL, starting a fresh transaction there. Never copy login tokens, `state`, or sensitive user data into handoff URLs.

---

## Complete server route example

The [starter routes](../examples/starter/src/atum-id-routes.ts) and [route tests](../examples/starter/test/atum-id.test.ts) cover start, callback, confirmation and link completion. Both start intents lead to a choice for a never-linked identity. Store the pending choice server-side, bound to the browser and app session. Render only its one-time CSRF value in the confirmation form. On the same-origin confirmation POST, consume the choice atomically and record the authenticated decision for the exact reservation before creating the claim. The host owns the choice page, durable storage, status reconciliation and signed lifecycle processing.

The SDK compares the decoded callback issuer exactly, including any leading byte-order mark. It rejects byte-order marks in signed JSON, noncanonical compact encodings and missing digest evidence for link assertions. Dynamic JWKS refreshes share one in-flight request, with a 60-second minimum retry interval. After a failed refresh the client measures key age again and refuses keys older than 900 seconds.
