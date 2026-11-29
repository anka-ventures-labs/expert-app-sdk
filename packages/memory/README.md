# @anka-ventures/expert-memory

Use app-local memory in an expert app and consume Atum's grant-scoped shared
memory for an authenticated Turn. Use Node.js 20.9 or newer with ESM and the
`@anka-ventures/expert-consent` and `@atum-platform/specialist-protocol` peers.

## App-local notes

Use `createLocalMemory({ storage, registry, purpose })` with a host store and
the app purpose that covers local memory. `admitExtraction(scope, exchangeId)`
returns eligible text and a checkpoint for a committed exchange. Set message
origins from authenticated ingress and preserve the committed exchange as an
authoritative record. Give the extractor only the returned user messages.
Assistant, tool, forwarded and derived text are ineligible evidence.
The exchange must have committed at or after the latest grant time across
the memory purpose and its required purposes. Use a shared server clock for
grant receipts and exchange commits. Admission and write both check that time.

Call `write(scope, exchangeId, checkpoint, proposal)` with a stable proposal
ID, a single-valued fact slot, the candidate, and a supporting quote from
the identified user message. The SDK requires a matching normalized quote
with at least eight Unicode letters or numbers by default. Set
`minEvidenceQuoteLength` to a positive integer to change that threshold.
An extractor can still propose unsupported content from a genuine quote.
Hosts should supply `ground(content, quote)` for sensitive categories. The
callback receives normalized strings, runs inside the write transaction, and
must return `true` for the proposal to proceed. Keep it synchronous and bounded.
The app owns slot assignment and contradiction decisions. For differing
content, name the active note as `contradicts`. Same-slot exact duplicates
are skipped. A replacement keeps the earlier note with its invalidation
timestamp and replacement ID.
Newer user corrections from trusted ingress take precedence over extraction.

Implement `LocalMemoryStorage.transact` using the same app/account
serialization boundary as consent writes. In a write transaction, the SDK
rechecks the checkpoint before loading evidence, handling deduplication and
applying the change. The storage implementation atomically inserts the note
and records any invalidation, using the replacement's committed timestamp.
Keep one active note per slot and give proposals unique scoped IDs. Commit
ordering comes from the host. For `read(scope, budget)`, supply bounded,
ranked candidates. The SDK checks current consent before reading candidates
and applies note-count and UTF-8 content budgets. Scope retrieval results to
the immediate operation and recheck before delayed use.

Withdrawal stops use of local memory and does not delete stored notes. Call
`eraseMemory(scope)` from an explicit, authenticated user erasure flow, even
if consent has already been withdrawn. In `eraseNotes()`, delete all scoped
notes including invalidated ones, or tombstone them without retained note
content or provenance. In the same transaction, record the last committed
exchange order so `loadExchange` hides exchanges at or before that order
from extraction. This fences delayed writes and fresh extraction of erased
history. The host handles erasure in other stores and any separate chat history.
Use the host's erasure case ID to reconcile retries before repeating a completed request.

## Atum shared memory

Use `sharedMemoryForTurn(turn)` inside `expert-atum`'s authenticated `open`
callback. The adapter uses the specialist protocol parser and validates
grant-scoped memory before opening the turn. `renderSharedMemory(entries)`
returns a `<shared_memory>` block labeled as untrusted context, with JSON
that carries the source app, source kind and date alongside each entry.
Place the entire block in the writer's data context. Keep trusted instructions
in their own prompt field or message and tell the model to use the block only
as reference data. Keep it within the turn and out of local notes, logs and
delayed extraction inputs.

For a deliberate promotion, create a client with
`createAtumMemoryClient({ appProtocolVersion, transport })` and call
`promote(input, signal)`. Supply a bound platform user UUID obtained through
an authorized host path. The Turn's pairwise subject is for account mapping.
Use the app version pinned by Atum, a stable idempotency key, a source kind,
date and category. The client sends `sensitive` for `health`, `concern` and
`spiritual`. Set `raiseSensitivity: true` to request that level for other
categories. Atum enforces its own floor and derives sender provenance from the
scoped credential.

Inject a POST transport that resolves `/memory` against your Atum platform API
mount, attaches the `memory.write` credential server-side, and rejects
redirects. The SDK sets both protocol version headers. Handle `created`,
`replayed`, `rejected` and `unknown` results. The platform uses
`memory_subject_not_bound` for an unauthorized subject relationship. Keep
the same key and payload when reconciling an ambiguous promotion under your
host's policy. A replay whose stored sensitivity is lower than requested
returns `{ kind: "unknown", reason: "invalid_response", status: 200 }`.
Reconcile the stored entry through your host's policy. The SDK makes one
transport call per invocation.

## Attribution

Exact deduplication adapts patterns from [mem0](https://github.com/mem0ai/mem0)
and note invalidation adapts patterns from [Graphiti](https://github.com/getzep/graphiti).
Both projects are licensed under Apache-2.0.

See the [composition example](../../examples/atum-memory/README.md) and
[design and verification notes](../../docs/consent-memory-design.md).
