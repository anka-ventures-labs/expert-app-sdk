# Consent and memory design

## What we adopted

| Candidate reviewed | Pattern used |
| --- | --- |
| [Expert Runtime](../packages/runtime/src/types.ts) and [Atum adapter](../packages/atum/src/route.ts) | Use authorized runtime scope and the writer seam. The adapter authenticates and calls the protocol parser before `open`. Compose app consent and shared memory there. |
| [Atum specialist protocol 0.1.0](https://www.npmjs.com/package/@atum-platform/specialist-protocol/v/0.1.0), Apache-2.0 | Use `parseTurnMemoryRequest` through the existing adapter and consume its `TurnMemoryRequest` and `TurnMemoryEntry` types. Reuse protocol validators for promotion fields. The installed public version supplies those field validators. Its platform-side promotion request schema is currently outside the public package. |
| Atum v0 Memory and Introductions contracts and federation design, Part 4 | Consume grant-filtered entries in the authenticated Turn only. Preserve attribution. Promotion is deliberate, subject-bound and versioned. Atum owns introductions, grant scope and sensitivity. |
| [Kantara Consent Receipt 1.1](https://kantara.atlassian.net/wiki/spaces/archive/pages/3508790/Consent) and [ISO/IEC TS 27560:2023](https://www.iso.org/standard/80392.html) | Use subject scope, decision ID/time, purpose, notice reference, collection surface and evidence. Kantara lists reciprocal royalty-free IPR with an opt-out to RAND. ISO material is copyrighted. These are field-design references. |
| [mem0 OSS deduplication](https://github.com/mem0ai/mem0/blob/main/docs/migration/oss-v2-to-v3.mdx), [Apache-2.0](https://github.com/mem0ai/mem0/blob/main/LICENSE) | Use exact deduplication after Unicode and whitespace normalization. The host brings extraction and ranking. |
| [Graphiti contradiction resolution](https://github.com/getzep/graphiti/blob/main/graphiti_core/utils/maintenance/edge_operations.py), [Apache-2.0](https://github.com/getzep/graphiti/blob/main/LICENSE) | Keep invalidated notes with an invalidation date and a replacement reference. |
| App reference implementation, reviewed read-only | Bind grants to exact notices. Pause optional capabilities while required consent is out of date. Serialize consent and memory effects. Check a supporting quote against genuine committed user text before changing memory. |

The packages use original TypeScript implementations. Their receipt shape is
app-local. Any interoperable receipt export is a separate design decision.

## PR description draft

Add `expert-consent` and `expert-memory` at 0.1.0, plus a synthetic
runtime and Atum composition. Consent decisions use versioned notice receipts
and a host transaction. Delayed work pins the receipt IDs it was admitted
under. Local memory combines exact deduplication, explicit contradictions,
user correction precedence and retrieval budgets under that same transaction
boundary. Atum shared memory uses the existing authenticated Turn parser and
an injected promotion transport. The adoption and license inventory above
documents the reused interfaces and design references.

The release verifier packs both packages and imports consent in an
Atum-free consumer and memory in a full consumer. The focused tests use
in-process storage and synthetic transport to exercise policy and composition.
A deployed host remains responsible for production database isolation,
authenticated evidence, retention and operational reconciliation.

### Local verification

Node.js 24.21.0 ran `npm run verify`. All 236 tests passed and all nine
archives passed the artifact checks. Fresh installs covered consent without
Atum and memory with its peers. Oxlint passed on the new TypeScript and
edited release scripts. Prettier passed on the new TypeScript, along with
`git diff --check`, the release-tag metadata check and the public-content
grep. The example tests include a queued write that loses to withdrawal
through the shared synthetic transaction.

### Review fixes

Extraction checks the server-assigned exchange commit time against the latest
applicable consent receipt at admission and again at write. A renewed required
grant also advances the cutoff for optional memory. A normalized evidence quote
needs eight Unicode letters or numbers by default. Hosts can set the minimum
and supply a synchronous grounding check.

Withdrawal stops memory use and queued work through the configured effects.
Explicit, authenticated erasure calls `eraseMemory`. The storage transaction
erases live and invalidated notes and fences previously committed exchanges
from extraction. The synthetic adapter preserves chat replay and uses the
last committed exchange order for that fence.

The shared-memory renderer emits labeled, delimited JSON for the writer's data
context. Promotion applies the platform sensitivity floor client-side and
holds lower-sensitivity replays for reconciliation. The release verifier
checks the memory package's supplemental Apache-2.0 attribution against its
checked-in notice while preserving the repository notice in the archive.

Node.js 24.21.0 passed `npm run verify` with 250 tests and nine verified
archives. Regression tests cover asynchronous validation, the effective grant
cutoff, withdrawal and re-grant around a committed turn, quote grounding,
erasure, sensitivity and shared-memory rendering. These use synthetic host
ports. Production hosts supply their own transactional erasure fence and a
shared server clock for grant and commit times.

### Decisions for owner follow-up

- Defer a local-only memory subpath export to a later release.
- Should a later release provide a persistent host adapter or an
  interoperable consent receipt export?
- Should the host offer a first-class, authenticated UUID resolution
  API for promotion from pairwise Turn subjects?
- Should a core renewal require optional reconfirmation? Current optional
  receipts resume when core consent returns. Queued work still requires
  fresh admission.
