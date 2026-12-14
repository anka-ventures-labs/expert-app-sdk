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
Subscribe to both `message` and `chip_dismiss` when enabling dismissal.
Authenticate the webhook first, then call `readAtumChipDismiss(update)`.
Deduplicate its update ID and match the current owner, instance and revision
before applying a dismissal.
