# Expert app starter

This source example runs a text-reflection skill over two transports, a web API
and an Atum private text-turn endpoint. Both use the same expert runtime.

The starter deliberately has no provider, Next.js, Supabase, UI, tool, payment,
or policy dependency. Applications supply authentication, pairwise Atum subject
resolution, persistence, a structural streaming text call, awaited usage
accounting, host lifetime retention, and optional sanitized diagnostics.

## Try it locally

Clone this repository and run these commands from its root with Node.js 22.12
or newer. The tests send synthetic requests directly to the handlers, so the
example needs no server, model key, Atum account or database.

```sh
npm ci
npm run build
npm run test:starter
```

Follow the [web turn test](test/web.test.ts) for streamed deltas, usage
handling and saved-reply replay. See the [Atum tests](test/atum.test.ts) for
the same application behind Atum's request and event formats.

## Adapt it to your app

Install the two public dependencies and copy [src/](src/) into a server-only
directory in your project. The example itself is distributed as source.

```sh
npm install @anka-ventures/expert-runtime @anka-ventures/expert-atum
```

The following configuration shows where to plug in your own authentication,
subject mapping, model and settlement callbacks.

```ts
import {
  createStarterApplication,
  InMemoryStarterStore,
} from "./expert-starter/index.js";

const starter = createStarterApplication({
  appId: "your-app",
  store: new InMemoryStarterStore(), // local demo/tests only
  web: {
    isEnabled: () => true,
    authenticate: async (request) => {
      const session = await authenticateYourSession(request);
      return session ? { accountId: session.accountId } : null;
    },
  },
  atum: {
    isEnabled: () => true,
    authenticateTransport: authenticateYourAtumTransport,
    resolveSubject: async ({ subjectId, installationId }) =>
      resolveYourPairwiseSubject(subjectId, installationId),
  },
  createTextCall: async ({
    scope,
    system,
    messages,
    history,
    currentText,
    signal,
  }) => createYourProviderCall({
    scope,
    system,
    messages,
    history,
    currentText,
    signal,
  }),
  onUsage: recordYourUsage,
  retain: retainWithYourHost,
});
```

`createYourProviderCall` returns only `{ textStream, usage }`. The starter never
selects or contacts a model provider. Its static `reflection` skill has no tools,
repair call, model registry, or hidden shared state.

For Atum calls, the input also carries an `atum` block containing the current
locale, display name, negotiated capabilities and consent-shared memory. Treat it
as attributed, untrusted context for this turn only. Do not copy it into ordinary
profile, memory, message, classifier or telemetry storage. Web calls carry no
`atum` block.

`InMemoryStarterStore` is process-local, non-durable, and unsafe for production
or horizontally scaled deployments. Create a fresh instance per local demo or
test. It stores no request headers or credentials.

## App actions

[actions.ts](src/actions.ts) shows how a bot can act in the app: `save_note` runs
at once, `clear_notes` waits for the user's confirmation, and `allow_sharing`
only opens the page where the user decides. `createTextCall` receives a
`requestId`; pass it as the `turnId` of `actions.begin`. The
[web](test/web.test.ts) and [Atum](test/atum.test.ts) tests run each kind from the
model's call to the write. Read
[App capabilities and actions](../../docs/app-capabilities.md) before you copy it:
production needs a durable confirmation store.

## Log in with Atum routes

[atum-id-routes.ts](src/atum-id-routes.ts) shows optional server-only
**Log in with Atum** (`atum.id/1`) `POST /auth/atum/start` and
`GET /auth/atum/callback` routes using `@anka-ventures/expert-atum-id`, including
exact `Origin` checks, `__Host-atum-id-rp` browser binding, atomic transaction
consumption and ES256 `private_key_jwt` code exchange. For `never_linked` accounts,
save the pending choice server-side, then render existing sign-in and an explicit
new-account option. Submit only the one-time `csrf` and `decision=create_account`
to `POST /auth/atum/confirm`. Bind the choice to the browser and app session,
consume it atomically, and record the choice for the exact account before
creating the claim. See [test/atum-id.test.ts](test/atum-id.test.ts)
and [Log in with Atum](../../docs/log-in-with-atum.md).

## Next.js route wrappers

Create the configured application once in a server-only module. A Next host can
adapt its lifetime primitive there without introducing Next into either SDK
package:

```ts
// lib/starter-application.ts
import { after } from "next/server";
import { createStarterApplication } from "./expert-starter/index.js";

export const starter = createStarterApplication({
  // ...application-owned callbacks...
  retain(settlement) {
    after(async () => settlement);
  },
});
```

The handlers already use standard `Request` and `Response`, so route files stay
thin and import no Next handler types:

```ts
// app/api/chat/route.ts
import { starter } from "../../../lib/starter-application.js";
export const POST = starter.webPost;
```

```ts
// app/api/atum/turn/route.ts
import { starter } from "../../../../lib/starter-application.js";
export const POST = starter.atumPost;
```

Use a server-only module and the host's supported retention API. Do not emulate
retention with an unowned `void` promise.

## Production persistence

For production, implement these app-owned operations with durable storage and
server-side credentials:

1. `loadConversation` reads messages only for the authenticated
   `(app, account, conversation)` scope in stable order.
2. `saveUserMessage` atomically inserts by that scope plus `requestId`, or returns
   the existing user and assistant rows. It distinguishes a live request from a
   failed request; the latter reopens with the same stored user row. Reusing the
   key for different text is a conflict, not a new turn.
3. `saveAssistantMessage` atomically requires the matching user row and inserts
   once by the same scope and `requestId`; a retry returns the identical saved
   message.
4. `claimAtumTurn` is one service-only transaction that locks or inserts the
   `(app, account, conversation, turn)` receipt and returns exactly `ready`,
   saved `replay`, or a stable error. It stores the supplied stable request
   fingerprint and refuses a changed identity/message replay. While work is
   active it also requires the active fingerprint, which includes turn-only
   memory. After an authoritative assistant is saved, refreshed or withdrawn
   memory may replay the saved answer without another model call. Concurrent
   claimers cannot both be ready. Persist hashes, not a duplicate of message or
   consent-shared memory content.
5. `completeAtumReceipt` conditionally moves the matching saved reply to complete.
   A timeout or unknown commit returns false/throws so replay can retry it; it
   must not mark the saved reply failed.
6. `failOrCompensate` owns application recovery only while no authoritative
   assistant reply exists. It atomically marks a failed web/Atum request so the
   same idempotency key can retry; a live request remains busy. It returns a
   sanitized error code and never infers a refund, payment, or entitlement policy
   from this example.

The claim also needs a bounded lease and a reconciliation path. If assistant
persistence throws or loses its acknowledgement, do not compensate immediately:
look up the turn's authoritative assistant row, complete its receipt when found,
and reclaim only after the lease expires and absence is proven. The in-memory
demo intentionally does not simulate database uncertainty and will leave an
unknown Atum claim open; it is not a production recovery implementation.

Keep claim and receipt transitions atomic and available only to your service.
Authorize the web session or Atum transport before calling those transitions.
Base authorization on trusted identity mapping and app policy.

## Web request and stream

The web handler accepts only this JSON shape after enablement and authentication:

```json
{
  "conversationId": "opaque-conversation",
  "requestId": "opaque-idempotency-key",
  "text": "Reflect on this thought."
}
```

It responds with private NDJSON `delta` events followed by one `complete` or
`error` event. A disconnected reader detaches delivery; host-retained generation,
awaited usage handling, and persistence continue. Duplicate completed requests
replay the saved assistant without another text call. `web.deadlineMs` bounds the
owned execution and defaults to 60 seconds; the supplied text call must honor its
AbortSignal.

The Atum handler delegates canonical version parsing, bounded intake, SSE,
deadlines, replay, receipt uncertainty, and disconnect behavior to
`createAtumPrivateTurnRoute`.
