# Building a full expert app

Build an Atum specialist that answers questions, remembers preferences with
consent and can run durable reports. A companion web app can reuse the same
authorized turn lifecycle.

## System map

```text
Authenticated Atum Turn ─┐
Companion web chat ──────┴→ Identity and consent → Shared turn executor
                                                   ├→ Skills, tools and model calls
                                                   ├↔ Consent-scoped local memory
                                                   └→ Saved reply → Atum SSE or web stream

Atum grants → Attributed shared memory in the authenticated Turn
Explicit order → Settlement and entitlements → Durable report worker → Saved report
Admin console ← Scoped views of receipts, jobs and privacy requests
```

## Atum specialist

Users can call the specialist from Atum. The app authenticates the transport,
resolves an installation-scoped subject to a linked account, and uses the same
turn executor for an authorized private turn. Context shared for that turn
stays scoped to that request. A shared-room or advisory surface cannot inherit
private account access just because it uses the same executor.

Use `createAtumPrivateTurnRoute({ isEnabled, authenticate, open, retain })`
from [expert-atum](../packages/atum/README.md). It handles ordinary-private text
and SSE in the current SDK. Implement transport authentication, subject
mapping, [required consent](#app-purpose-consent), and an atomic `open` that returns ready, replay, or a refusal
or error. Retain settlement beyond the response lifetime. If the answer was
saved and completion acknowledgement failed, replay the saved answer and
reconcile the receipt. Do not regenerate or compensate on that evidence alone.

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

### App capabilities

Every app describes its screens and actions in one registry with
`defineAppCapabilities`, so the bot knows where things are and what it may do.
Actions run at once, after the user confirms, or only by the user. A guard removes
any claim in the reply that no receipt proves. Follow
[App capabilities and actions](app-capabilities.md).

## App-purpose consent

Use [expert-consent](../packages/consent/README.md) to define the purposes
required for a turn and optional purposes such as local memory. Hash and
retain the exact notices. Bind each affirmative action to an authenticated
app account, notice version and digest, surface and evidence reference.
The host writes append-only receipts and withdrawal effects atomically.
Build a user-facing notice and controls to inspect or withdraw choices.

Call `requireConsent` inside host admission before `runtime.run`. For
delayed effects, capture the relevant receipt IDs at admission and recheck
inside the effect transaction. An optional grant pauses when required consent
falls out of date. Atum owns cross-app grants and introductions. Treat an
installation as app-purpose consent only when your notice explicitly
describes that choice and you can verify the action against the notice.

Build authenticated access, export, correction and erasure as your app
requires. Keep the case history for these requests separate from receipts.

## Consent and privacy in Vietnam

When consent is the basis for processing, give users a voluntary, informed,
clear and verifiable choice for each purpose. Disclose the types of data,
the purpose, the controller, and the person's rights and obligations. Keep
unrelated purposes optional and require an affirmative choice.
[Law 91/2025/QH15, Article 9](https://vanban.chinhphu.vn/?docid=214590&pageid=27160&typegroupid=3)

Use a consent method that can establish who agreed, when, and to what.
Retain the evidence so the controller can prove consent in a dispute.
Verifiable electronic methods are permitted. Use clear controls with no
preselected acceptance and identify sensitive data when requesting consent
to process it.
[Decree 356/2025/NĐ-CP, Article 6](https://vanban.chinhphu.vn/?classid=1&docid=216387&orggroupid=2&pageid=27160)

Use [expert-consent](../packages/consent/README.md) to record core processing,
optional memory, and optional promotions under distinct purpose IDs. Keep
terms acceptance and any age acknowledgement separate. Tie each authenticated
action to the exact notice, a decision time, its surface, and verifiable
evidence. Use a server-only ledger and retain the exact notices alongside their
version and digest. Recheck authorization before a delayed effect and stop
affected work upon withdrawal.

Provide authenticated access, export, correction, restriction and erasure as
applicable. Scope exports to the verified account. Track erasure separately
from withdrawal and verify completion across the affected stores, processors
and backups, subject to applicable retention requirements. An explicit
local-note erasure flow can use `eraseMemory` from
[expert-memory](../packages/memory/README.md#app-local-notes).

## Consent-scoped memory

Use [expert-memory](../packages/memory/README.md) to load eligible committed
user messages for extraction, fence writes and reads with current consent,
and apply bounded retrieval. Extract only from exchanges committed under the
current grant. Use a host-owned slot for each single-valued fact and validate
that a proposal follows from its supporting quote.
Contradictions invalidate earlier notes with provenance. A user correction
takes precedence over extraction. Put the consent check and memory write in
the same transaction so a withdrawal and a delayed write serialize.

Pull shared entries from the already-parsed Atum Turn in `open` and pass them
to the writer as attributed, untrusted data. Keep shared entries request-scoped.
Use the promotion client only for deliberately shared facts about a subject
Atum has bound to your app. The [consent and memory example](../examples/atum-memory/README.md)
shows the composed lifecycle with synthetic ports.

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

## Additional messaging surfaces

The [Telegram](../packages/telegram/README.md) and
[Zalo](../packages/zalo/README.md) packages format and deliver saved replies.
Each app verifies inbound identity, owns durable admission and reconciles
uncertain delivery receipts with its provider.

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

## Build order

1. Run `npm run build` and `npm run test:atum-memory` and trace a synthetic
   Atum Turn through required consent, generation and saved-reply replay.
2. Wire production transport authentication, account mapping and durable
   claims. Add a companion web client if needed. Test concurrent replay,
   disconnect and recovery before using real accounts or model data.
3. Add domain tools and optional memory. Test subject disambiguation, tool
   authorization, withdrawal during extraction and account-scoped export.
4. Follow the [workflow composition](../examples/platform/README.md) for a
   synthetic entitlement and one report. Exercise worker restart, lost
   settlement and publication acknowledgements, and saved-result replay.

## What the SDK leaves to your app

| You supply | Why |
| --- | --- |
| Domain content, prompts, verification rules, report templates, and domain engines | Your product determines the domain evidence, interpretation, and user experience. |
| Model and payment providers and channel transports | Calls, credentials, provider receipts, and retry policies depend on your integration. |
| Storage, queues, leases, outboxes, ledgers, and recovery | Your database and deployment define the atomicity and lifetime guarantees behind the package ports. |
| Identity, consent and rights requests, memory, and the admin console | These require app-owned account scope, access policy, jurisdiction-specific decisions, and operational procedures. |

See the [SDK architecture](app-platform-architecture.md) for package and host
responsibilities.
