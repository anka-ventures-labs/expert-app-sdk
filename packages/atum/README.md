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

