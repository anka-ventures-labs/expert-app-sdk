# @anka-ventures/expert-consent

Record app-purpose decisions and enforce them before an expert app runs a turn
or performs a delayed effect. Use Node.js 20.9 or newer with ESM and the
`@anka-ventures/expert-runtime` peer. The app builds the notice screen and
supplies its own authenticated storage.

## Notices and receipts

Use `definePurposes` with typed purpose IDs, required or optional status, a
notice version and digest, and any withdrawal effects. `digestNotice` hashes
the exact UTF-8 notice content. Retain the rendered notice or its exact
source with the same version. Include any meaningful localization variant in
your notice policy and evidence so the digest remains reproducible.

Call `recordConsent` with an authenticated app/account scope, the notice the
user actually saw, a stable action ID, a surface, and a reference to explicit
evidence. The host verifies that reference against the user's action.
Changes append receipts. Grants with an outdated notice are rejected.
Withdrawals are accepted even if a notice has changed. Replaying the same
action ID returns the original receipt. Reusing it for a different decision
is rejected.
Invalid change input rejects the `recordConsent` promise.

Implement `ConsentStorage.transact` with a serialization boundary shared by
consent changes, admission and fenced effects for this scope. Read the last
committed receipt by ledger order. Append the receipt and its configured
`stop_memory` or `cancel_queued_work` intents atomically. Dispatch each
intent idempotently using its receipt ID and effect, and scope cancellation
to work affected by that event.
Withdrawal does not delete stored notes. Handle erasure through a separate,
authenticated user flow. For local notes, the host can call
[`eraseMemory`](../memory/README.md#app-local-notes) from that flow.

## Current consent and delayed effects

`decideConsent` is pure. `checkPurposeConsent` reads a scoped transaction and
returns `current`, `outdated`, `withdrawn`, `none` or `paused`. A matching
optional grant pauses while any required grant is missing, outdated or
withdrawn. The optional grant can become current again when required consent
returns. Delayed jobs capture an exact checkpoint with `captureConsent` and
use `recheckConsent` inside effect admission. The checkpoint includes
`effectiveAt`, the latest recorded grant time across the purpose and its
required dependencies. Any new receipt for the purpose or its required
dependencies makes the old checkpoint ineligible.

In the Atum adapter's authenticated `open`, resolve the subject and call
`requireConsent(tx, registry, claimTurn)` in your admission transaction.
A denial throws `ConsentRequiredError` with code `consent_required`. Start
`runtime.run` only from a successful admission. Where claiming and running
are separate operations, recheck before generation and fence protected
persistence in its owning transaction. Skip the protected callback when a
consent read fails. The [example](../../examples/atum-memory/README.md)
shows the runtime and Atum handoff.

Atum owns cross-app grants and introductions. The app owns its purposes.
Only record an installation-derived grant when your app's notice explicitly
describes that action as consent and the host can prove the user saw the exact
notice and made the matching affirmative choice.

See the [design and verification notes](../../docs/consent-memory-design.md).
