# App capabilities and actions

An expert app needs its bot to know three things: which screens exist, what the
bot may do by itself, and what only the user may do. Describe them once in a
registry. The SDK turns that registry into the prompt, the model's tools, the
buttons and the checks on the reply, so they cannot disagree.

**Every app defines capabilities.** An app with no actions still lists its
screens.

The [starter](../examples/starter/src/actions.ts) has a complete, tested example
with one action of each kind. This page explains the parts and what your app must
supply.

| Import | What it has |
| --- | --- |
| `@anka-ventures/expert-runtime/actions` | Registry, prompt, tools, executor, confirmation route, UI parts |
| `@anka-ventures/expert-runtime/server-truth` | The guard that removes claims no receipt proves |
| `@anka-ventures/expert-react` | `ExpertActionConfirmCard`, `ExpertActionReceipt`, `useAtumPanelContext` |
| `@anka-ventures/expert-atum/bot-api` | Atum buttons, reply reader, panel context reader |

The runtime entry points work without Atum.

## 1. Define the registry

`defineAppCapabilities` takes the same `routes` as `defineAppNavigationMap`, plus
`actions`. An existing navigation map keeps working unchanged. The function
throws on a definition that is unsafe or incomplete, so call it when the module
loads and let a mistake fail the build.

Each action has one policy:

| Policy | The bot | Allowed effects |
| --- | --- | --- |
| `execute_now` | Does it in the turn | `read`, `create`, `update`, `opt_out` |
| `confirm_first` | Proposes it; the server runs it after the user presses Confirm | Everything except `opt_in`, `identity`, `payment` |
| `handoff_only` | Gives a button to the screen where the user does it | Any |

Consent opt-in, identity and payment are always `handoff_only`. Such an action has no
handler, so no model output can perform it.

Some rules for the fields:

- **Input** is a small, closed JSON schema. Names such as `user_id`, `price` or
  `token` are refused: identity, prices and credentials come from the server.
- **`publicData`** is an optional closed scalar schema for public result fields.
  Omit it to keep handler data out of receipts and tool results. If the data
  does not match the entire schema, the SDK drops it. Return only approved
  public fields and a server-authored summary, never a service response.
- **`commerce: true`** on an action or **`commerceOnly: true`** on a screen
  marks content that shows a price or leads to a purchase. A commerce-free turn does not contain it anywhere.
- **`claimPatterns`** are the ways a reply could say that the action is done, in
  every language the bot speaks. Match the wording, not the whole sentence.
- **`description`** and **`whenToUse`** are read by the model. Do not put prices
  or offers in them.

## 2. Run a turn

Build the turn on the server after your own authentication:

```ts
const session = executor.forTurn({
  scope,             // from the session or the verified bot binding
  bindingRevision,   // changes when the user signs in or links again
  turnId,            // the request id, or the bot update id
  channel: "atum_bot",
  locale: "vi",
  commerceFree: true, // unless trusted surface policy says otherwise
  shared: false,      // true in a group: no actions and no buttons at all
  authorize: (actionId, input, phase) => mayStillAct(scope, turnId, actionId, input, phase),
  host: { notebook },
});
const system = [persona, renderAppCapabilitiesPrompt(session.view)].join("\n\n");
const tools = toOpenAiTools(session.tools);
// For each tool call the model makes:
const result = await session.execute(name, argumentsJson);
```

Send `result` to the model as the tool result. It has fixed text for each status
and never has a confirmation id or code. `authorize` runs before every effect,
including a replay: check there that the account, the link and the consent are
still current. Verify the action and arguments against the authenticated user’s
own request or UI choice. A tool call or a panel selection alone cannot authorize a write.

Handlers receive an `idempotencyKey` that stays the same for one logical action.
Store it with the write, in the same transaction, and make a repeat return the
first result. The executor alone cannot make a write happen once.

Return `failed` only when nothing was written. If a write may have happened,
throw or return `uncertain`. The SDK never repeats an uncertain action, and tells
the user to check.

## 3. Confirm first

`prepare` reads the current state once and returns both the text the user sees
and a `fingerprint` of that state. After Confirm, the handler receives it as
`expectedFingerprint`. Compare it inside the write transaction and return
`refused` when it changed.

### Store

`createMemoryPendingActionStore()` is for tests and one-process development. A
real app implements `PendingActionStore` on its database. This is a reference
table; adapt the types to your schema.

```sql
create table app_pending_actions (
  id               text primary key,
  code             text,
  app_id           text not null,
  account_id       text not null,
  conversation_id  text not null,
  channel          text not null,
  binding_revision text not null,
  turn_id          text not null,
  action_id        text not null,
  input            jsonb not null,
  input_hash       text not null,
  contract_hash    text not null,
  fingerprint      text not null,
  locale           text not null,
  summary          jsonb not null,
  state            text not null check (state in
                     ('pending','executing','executed','failed','uncertain','cancelled','expired','superseded')),
  misses           integer not null default 0,
  receipt          jsonb,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  settled_at       timestamptz
);
create unique index app_pending_actions_one_live
  on app_pending_actions (app_id, account_id, conversation_id, channel, binding_revision)
  where state in ('pending','executing','uncertain');
create unique index app_pending_actions_turn
  on app_pending_actions (app_id, account_id, conversation_id, channel, binding_revision, turn_id);
create unique index app_pending_actions_code
  on app_pending_actions (app_id, account_id, conversation_id, channel, binding_revision, code)
  where code is not null;

-- Claim by id. No row means that someone else won, or that it is not theirs.
update app_pending_actions set state = 'executing'
 where id = $1 and app_id = $2 and account_id = $3 and conversation_id = $4
   and channel = $5 and binding_revision = $6
   and state = 'pending' and expires_at > now()
 returning *;
```

- **`propose`** locks the account or binding row first. Return this turn's row if
  it exists, then an `executing` or `uncertain` row if there is one. Otherwise
  supersede the pending row and insert, all in one transaction. Store
  `contractHash` unchanged with the row. It binds the effect, commerce flag,
  linked screen id and schemas. Include a version in your fingerprint for
  handler semantics that change independently of these fields.
- **`decide`** compares all five binding columns every time, for an id and for a
  code. A well-formed code that matches nothing counts as a miss on the live row,
  and five misses cancel it. Deduplicate misses by the binding and trusted
  `decisionTurnId` in this transaction, even across replacement proposals.
- **`settle`** moves only an `executing` row.

Only the server may touch this table: grant nothing to public or client roles.
Clear codes and inputs you no longer need, purge settled rows within 30 days, and
sooner when an account is erased. Test the store with two database connections,
including a crash after the handler's write and before `settle`. An `executing`
row left behind needs a job that checks the real outcome.

### Web and panel

`createActionConfirmationHandler` is the `POST` route. Give it your session check
and an origin check, for example `requestIsSameOrigin` from
`@anka-ventures/expert-runtime/proxy` with your public origin as
`configuredOrigin`. It answers `{ "receipt": { status, summary, link? } }`. An
unknown, foreign or old id always gets the same "expired" answer.

Store `toActionMessagePart(session.receipts)` with the assistant message and
render it as a host part:

```tsx
<ExpertChat
  controller={controller}
  renderMessagePart={(part) =>
    part.type === "host" && part.kind === EXPERT_ACTION_PART_KIND
      ? (part.payload as ExpertActionPartPayload).receipts.map((receipt) =>
          receipt.confirmation ? (
            <ExpertActionConfirmCard
              key={receipt.receiptId}
              confirmation={receipt.confirmation}
              submit={submitDecision}
            />
          ) : (
            <ExpertActionReceipt key={receipt.receiptId} {...receipt} />
          ),
        )
      : renderYourOtherParts(part) // text, links, images: this replaces the default renderer
  }
/>
```

`submitDecision` posts the decision and resolves with the `receipt`. **Reject on
a lost or unreadable response.** The card then says that the result is unknown
instead of guessing. Resolve with `{ status: "offline", summary: "" }` only when
the request certainly did not leave the device.

The part contains a confirmation id. Build model history from message text only,
never from parts.

### Atum bot

`toAtumReplyMarkup(session.chips(), { commerceFree })` gives Confirm and Cancel
buttons that send a phrase with a one-time code as the user's own message. Before
anything else, check each private text:

```ts
const reply = readAtumActionReply(message.text);
if (reply) {
  // Not a message for the model: do not store the code in history.
  const result = await executor[reply.decision]({ ...turn, ref: { code: reply.code } });
  return sendText(result.summary);
}
```

It accepts only the whole message, so quoting a code or asking the bot to
"confirm" does nothing. Intercept quoted and malformed decision attempts too.
Keep their codes out of history, logs and model requests. Verify the original
private sender and show the server's proposed change, cost and expiry with the buttons.

`toAtumChatChips` makes composer chips from the links and
always leaves confirmations out. Both throw on a commerce chip when the surface
is commerce-free, because that is a bug in the turn.

## 4. Check the reply

Before you save or send the model's text:

```ts
const guard = createServerTruthGuard(guardOptionsFromCapabilities(capabilities));
const { text, stripped, reasons } = await guard.guard({ text: draft, receipts: session.receipts });
const reply = text.trim() || honestFallback(locale);
```

The guard removes leaked tool syntax and each sentence that says an action is
done when this turn has no `executed` receipt for it. Questions, conditions and
negations stay. When a sentence names a target, such as a ticker, an amount or a
quoted name, a receipt alone is not proof that the names match: supply
`matchesOutcome` to verify and keep it.

Give the guard the complete registry, not the filtered view, so that it also
catches a claim about an action hidden on this surface. For purchase claims, pass
the `purchase` patterns and `loadPurchaseFacts`, which reads paid orders from
your ledger.

`reasons` are fixed codes and may be logged. `samples` can contain user data:
keep them out of ordinary logs. The guard rejects replies over 65,536 UTF-16
units and drops normalized sentences over 8,192 units. Keep host regular
expressions bounded and test them on long inputs.

## 5. Panel context

When an app page is open in Atum's side panel, the page can say which item the
user is looking at. The bot then understands "how about this?".

On the page:

```tsx
useAtumPanelContext(report ? { kind: "report", id: report.id, label: report.title } : null);
```

Without React, call `publishAtumPanelContext` and `clearAtumPanelContext` from
`@anka-ventures/expert-atum/panel-context`. Outside a top-level Atum panel, and
on versions of Atum that do not know this message, they do nothing.

In the bot, `createAtumTextWebhook` passes `panelContext` to `admit`. With your
own webhook, call `readAtumPanelContext(update)`.

**It is a hint from the user's device, not a fact.** It proves nothing about who
the user is, what they own or what they may do:

- Look the entity up again for the linked account. If it is not theirs or does
  not exist, continue as if there were no context.
- Never use it to authorize an action or to fill in a confirmation.
- Give the model your own record of the item. If you show it the label, mark it
  as untrusted text.
- An invalid context is dropped and the message is still delivered.

`path` must be a plain pathname and the whole message at most 512 bytes. A page
with other characters in its path shares nothing. Keep names and other personal
data out of `label` unless the user already sees them on that page.

The devkit's mock platform can send a message with a context
(`mock.sendText(chatId, text, { panelContext })`) and press an action button
(`mock.pressReply(chatId, "Xác nhận")`).

## Checklist

- [ ] Every screen and action the bot may mention is in the registry.
- [ ] `authorize` reads current state, and handlers store the idempotency key
      with their write.
- [ ] The pending store is durable and tested with two connections.
- [ ] Bot texts go through `readAtumActionReply` before the model.
- [ ] Every reply goes through the guard, retries and fallbacks included.
- [ ] A commerce-free turn shows no price, offer or paid screen in the prompt,
      the tools, the buttons or a fallback text.
- [ ] Panel context is looked up again for the linked account.
