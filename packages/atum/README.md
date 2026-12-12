# `@anka-ventures/expert-atum`

Ordinary-private Atum transport for `@anka-ventures/expert-runtime`.

```ts
import { createAtumPrivateTurnRoute } from "@anka-ventures/expert-atum";

export const POST = createAtumPrivateTurnRoute({
  isEnabled: () => true,
  authenticate: authenticatePlatformTransport,
  retain: settlement => retainWithHost(settlement),
  open: async (turn, signal) => openAppOwnedTurn(turn, signal),
});
```

The app-owned `open` callback returns a finite ready, replay, refusal or error
result. Ready execution starts only after the host retains settlement. The
adapter then handles canonical typing/delta/terminal SSE, deadlines, bounded
body parsing, disconnect detachment and one terminal event.

The app still owns subject resolution, consent, entitlements, durable claims,
saved-reply lookup, persistence, receipts and compensation. A failed or unknown
completion receipt after a save emits retryable `turn_complete_failed` and never
calls compensation. Retry must load the saved answer without another model call.

A thrown persistence operation is also an unknown outcome. The adapter emits
retryable `turn_persist_unknown`, never compensates, and retains the persistence
continuation after the response deadline. Production claims therefore need a
lease/expiry plus reconciliation by turn ID: retry must first look for an
authoritative saved reply, then reclaim only when absence is proven. A hung
persistence call must be bounded inside the app's database adapter; transport
timeout cannot prove that a database write failed.

Only `atum.turn-memory/1` text turns are accepted in 0.1. Attachments, advisory
and room profiles fail closed. The package peer-depends on the canonical
`@atum-platform/specialist-protocol` contract and does not recreate its schemas.
The Bot API entry point peer-depends on `@atum-platform/app-protocol`, Atum's
public Bot API wire contract, for its types, rejection table and vectors.

## Private Bot API conversations (unreleased)

Import the Bot API client on the server. Supply the token for this bot and a
numeric private chat ID resolved from the current account binding. By default
the client calls `https://api.atumplatform.com/bot<token>/<method>` with a
5-second timeout. Optional settings:

- `baseUrl`: another HTTPS origin, optionally with a path prefix. Plain HTTP is
  accepted only for `localhost`, `127.0.0.1` and `[::1]`, for a local mock. The
  token travels in the path, so credentials, a query or a fragment are refused.
- `timeoutMs`: the default per-request timeout, from 1 to 120000 milliseconds.
  Every method also accepts `{ timeoutMs }` as its last argument.
- `fetch`: a transport for tests or instrumentation.

```ts
import { createAtumBotClient } from "@anka-ventures/expert-atum/bot-api";

const bot = createAtumBotClient({ token: serverConfig.botToken });
const capabilities = await bot.getCapabilities();
const rich = capabilities.status === "accepted" && capabilities.value.includes("rich");
const message = {
  text: "Your workspace summary is ready.",
  ...(rich && {
    atum: { cards: [{ title: "Workspace summary", fields: [{ label: "Items", value: "3" }] }] },
  }),
};
// Host operations. Freeze the payload and key durably for this delivery.
const delivery = await reserveReply(message);
await requireCurrentBindingAndConsent(delivery);
const receipt = await bot.sendMessage(delivery.chatId, delivery.message, delivery.key);
await recordDeliveryOutcome(delivery, receipt);
```

`sendMessage` supports HTML, rich cards, URL, route and reply buttons, silent
notifications, push preview text and link preview options. `sendPhoto` accepts
a media URL, caption, buttons and push preview. Supply links and fallback URLs
from the app's approved destinations. For a route button, supply a declared
`atum_route.route_id` and an HTTPS fallback on the app's registered origin.
Escape untrusted text before interpolating it into HTML. Check `html_full`
before using the extended HTML subset. Freeze the negotiated presentation,
including a readable text body, with the host delivery record.

Both send methods make one request. An `accepted` result carries the provider
message ID. Use a distinct durable key for any deliberately changed payload.

### Outcomes

Every method makes at most one request and returns one of these outcomes. The
client never retries, never falls back, and never infers more than the reply
proves.

| Outcome | When | Fields |
| --- | --- | --- |
| `accepted` | HTTP 200, `ok: true`, and the result matches the request (the private chat, the requested file, the echoed link attempt) | `value` |
| `rejected` | A 4xx error envelope whose `error_code` equals the HTTP status and whose description Atum's rejection table marks as definite, or does not list | `code`, `reason`, `detail`, `httpStatus`, `errorCode`, `description`, `retryAfterSeconds`, `currentRevision`, `currentBindingRevision` |
| `unknown` | No response, a timeout, a 408, 425 or 5xx, a malformed or mismatched reply, an unlisted 409, or a refusal the table marks as not definite | `cause`, and the raw fields that were present |

`reason` comes from `classifyBotApiRejection` in `@atum-platform/app-protocol`:
`parse_entities`, `button_route_invalid`, `button_url_invalid`,
`unsupported_button_type`, `rate_limited`, `access_revoked` and the rest of the
table, or `unspecified` for a description the table does not list. `detail`
carries the parameter of a parameterised description, such as `atum_route`.
The raw HTTP status, `error_code` and `description` are included so a host can
apply its own rules.

`cause` is `transport`, `timeout`, `unconfirmed_response` or
`idempotency_conflict`. Two table entries are not definite: an idempotency key
reused with a different body, and a repeated link completion that returns
`invalid panel operation`. Either may follow an attempt that took effect, so
both are `unknown`, with the table's `reason`.

A rejection describes only the attempt that received it. When you resend after
an unknown outcome, a later rejection does not resolve the earlier attempt: a
rate limit, for example, can be applied before Atum looks up a saved receipt.
Keep the operation unresolved, and after `retryAfterSeconds` resend the frozen
payload with the original key. Atum retains send keys for 24 hours. After that,
reconcile delivery before sending again. Reconcile a link completion against
the current binding before attempting another change.

### Methods

The client covers the 14 methods of the `atum.bot-api/1.x` wire. Request and
result types derive from the contract's schemas (`AtumBotRequest<M>` and
`AtumBotResult<M>`). An accepted result is returned as received.

| Method | Call |
| --- | --- |
| `getMe`, `getWebhookInfo` | `bot.getMe()`, `bot.getWebhookInfo()` |
| `getCapabilities` | `bot.getCapabilities()` resolves to the feature list (0.1 shape) |
| `setWebhook`, `deleteWebhook` | `bot.setWebhook({ url, secret_token, allowed_updates })`, `bot.deleteWebhook()` |
| `sendMessage`, `sendPhoto` | `bot.sendMessage(chatId, message, key)`, `bot.sendPhoto(chatId, photo, key)` |
| `sendChatAction` | `bot.sendChatAction(chatId)` once, or `bot.startTyping(chatId)` |
| `getFile` | `bot.getFile(fileId)`; a `file_path` outside `media/` or with dot segments is `unknown` |
| `setChatChips` | `bot.setChatChips(chatId, snapshot)` |
| `redeemLaunch`, `authorizeLaunch` | `bot.redeemLaunch(request)`, `bot.authorizeLaunch(launchId)` |
| `getLinkAttempt`, `completeLink` | `bot.getLinkAttempt(userId)`, `bot.completeLink(completion)` |

`bot.call(method, params, options)` reaches any method with the contract's
types and returns the full result. The client validates the entire response
against the method's wire schema before returning a typed success. It reports
malformed successes and invalid error envelopes as `unknown`. The 0.1
convenience methods for sends, capabilities and chips still return their
compact results and check the fields they expose.

Every path keeps the private-bot rules and
throws before sending when one is broken: a numeric private chat ID, an
idempotency key on every send and only on sends, and both chip revisions.

Webhook verification and update parsing are not part of this client yet; read
a chip dismissal with `readAtumChipDismiss` after authenticating the webhook.

### Typing and composer chips

After claiming an authorized private turn, call `bot.startTyping(chatId)`. It
sends immediately and renews every four seconds, with one request in flight.
In a `finally` block, await `typing.stop()` to drain that request before the
final binding and consent checks for reply delivery.

When `chat_chips` is advertised and approved for the app, publish chips from
committed state before sending the reply. Capture the chip revision and current
binding revision when preparing the snapshot.

```ts
const result = await bot.setChatChips(chatId, {
  expected_revision: chipRevision,
  expected_binding_revision: bindingRevision,
  chips: [{
    id: scopedChipId, text: "Continue", lang: "en", dismissible: true,
    route_id: "workspace", atum_reply: { text: "Continue my summary" },
  }],
});
```

A reply chip's optional top-level `route_id` selects a declared icon. The tap
still sends a reply. A route chip uses `atum_route` and a URL. Use a lowercase
primary language tag for the chip's label. Enable these optional fields after
the platform supports the icon and language amendment. The advertised chip
spec level remains 1.3. To clear, send an empty chip list with both revisions.

Persist an accepted revision. On `conflict`, reload the binding and snapshot
before generating a fresh update. After an unknown outcome, reconcile the
original snapshot. Keep opaque chip IDs scoped to their originating binding.
Subscribe to both `message` and `chip_dismiss` when enabling dismissal.
Authenticate the webhook first, then call `readAtumChipDismiss(update)`.
Deduplicate its update ID and match the current owner, instance and revision
before applying a dismissal.
