# Integrating an expert app with Atum

The specialist turn endpoint accepts an authenticated Atum turn and streams
its answer. The Bot API delivers messages to a private bot chat. A specialist
pairwise subject, a Bot API person ID and an app account ID have separate
scopes. Resolve each incoming identity through its own verified binding.
Both adapters can call the app's existing turn executor after admission.

## First contact in a private chat

Mount `createAtumTextWebhook({ secret, admit })` from
the Node.js entry `@anka-ventures/expert-atum/bot-webhook` on the registered HTTPS POST endpoint.
Use the webhook secret configured for that bot. Its outbound API token is a
separate credential. The adapter authenticates the request before reading it,
accepts at most 64 KiB, and admits private text from a human whose pairwise ID
matches the chat. It acknowledges unsupported event types, including photos
and chip dismissals. Use this handler only for a text-only integration. Apps
that consume other events must dispatch them through their own authenticated
handler. A successful response means the host accepted the update for
processing. Failure to persist admission returns 503 so Atum can retry.

In the host transaction, deduplicate by bot instance and update ID. For an
unlinked person, reserve a welcome with one app-owned sign-in button. A
synthetic `/start` and the person's first text may have different update IDs:
coalesce those prompts while the sign-in link is active. Freeze the outbound
body and its delivery key before acknowledging the webhook. Deliver it from
the outbox using the same body and key on retry. Honor 429 retry delays.
Reconcile ambiguous outcomes against the reserved operation.

Redeem the short-lived, single-use link only after the app verifies its own
browser session and the intended account. Reuse an existing session when
valid. If sign-in is required, carry the pending link in a short-lived secure
HttpOnly cookie scoped to the completion route. Once the binding commits,
the person's next message can continue onboarding. Store pre-link message
content only if the app independently obtains consent to do so.

Run the [offline first-contact example](../examples/starter/first-contact.mjs)
with Node 22.13 or later after `npm ci` and `npm run build`:

```sh
node --experimental-sqlite examples/starter/first-contact.mjs
```

It runs a single bot with an in-memory SQLite transaction, simulated app
session and local Bot API receipt. It demonstrates duplicate delivery,
prompt coalescing, single-use redemption and the next linked message.
Production apps supply persistent storage, sign-in, account selection, unlink
and recovery. Bot API support is currently available in the SDK source tree.

## Private bot messages

Authenticate webhook deliveries, deduplicate updates, and claim work under the
current bot binding. Persist the answer before sending. Use the Atum adapter's
Bot API entry point for delivery, renewed typing and revisioned composer chips.
Recheck the binding owner and consent after waiting on typing or chips and
immediately before dispatch. Serialize unlink or account switches with the
host's outstanding claims. After a disconnect, recover the saved reply and
delivery record. An accepted bot message establishes provider acceptance.
Keep the specialist turn receipt in its own store or key namespace.

## Panel launches and reader routes

Redeem the launch code server-side. Verify the signed launch's issuer, audience,
app, version, expiry, subject and declared route before establishing a session.
For a Bot API panel launch, also verify the bot identity, current binding
revision and platform launch authorization. Select destinations through the
app's registered route table. Use `readAtumStartParam(location.hash)` from the
Bot API entry point to read an optional opaque navigation hint. Map recognized
values to local destinations and check ownership of each resource when loading it.

An app offering commerce-free readers can register a dedicated route and URL
tree per reader. For example, register `workspace-reader` at
`/reader/workspace` and keep detail, onboarding, back and legal navigation
inside approved destinations. Render the reader restrictions on direct visits
too. Preserve the restriction across a verified reader session and enforce it
on server-side checkout and purchase handlers. The host owns its catalog and
the list of approved destinations.

## Native intake and account-link changes

For a registration declaring `atum.app-intake-direct/1`, serve the provider
form at `/api/atum/native-intake/v1`. Verify the scoped intake bearer with
Atum on each GET and POST. Match the app version, registered origin, unexpired
session and current link. Localize the app-defined fields and version their
schema. Return the current form with HTTP 409 when a submission uses an old
revision. Recheck the grant immediately before committing and fence the local
write against the verified installation, pairwise subject and link epoch.
Attest completion to Atum after the save, with a receipt for that binding.
Keep answers in the app. Recover a lost completion response by looking up the
saved profile under a fresh verified grant.

Maintain separate controls for issuing new account-link claims and consuming
authenticated lifecycle callbacks. A registration cutover can pause issuance
before reserving claims and continue processing existing redemptions, unlink
events and reconciliation. These flows use the host's authorization, durable
storage and registration settings.
