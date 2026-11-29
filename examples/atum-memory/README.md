# Atum specialist with consent and memory

Run `npm run build` and `npm run test:atum-memory` from the SDK root. The
example uses an in-process transactional store, local text streams and
synthetic requests.

- [index.ts](src/index.ts) maps the authenticated, parsed Atum Turn to an
  app account, uses the consent guard at turn admission, and supplies attributed
  shared-memory context to the writer seam. The runtime streams the answer and
  the host commits a user/reply exchange.
- [host.ts](src/host.ts) implements the consent and memory ports on the same
  serialized store. The host records typed withdrawal intents alongside receipts.
- [composition.test.ts](test/composition.test.ts) exercises authentication,
  denied consent, protocol parsing, replay, local extraction and withdrawal.

Replace the in-process store, test authentication, synthetic stream and
settlement hook with your production implementations. Keep Atum shared
entries in the active Turn's context and app-local extraction on the host's
committed user messages. The [memory package tests](../../packages/memory/test/atum.test.ts)
show the separate sharing client with an injected synthetic transport.
