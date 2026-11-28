# `@anka-ventures/expert-commerce`

A provider-free coordinator for one host-owned commerce operation.

The host supplies an opaque request, an atomic claim port and every effect. The
SDK does not identify a user or recipient, select a product or price, determine
eligibility or refund policy, call a payment provider, or persist data.

```ts
import { runCommerceOperation } from "@anka-ventures/expert-commerce";

const result = await runCommerceOperation({
  request: hostDefinedRequest,
  host: {
    claim: input => claimIdempotently(input),
    execute: input => performPurchasedWork(input),
    persist: input => saveOutput(input),
    settle: input => recordSettlementReceipt(input),
    compensate: input => applyHostCompensationPolicy(input),
  },
});
```

## Lifecycle contract

`claim` returns exactly one classification:

- `acquired` permits this invocation to execute once;
- `replay` supplies either a settled result or saved output whose receipt is
  still pending;
- `busy` means another owner currently holds the operation; or
- `refused` carries the host's own refusal reason; or
- `unknown` means claim ownership could have changed but cannot be confirmed.

Only `acquired` reaches `execute`. A successful execution is persisted before
settlement. A settled receipt returns `completed`. An uncertain settlement
returns `saved-receipt-pending`, preserving the distinction between saved output
and failed work.

Every host callback is also a runtime trust boundary. The coordinator accepts
only the documented discriminant and exact envelope fields. Malformed, nullish,
unknown or incomplete results are converted to `unknown` at that callback's
phase, so no later effect runs. A malformed settlement can only return
`saved-receipt-pending`; it cannot report completion without a present receipt.
Opaque claim, output, receipt, refusal and reason values remain host-defined;
present falsy values such as `false`, `0` and `""` are preserved.

The coordinator calls `compensate` only after an explicit `failed` execution or
an explicit `not-persisted` result. It calls compensation at most once in an
invocation. Explicitly `unknown` outcomes and thrown callbacks, including claim
acknowledgement loss, are held as
`pending` for authoritative host reconciliation; they are never retried or
treated as proof that compensation is safe. A replay calls none of execute,
persist, settle or compensate.

All outcomes are discriminated unions exported from the package root. The
package has no runtime dependencies and no database, Atum, React, model or
payment-provider integration.
