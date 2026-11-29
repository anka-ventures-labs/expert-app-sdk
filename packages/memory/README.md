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

Call `write(scope, exchangeId, checkpoint, proposal)` with a stable proposal
ID, a single-valued fact slot, the candidate, and a supporting quote from
the identified user message. The SDK checks the normalized quote against the
committed user text. The app owns semantic entailment, slot assignment and the
decision to propose a contradiction. For differing content, name the active
note as `contradicts`. Same-slot exact duplicates are skipped. A replacement
keeps the earlier note with its invalidation timestamp and replacement ID.
Newer user corrections from trusted ingress take precedence over extraction.
Use a separate explicit user flow for deletion or erasure.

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

## Atum shared memory

Use `sharedMemoryForTurn(turn)` inside `expert-atum`'s authenticated `open`
callback. The adapter uses the specialist protocol parser and validates
grant-scoped memory before opening the turn. `renderSharedMemory(entries)`
returns JSON text with the source app, source kind and date alongside each
entry. Treat it as attributed, untrusted context. Keep it within the turn
and out of local notes, logs and delayed extraction inputs.

For a deliberate promotion, create a client with
`createAtumMemoryClient({ appProtocolVersion, transport })` and call
`promote(input, signal)`. Supply a bound platform user UUID obtained through
an authorized host path. The Turn's pairwise subject is for account mapping.
Use the app version pinned by Atum, a stable idempotency key, a source kind,
date and category. Set `raiseSensitivity: true` to request additional
protection. Atum enforces the sensitivity floor and derives sender provenance
from the scoped credential.

Inject a POST transport that resolves `/memory` against your Atum platform API
mount, attaches the `memory.write` credential server-side, and rejects
redirects. The SDK sets both protocol version headers. Handle `created`,
`replayed`, `rejected` and `unknown` results. The platform uses
`memory_subject_not_bound` for an unauthorized subject relationship. Keep
the same key and payload when reconciling an ambiguous promotion under your
host's policy. The SDK makes one transport call per invocation.

See the [composition example](../../examples/atum-memory/README.md) and
[design and verification notes](../../docs/consent-memory-design.md).
