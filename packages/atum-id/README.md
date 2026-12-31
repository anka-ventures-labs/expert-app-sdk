# `@anka-ventures/expert-atum-id`

Server-only relying party adapter for **Log in with Atum** (`atum.id/1`).

Built as a thin, closed-profile wrapper over pinned `openid-client` (`6.8.8`) and `jose` (`6.3.1`). Never import this package in browser bundles—its `"browser"` export resolves to a guard that throws immediately and excludes all private-key helpers.

## Install

```sh
npm install @anka-ventures/expert-atum-id
```

To verify signed `atum.app-lifecycle/2` revocation and redemption webhooks alongside Atum ID, also install `@anka-ventures/expert-atum` (optional peer dependency) and import from `@anka-ventures/expert-atum-id/lifecycle` (or `@anka-ventures/expert-atum/lifecycle`).

## Quick start

```ts
import {
  createAtumIdClient,
  generateClientKeyPair,
} from "@anka-ventures/expert-atum-id";

// 1. One-time static client registration keypair (keep privateJwk secret on server)
const { publicJwk, privateJwk } = await generateClientKeyPair({
  kid: "your-app-2027-01",
});

// 2. Configure the server-only client
const atumId = createAtumIdClient({
  clientId: "your-app-web",
  redirectUri: "https://your-app.example/auth/atum/callback",
  opJwks: pinnedOpJwks, // or fetchOpJwks: true (bounded 300s cache, 900s fail-closed)
  clientPrivateJwk: privateJwk,
});

// 3. Start authorization on an intentional same-origin POST
const { authorizationUrl, transaction } = await atumId.beginAuthorization({
  intent: "sign_in",
  destination: "home",
  browserBindingId,
});
// Persist `transaction` server-side bound to an HttpOnly __Host- cookie, then 303 redirect.

// 4. Handle GET callback, validate RFC 9207 iss + state, exchange with ES256 private_key_jwt
const result = await atumId.handleCallback({
  request,
  browserBindingId,
  consumeTransaction: (state, binding) => store.consume(state, binding),
});

// 5. Keep the verified result server-side and offer existing sign-in or account creation.
// In a separate authenticated POST, consume the browser-bound, CSRF-protected
// choice once and record it against this exact pending account and link attempt.
if (result.claims.atum_link_state === "never_linked" && confirmedNewAccount) {
  // Create the bound atum.claims/2 claim only after confirmation.
  const receipt = await atumId.completeLink({
    accessToken: result.accessToken,
    claimId,
    claimToken,
  });
  // Wait for signed `atum.app-lifecycle/2` `claim.redeemed` at `receipt.linkEpoch`
  // before minting an app session. Never mint a session from an ID token or receipt alone.
}
```

## Crash reconciliation

If `completeLink` times out or loses its response, keep the pending claim and reconcile via `checkClaimStatus({ claimId, linkAttempt })`:

- `committed`: wait for signed lifecycle delivery at `linkEpoch`.
- `open`: grant is still unfenced and may commit; keep pending.
- `fenced`: grant can never commit; confirm non-redemption before replacing the claim.
- `unknown`: never treat as "not redeemed"; keep pending.

## Lifecycle webhook integration

Reuse `@anka-ventures/expert-atum/lifecycle` directly via `@anka-ventures/expert-atum-id/lifecycle`:

```ts
import {
  createAtumLifecycleHandler,
  loadEd25519KeyRingFromEnv,
  matchesVerifiedAtumIdIdentity,
} from "@anka-ventures/expert-atum-id/lifecycle";
```

See [Log in with Atum integration guide](../../docs/log-in-with-atum.md) for the full architecture, security invariants, and WebView guidance.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
