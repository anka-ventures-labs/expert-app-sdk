# `@anka-ventures/expert-workflows`

A queue- and database-neutral durable coordinator for one fixed artifact path:

```text
prepare -> interpret -> render -> publish
```

The exported `durableArtifactWorkflow` is a frozen versioned descriptor. It is
not a plugin registry or a generic DAG. `runDurableArtifactWorkflow` claims one
host lease and visits the three declared checkpoints in order. A dependent stage
runs only after the store returns the previous output as durably `cached`.

```ts
import { runDurableArtifactWorkflow } from "@anka-ventures/expert-workflows";

const result = await runDurableArtifactWorkflow({
  runId: "opaque-artifact-request",
  leases,
  store,
  executors: {
    prepare: input => prepareArtifact(input),
    interpret: input => interpretArtifact(input),
    render: input => renderArtifact(input),
    publish: input => publishArtifact(input),
  },
});
```

Executors return one explicit status: `acquired`, `cached`, `busy`,
`uncertain`, or `refused`. An acquired operation supplies its raw `answer` and
may supply a host-owned `observe` promise. The package creates no timer. If the
observer selects an acquired/unresolved or uncertain outcome first, the runner
records a hold and a late raw answer cannot commit or advance the workflow.
Thrown, malformed and unrecognized lease/store/executor results are normalized
to uncertainty. Once the run lease is known, uncertainty is returned only after
`recordHold` succeeds. If that durable write fails, the runner throws
`DurableWorkflowError` with code `hold_not_recorded` so a caller cannot mistake
an in-memory decision for a saved hold.

Every fresh stage output is committed before the next checkpoint opens.
Publication receives only the canonical output returned by the committed render
checkpoint. Its `publicationKey` is stable across retries. A host publisher must
use that key for idempotency or reconciliation; after an acknowledgement is lost,
the workflow can replay publication from the cached artifact without rerunning
prepare, interpret, or render.

Because the deliberately small store port has no checkpoint close/expire
operation, an executor or commit that returns `busy` or `refused` after a
checkpoint was acquired is recorded as an uncertainty hold under that claim.
`busy`/`refused` returned before acquisition remain ordinary terminal
dispositions. Run-lease release is best-effort: a release exception never
replaces a durably completed or already-held result, and the host remains
responsible for lease expiry/reconciliation.

Applications own the lease and checkpoint implementation, durable hold policy,
authorization, providers, artifacts, queues, retries, reconciliation, delivery,
commerce and compensation. This package contains no persistence client, queue,
timer, provider call, financial policy or refund inference.
