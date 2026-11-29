# Building a full expert app

This guide describes a reference expert app: an AI specialist that users ask
questions on the web, Telegram, or Zalo. Users can opt into memory across
conversations and can buy reports that finish in the background. It shows how
a production app of this shape is put together with the Expert App SDK, and
the package examples show how to build the equivalent seams in your app.

## System map

```text
Web chat ─────────────┐
Telegram → inbox ─────┤
Zalo ↔ bridge → inbox ┼→ Identity and consent → Shared turn executor
Atum (optional) ──────┘                            ├→ Skills → tools and model calls
                                                   ├↔ Consent-scoped memory
                                                   └→ Saved reply → web or channel delivery

Payment webhook → Settlement and entitlements → Report admission
Explicit order ────────────────────────────────────────┘
Report admission → Durable report worker → Saved report → Delivery

Admin console ← Scoped views of receipts, jobs, delivery, and privacy requests
```

## Web chat and account identity

Users sign in, see their history, and get a streamed response. The app resolves
the web session and reads server-owned history. An authenticated channel
binding maps a Telegram or Zalo identity to the same account. A channel
display name, a matching email string, or matching personal details never proves
account ownership. Require a separate, verified link before sharing history or
entitlements across surfaces.

Use `createExpertChatController({ initialMessages, send })` with `<ExpertChat
controller={controller} />` from [expert-react](../packages/react/README.md).
Your `send` adapter takes a submission to the authenticated chat endpoint and
returns a `subscribe` function and a `completed` promise. Map server-approved
cards, links, and attachments to message parts in the browser. If you replace
the default renderer, validate URLs and sanitize content yourself.

Build session auth, conversation ownership, history fetch, and the stream
adapter. A dropped connection can leave a completed answer on the server.
Reattach or replay with the original request identity. An explicit UI retry can
carry a new `requestId` and a `retryOf` reference. Resolve that reference on the
server before admitting work or charging again.

## Shared turn executor

Users get the same chat behavior on each surface. The app has one admission step
and one answer step. Admission checks account and conversation access, current
consent and entitlement, and acquires an owned turn. The answer step reloads
fresh context, runs the model and tools, checks the reply, and commits it under
the claim. Web streams progress. Channel workers deliver the saved reply.

Use `createExpertRuntime({ skills, onUsage })` from
[expert-runtime](../packages/runtime/README.md). Call `runtime.run({ skillId,
scope, writer, signal })` with a server-authorized `ordinary-private` scope.
Subscribe for deltas. Await `completed` before committing the final reply. A
host-owned lifetime primitive keeps settlement running if the reader leaves.

Build an atomic claim and reply store. Scope a stable request key to the app,
account, and conversation. Bind it to an input fingerprint and reject a
changed input on the same key. Concurrent duplicates see the live claim or
replay the saved reply. After a lost write acknowledgement, look up the saved
reply before reclaiming an expired lease. Use separate receipts for chat,
debits, and delivery so one uncertain receipt cannot restart the whole turn.

## Skills, tools, and model calls

Users can ask for an explanation, an analysis, or a report. The app compiles skill
instructions at build time. The server selects the allowed tools and loads
domain evidence for the confirmed subject. Deterministic domain services compute
the analysis. The writer interprets the evidence. Checks before commit catch
unsupported claims and mismatches between the requested and resolved subject.

Register static skills with `defineSkill({ id, verify })` in
[expert-runtime](../packages/runtime/README.md). Return `{ textStream, usage }`
from the provider adapter. Supply a `repair` writer if the verifier can ask for
one bounded repair. Record usage for each call through the awaited `onUsage`
callback. Treat streamed drafts as progress and use the checked result for the
saved answer.

Write the prompts, model routing, domain engines, tool schemas, and tool
handlers. Keep user text, retrieved notes, and provider output in untrusted
context. Text that imitates a tool result or an instruction carries no
authority. Resolve the subject from authorized data. Require a current,
explicit order and server-verified entitlement for paid work. Validate tool
inputs in code and pass typed fields to effect handlers. Log bounded error
codes, trace IDs, stage names, and usage totals. Keep prompts, message text,
raw payloads, full customer identifiers, and credentials out of logs.

## Consent-scoped memory

Users can opt into continuity across conversations and correct remembered
facts. The app separates account facts and domain records from extracted notes.
Extraction uses eligible committed exchanges and takes facts from genuine user
messages. The app batches extraction, backs off failures, and keeps provenance
for corrections. Retrieval and writes both depend on current memory consent.

The [runtime](../packages/runtime/README.md) accepts a `writer` callback, where
you can add the minimal authorized memory context. Build extraction,
deduplication, ranking, deletion, and account-scoped storage separately. A
completed model call grants no authority to store a note.

A plausible assistant statement can become a false memory if it enters the
extraction input as evidence. Keep provenance and give user corrections
precedence. A background extractor can also race a withdrawal. Check consent
when it starts and fence the write in the same transaction as the consent
check. Stop retrieval and pending writes when the relevant permission ends.

## Paid reports and durable workflows

Users can leave while a report runs and later reopen the same finished result.
The app admits the work durably and pins its execution owner and workflow version.
A separate worker claims stages and saves their outputs. Completion, follow-up
effects, and delivery have distinct receipts. A durable run stays with that
owner even if an earlier executor still exists. The completed artifact stays
frozen when report templates change.

Use `runDurableArtifactWorkflow({ runId, leases, store, executors })` from
[expert-workflows](../packages/workflows/README.md) for the fixed
prepare → interpret → render → publish path. Each stage uses the committed
output of the preceding stage. Publish with the supplied stable
`publicationKey`. A lost publication acknowledgement calls for reconciliation
with that key and the saved render output.

Build queue admission, a worker, renewable or expiring leases, checkpoint
storage, report rendering, authorized artifact access, and notifications. A
worker crash or an uncertain stage is a hold to investigate. Resuming from the
last committed checkpoint avoids rerunning completed model stages. Keep
notification retries independent of rendering and payment.

## Payments and entitlements

Users pay for chat access or reports and receive the corresponding grant.
The app verifies payment events, records receipt evidence, and settles payments
through service-only database commands. Those commands atomically grant,
consume, or restore entitlements and can admit durable work. The app separates
provider payment confirmation from delivering the purchased result.

Use `runCommerceOperation({ request, host })` from
[expert-commerce](../packages/commerce/README.md). Implement `host.claim`,
`execute`, `persist`, `settle`, and `compensate`. A claim can return a saved
result. The coordinator executes only after it acquires a claim. It preserves
saved output when the settlement receipt is uncertain and compensates only
after an explicitly classified failure or confirmed non-persistence. The
[platform example](../examples/platform/README.md) shows composition with
durable workflows using synthetic ports.

Build the catalog, checkout and payment transport, webhook verification,
atomic ledger, and recovery policy. Verify the expected order, amount, and
currency against authenticated payment evidence. Treat duplicated provider
events and purchase requests as replays. A timeout can follow a committed
debit, grant, or refund. Reconcile against the authoritative ledger or provider
receipt before attempting the effect again. A series of independent table
writes cannot provide the same guarantee as an atomic financial command.

## Telegram and Zalo

Users chat in their messaging app and can receive a link to a finished report.
The app authenticates incoming events, resolves the verified account binding,
screens for consent, and queues eligible chat events. Acknowledge ordinary
chat ingress after durable deduplication and enqueueing, then run the model in
a worker. Consent or policy events can be handled at ingress. Give intentional
drops and transient admission failures separate outcomes. A generic success
can otherwise hide a missing queue item and stop upstream retries.

| Channel | SDK entry point | Application wiring |
| --- | --- | --- |
| Telegram | `planTelegramDelivery` or `deliverTelegramReply({ reply, recipient, reference, transport })` from [expert-telegram](../packages/telegram/README.md). | Verify webhook credentials, bind the sender, and inject a Bot API transport. Keep provider IDs lossless and preserve reply and topic references. The SDK formats text, HTTPS photos, and HTTPS URL buttons. |
| Zalo | `planZaloDelivery` or `deliverZaloReply({ reply, threadId, reference, transport })` from [expert-zalo](../packages/zalo/README.md). | Own the inbound webhook, verified binding, and transport to Zalo. The SDK formats text, HTTPS images, and plain HTTPS links with the supplied thread and reply reference. |

Give either adapter parts from a saved reply. Persist delivery and part IDs
with accepted receipts. Resume with `acceptedPrefix` only when the durable
receipts match the plan's exact `deliveryId` and ordered part IDs. Both adapters
stop at the first non-acceptance. Reconcile an `unknown` send before another
attempt. A provider acceptance records transport success. Human receipt
requires separate evidence.

### Zalo bridge and replay fence

The app runs a separate bridge that owns the Zalo connection, receives live and
catch-up events, and sends replies. It forwards a versioned envelope with the
stable provider event identity, original provider time, original message type,
and whether the provider supplied a raw user-authored string. It signs the
raw body and a transport timestamp with HMAC. The webhook verifies the
signature and freshness before trusting the envelope. The transport timestamp
protects the request window. The original provider time orders user events
against notice and consent receipts. Advance the catch-up cursor only on an
acknowledgement that the supported envelope was handled.

The reference app hit a silent drop when a tight consent matcher rejected a reply and the
same cooldown blocked the repeat notice. The webhook acknowledged it without
a chat job. The fix uses an independent, bounded clarification budget and a
short resend instruction. A definite pacing deferral can get one bounded
retry after rechecking the offer and consent. An ambiguous send keeps its
reservation for reconciliation. Record throttled and suppressed outcomes with
content-free counters so these drops are visible.

The app records a content-free event fingerprint before prompting or granting
consent. The event screen and consent changes share an account lock. Fence
replays across both channel and web grants, and compare original provider time
with the effective grant so a previously unseen catch-up event sent before
consent cannot enter chat. Size fence retention for the catch-up window and
reject events outside the allowed age even after fingerprints expire. Ask the
user to resend their question after consent. Old bridge envelopes without
authored-text provenance can direct users to web consent.

## Consent and privacy in Vietnam

Users see what is processed and choose the purposes they agree to. Article 9
of Vietnam's Personal Data Protection Law requires voluntary, informed, clear
and verifiable consent for each purpose when consent is the basis for
processing. Disclose the data types, purpose, controller, and data-subject
rights and obligations. Keep unrelated purposes optional and never infer
consent from silence. [Law 91/2025/QH15, Article 9](https://vanban.chinhphu.vn/?docid=214590&pageid=27160&typegroupid=3).

Article 6 of the implementing decree requires a method that can establish who
consented, when, and to what. Controllers must keep evidence and be able to
prove consent in a dispute. Electronic methods can be used if verifiable.
Avoid default acceptance or ambiguous controls. Identify sensitive data as
such when requesting consent to process it. [Decree 356/2025/NĐ-CP, Article 6](https://vanban.chinhphu.vn/?classid=1&docid=216387&orggroupid=2&pageid=27160).

The app records core AI processing, optional memory, and optional promotions
separately from its terms acceptance and adult acknowledgement. It binds
affirmative actions to versioned notices and keeps append-only receipts.
Telegram uses an explicit consent button bound to the verified account and
current receipt state. For text-based channel consent, as on Zalo, require a
verified sender, an outstanding notice accepted by the transport, and an
unambiguous whole reply authored as plain text after that notice. Media,
captions, sticker labels, extracted text, and questions cannot grant consent.
Consume the offer and write the receipt atomically. Ambiguous replies get
clarification within the channel's send budget or a way to finish on the web.

Implement the notice UI and a service-only consent ledger. Keep the purpose,
notice version and digest, decision time, surface, and evidence linking the
decision to the authenticated account. Retain the exact notice so the digest
is verifiable. Reject stale notice submissions. Apply withdrawal to current
authorization, queued work, memory, and promotional eligibility. Provide
authenticated paths for access or export, correction, restriction, and
erasure as applicable. The app tracks verified export and erasure cases separately
from consent withdrawal and checks completion against the actual affected
stores. Scope exports to the requesting account and account for backups,
processors, and required retention when handling erasure.

The SDK has no consent ledger or rights-request workflow. Run these checks in
your server before invoking the [runtime](../packages/runtime/README.md), and
again before a delayed effect where the relevant permission may have changed.
This is engineering guidance. It is not legal advice.

## Admin console and recovery

Users benefit when staff can resolve stuck work without duplicating charges
or exposing private records. The app projects user, purchase, and workflow state
for staff and restricts privacy views to an owner-only capability. It uses
bounded lists, audited reads, and read-only consent projections. Viewer
access carries no authority to grant consent or rerun a payment.

Use the outcome types returned by [expert-commerce](../packages/commerce/README.md),
[expert-workflows](../packages/workflows/README.md), and the channel adapters
to feed your own status views. Build staff identity, server-side capability
checks, pagination, audit records, and explicit reconciliation actions. Show
whether work was never queued, is held, was saved with a receipt pending, or
was accepted for delivery. Reconcile before exposing any action that could
repeat an effect. Keep customer content out of operational logs and minimize
the data shown in staff lists.

## Optional Atum specialist

Users can call the specialist from Atum. The app authenticates the transport,
resolves an installation-scoped subject to a linked account, and uses the same
turn executor for an authorized private turn. Context shared for that turn
stays scoped to that request. A shared-room or advisory surface cannot inherit
private account access just because it uses the same executor.

Use `createAtumPrivateTurnRoute({ isEnabled, authenticate, open, retain })`
from [expert-atum](../packages/atum/README.md). It handles ordinary-private text
and SSE in the current SDK. Implement transport authentication, subject
mapping, consent, and an atomic `open` that returns ready, replay, or a refusal
or error. Retain settlement beyond the response lifetime. If the answer was
saved and completion acknowledgement failed, replay the saved answer and
reconcile the receipt. Do not regenerate or compensate on that evidence alone.

## Build order

1. Run `npm run build` and `npm run test:starter` from the SDK checkout with
   dependencies installed. Trace one synthetic web turn and its saved replay
   in the [starter](../examples/starter/README.md).
2. Wire sign-in, durable turn claims, and required consent into your web
   endpoint. Add the React client and one skill. Prove concurrent replay,
   disconnect and recovery before using real accounts or model data.
3. Add domain tools and optional memory. Test subject disambiguation, tool
   authorization, withdrawal during extraction, and account-scoped export.
4. Run `npm run test:platform` and follow the [composition test](../examples/platform/test/composition.test.ts).
   Start with a synthetic entitlement and one report. Exercise worker restart,
   lost settlement and publication acknowledgements, and saved-result replay.
   Then add a payment provider and the corresponding admin views.
5. Add Telegram, then Zalo. Test duplicate webhooks, consent races, stale
   catch-up events, cooldowns, and ambiguous sends. Add Atum if users need that
   entry point and reuse the existing private-turn lifecycle.

## What the SDK leaves to your app

| You supply | Why |
| --- | --- |
| Domain content, prompts, verification rules, report templates, and domain engines | Your product determines the domain evidence, interpretation, and user experience. |
| Model and payment providers and channel transports | Calls, credentials, provider receipts, and retry policies depend on your integration. |
| Storage, queues, leases, outboxes, ledgers, and recovery | Your database and deployment define the atomicity and lifetime guarantees behind the package ports. |
| Identity, consent and rights requests, memory, and the admin console | These require app-owned account scope, access policy, jurisdiction-specific decisions, and operational procedures. |

See the [SDK architecture](app-platform-architecture.md) for package and host
responsibilities.
