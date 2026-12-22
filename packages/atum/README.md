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

## Private Bot API conversations (unreleased)

Import the Bot API client on the server. Supply the token for this bot and a
numeric private chat ID resolved from the current account binding. The client
uses the Atum Bot API HTTPS endpoint. An optional `fetch` supports testing.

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
message ID. `rejected` carries the HTTP error code and any valid retry delay.
A lost response, idempotency conflict, or unusable receipt returns `unknown`.
Reconcile it against the frozen operation before considering another send.
Use a distinct durable key for any deliberately changed payload.

### Typing, link status pages and composer chips

After claiming an authorized private turn, wrap inference and media work with
`bot.withTyping(chatId, work)` (or call `bot.startTyping(chatId)` directly). It
sends `sendChatAction(typing)` immediately and renews every four seconds (inside
Atum's five-second typing window and outside its one-per-three-seconds
`chat_action` bucket) with at most one request in flight, then stops and drains
any in-flight typing request in `finally` before your caller performs the final
binding/consent checks and calls `sendMessage`. Never send a late typing action
right before `sendMessage`, and skip typing on checkpoint replays and instant
pre-account welcomes.

For browser account-link routes (`/api/atum-bot/link`) opened inside Atum's side
pane, use `renderAtumLinkStatusPage({ title, message, tone, lang, errorCode })`
to return a dark-mode-safe (`color-scheme: light dark`), `noindex`,
`private, no-store` confirmation or error page instead of redirecting to a
standalone web chat view.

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
For a positive revision conflict on the same binding, `currentRevisionSource`
may identify a `set` or a `dismiss`. Only a `set` exactly one revision ahead
can show progress after a lost response. It does not identify the writer.
If the source is missing, leave the outcome unresolved.
Subscribe to both `message` and `chip_dismiss` when enabling dismissal.
Authenticate the webhook first, then call `readAtumChipDismiss(update)`.
Deduplicate its update ID and match the current owner, instance and revision
before applying a dismissal.

### Refreshing stale chips (`chip_refresh`)

Chips go stale when one expires, when an empty row gets old, or when a linked
chat never received any. An app can ask Atum to tell it when that happens, so
it republishes without waiting for the person's next message. This is opt-in
and needs two things from the app: a subscription and link reports.

Explain that a hint can reveal recent chat activity. Opening, focusing or
reconnecting the chat and bot events can all trigger a read. A hint alone
cannot establish that the person opened the chat.

**1. Subscribe.** Register the webhook with `chip_refresh` in `allowedUpdates`.

```ts
const registered = await bot.setWebhook("https://app.example/atum/webhook", {
  secretToken: process.env.ATUM_WEBHOOK_SECRET,
  allowedUpdates: ["message", "chip_refresh"],
});
const subscribed = registered.status === "accepted"
  && registered.value.allowedUpdates.includes("chip_refresh");
```

`setWebhook` returns the subscription the platform accepted. It is the one
operation in this client that may send two requests: when the platform answers
a `chip_refresh` request with exactly HTTP 400 `Bad Request: invalid
parameters` (the feature is not enabled for your app), the client registers
once more without `chip_refresh` and every other option unchanged. Check the
returned `allowedUpdates` to learn which one you got. No other answer is
retried.

**2. Report every link and unlink.** Atum sends hints only for a chat your app
reported as linked.

```ts
const report = await bot.reportBinding({
  userId, state: "linked", reportId, reportSeq,
});
```

`reportSeq` must only ever increase for one person, in the order your own link
state changed. Take it from a database sequence written in the same
transaction as the change, and store `reportId` beside it so a retry sends the
same pair. Report changes the person makes outside Atum as well.

| Result | Meaning | What to do |
|---|---|---|
| `applied` | Atum recorded the report | Mark it sent |
| `duplicate` | Atum already has this exact report | Mark it sent |
| `stale` | A newer report already won | Mark it sent. Never retry it |
| `status: "conflict"` | This `reportSeq` was used for a different report | Fix the numbering. Do not retry |
| `status: "unknown"` | The outcome is uncertain | Retry later with the same `reportId` and `reportSeq` |

**3. Handle the update.** Authenticate the webhook, then call
`readAtumChipRefresh(update)`. It returns `{ updateId, chatId, reason,
revision }`, or `null` for anything that is not a well-formed hint. `reason` is
`expired`, `empty` or `never_set`.

The handler has six obligations:

1. Treat it as a hint. Recompute the chips and call `setChatChips`, or do
   nothing. Answer fast.
2. On `never_set`, do not publish an empty list just because there is nothing
   to show. That clears the chat and removes your own starter chips.
3. Never send a message, and never record presence or analytics, in response.
   A hint does not mean the person is there.
4. Expect one best-effort delivery: no retry, and no ordering against
   `message` updates.
5. Answer with the status that is true. A 2xx states that you verified the
   link.

   | Your situation | Answer |
   |---|---|
   | You looked up the chat and hold a link for it | `200` |
   | You looked up the chat and hold no link | `410` |
   | The lookup failed, the feature is off in your app, or anything else is uncertain | `503`. Never `200`, never `410` |

   After any answer other than a 2xx, and after a delivery Atum cannot confirm,
   Atum sends no further hint for that chat until you report `linked` again
   with a newer `reportSeq`.
6. Report every link and unlink with `reportBinding`, as in step 2. An app that
   does not report is never sent hints.

`readAtumChipDismiss` and `readAtumChipRefresh` each return `null` for an
envelope that carries more than one update kind.

## App actions

`toAtumReplyMarkup` and `toAtumChatChips` turn an action turn's chips into Atum
buttons and composer chips. `readAtumActionReply` recognizes the message that a
Confirm or Cancel button sends. Call it on every private text before the model.
They are exported from `./bot-api`, and alone from `./actions`.
See [App capabilities and actions](https://github.com/anka-ventures-labs/expert-app-sdk/blob/main/docs/app-capabilities.md).

## Side-panel context

A page open in Atum's side panel can share the item the user is looking at:

```ts
import { clearAtumPanelContext, publishAtumPanelContext } from "@anka-ventures/expert-atum/panel-context";

publishAtumPanelContext({ entity: { kind: "report", id: report.id, label: report.title } });
clearAtumPanelContext(); // when it closes
```

React apps use `useAtumPanelContext` from `@anka-ventures/expert-react`. In the bot,
`createAtumTextWebhook` adds `panelContext` to the admitted text, or call
`readAtumPanelContext(update)` from `./bot-api`.

`routeId` and `path` were seen by the Atum app. `entity` is the page speaking
through the user's device. Treat all of it as an untrusted hint: look the item up
again for the linked account, and never use it as identity or permission.

This needs an Atum version with Bot API 1.7 (`panel_context` in
`getCapabilities`). On older versions nothing is shared and messages arrive as before.
