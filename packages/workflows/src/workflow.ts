import {
  DurableWorkflowError,
  type AcquiredObservation,
  type AcquiredWork,
  type CommitCheckpointResult,
  type CommitPublicationResult,
  type DurableArtifactWorkflowResult,
  type HaltedWorkflowRun,
  type OpenCheckpointResult,
  type OpenPublicationResult,
  type ArtifactStageId,
  type ArtifactWorkflowDescriptor,
  type RunClaimResult,
  type RunDurableArtifactWorkflowInput,
  type WorkAttempt,
  type WorkflowDisposition,
  type WorkflowPhase,
} from "./types.js";

const NO_DEPENDENCIES = Object.freeze([]) as readonly [];
const PREPARE_DEPENDENCY = Object.freeze(["prepare"]) as readonly ["prepare"];
const INTERPRET_DEPENDENCY = Object.freeze([
  "interpret",
]) as readonly ["interpret"];
const ARTIFACT_STAGES: ArtifactWorkflowDescriptor["stages"] = Object.freeze([
  Object.freeze({ id: "prepare", dependsOn: NO_DEPENDENCIES }),
  Object.freeze({ id: "interpret", dependsOn: PREPARE_DEPENDENCY }),
  Object.freeze({ id: "render", dependsOn: INTERPRET_DEPENDENCY }),
]);

export const durableArtifactWorkflow: ArtifactWorkflowDescriptor = Object.freeze({
  id: "expert.durable-artifact",
  version: 1,
  stages: ARTIFACT_STAGES,
  publication: Object.freeze({ id: "publish", dependsOn: "render" }),
});

interface RunContext {
  readonly runId: string;
  readonly leaseToken: string;
  readonly executedStages: ArtifactStageId[];
  publicationAttempted: boolean;
}

type StageResult<T> =
  | { readonly kind: "ready"; readonly output: T }
  | { readonly kind: "halt"; readonly result: HaltedWorkflowRun };

type SelectedAnswer<T> =
  | { readonly kind: "answer"; readonly output: T }
  | {
      readonly kind: "hold";
      readonly status: "acquired" | "uncertain";
      readonly reason: string;
    };

export async function runDurableArtifactWorkflow<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
>(
  input: RunDurableArtifactWorkflowInput<
    TPrepared,
    TInterpretation,
    TArtifact,
    TReceipt
  >,
): Promise<DurableArtifactWorkflowResult<TArtifact, TReceipt>> {
  if (typeof input.runId !== "string" || input.runId.length === 0) {
    throw new DurableWorkflowError(
      "invalid_run_id",
      "A workflow run id must be a non-empty opaque string.",
    );
  }

  const runIdentity = {
    workflowId: durableArtifactWorkflow.id,
    workflowVersion: durableArtifactWorkflow.version,
    runId: input.runId,
  } as const;
  let rawClaim: unknown;
  try {
    rawClaim = await input.leases.claimRun(runIdentity);
  } catch {
    return uncertainRun(
      "Run lease claim did not return a conclusive result.",
    );
  }
  const claim = normalizeRunClaim(rawClaim);
  if (claim === undefined) {
    return uncertainRun("Run lease claim returned a malformed result.");
  }
  if (claim.status !== "acquired") {
    return haltFromDisposition(claim, "run", [], false);
  }

  const context: RunContext = {
    runId: input.runId,
    leaseToken: claim.leaseToken,
    executedStages: [],
    publicationAttempted: false,
  };

  try {
    const prepared = await runStage(
      input,
      context,
      "prepare",
      () => input.executors.prepare({ runId: input.runId }),
    );
    if (prepared.kind === "halt") return prepared.result;

    const interpreted = await runStage(
      input,
      context,
      "interpret",
      () =>
        input.executors.interpret({
          runId: input.runId,
          prepared: prepared.output,
        }),
    );
    if (interpreted.kind === "halt") return interpreted.result;

    const rendered = await runStage(
      input,
      context,
      "render",
      () =>
        input.executors.render({
          runId: input.runId,
          prepared: prepared.output,
          interpretation: interpreted.output,
        }),
    );
    if (rendered.kind === "halt") return rendered.result;

    return await publishArtifact(
      input,
      context,
      rendered.output,
      publicationKey(input.runId),
    );
  } finally {
    try {
      await input.leases.releaseRun({
        ...runIdentity,
        leaseToken: claim.leaseToken,
      });
    } catch {
      // Lease release is best-effort. It must not replace a completed result,
      // a durable hold, or the specific error proving that a hold was not saved.
    }
  }
}

async function runStage<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
  TOutput,
>(
  input: RunDurableArtifactWorkflowInput<
    TPrepared,
    TInterpretation,
    TArtifact,
    TReceipt
  >,
  context: RunContext,
  stageId: ArtifactStageId,
  execute: () => PromiseLike<WorkAttempt<TOutput>> | WorkAttempt<TOutput>,
): Promise<StageResult<TOutput>> {
  const stageIdentity = {
    workflowId: durableArtifactWorkflow.id,
    workflowVersion: durableArtifactWorkflow.version,
    runId: context.runId,
    leaseToken: context.leaseToken,
    stageId,
  } as const;
  let rawOpened: unknown;
  try {
    rawOpened = await input.store.openCheckpoint(stageIdentity);
  } catch {
    const result = await hold(
      input,
      context,
      stageId,
      undefined,
      "uncertain",
      "Checkpoint open did not return a conclusive result.",
    );
    return { kind: "halt", result };
  }
  const opened = normalizeOpenCheckpoint(rawOpened);
  if (opened === undefined) {
    const result = await hold(
      input,
      context,
      stageId,
      claimTokenFromMalformed(rawOpened),
      "uncertain",
      "Checkpoint open returned a malformed result.",
    );
    return { kind: "halt", result };
  }
  if (opened.status === "cached") {
    return { kind: "ready", output: opened.output as TOutput };
  }
  if (opened.status !== "acquired") {
    if (opened.status === "uncertain") {
      const result = await hold(
        input,
        context,
        stageId,
        undefined,
        "uncertain",
        opened.reason,
      );
      return { kind: "halt", result };
    }
    return {
      kind: "halt",
      result: haltFromDisposition(
        opened,
        stageId,
        context.executedStages,
        context.publicationAttempted,
      ),
    };
  }

  let rawAttempt: unknown;
  try {
    rawAttempt = await execute();
  } catch {
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      "acquired",
      "Stage execution did not resolve after its checkpoint was acquired.",
    );
    return { kind: "halt", result };
  }

  const attempt = normalizeWorkAttempt<TOutput>(rawAttempt);
  if (attempt === undefined) {
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      "uncertain",
      "Stage executor returned a malformed result.",
    );
    return { kind: "halt", result };
  }

  const selected = await selectAttempt(attempt, () => {
    context.executedStages.push(stageId);
  });
  if (selected.kind === "halt") {
    if (selected.result.status === "acquired" || selected.result.status === "uncertain") {
      const result = await hold(
        input,
        context,
        stageId,
        opened.claimToken,
        selected.result.status,
        selected.result.reason,
      );
      return { kind: "halt", result };
    }
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      "uncertain",
      `Stage executor returned ${selected.result.status} after its checkpoint was acquired: ${selected.result.reason}`,
    );
    return { kind: "halt", result };
  }

  let rawCommitted: unknown;
  try {
    rawCommitted = await input.store.commitCheckpoint({
      ...stageIdentity,
      claimToken: opened.claimToken,
      output: selected.output,
    });
  } catch {
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      "uncertain",
      "Checkpoint commit acknowledgement was not observed.",
    );
    return { kind: "halt", result };
  }

  const committed = normalizeCommitCheckpoint(rawCommitted);
  if (committed === undefined) {
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      "uncertain",
      "Checkpoint commit returned a malformed result.",
    );
    return { kind: "halt", result };
  }

  if (committed.status === "cached") {
    return { kind: "ready", output: committed.output as TOutput };
  }
  if (committed.status === "acquired" || committed.status === "uncertain") {
    const result = await hold(
      input,
      context,
      stageId,
      opened.claimToken,
      committed.status,
      committed.reason,
    );
    return { kind: "halt", result };
  }

  const result = await hold(
    input,
    context,
    stageId,
    opened.claimToken,
    "uncertain",
    `Checkpoint commit returned ${committed.status} without closing the acquired checkpoint: ${committed.reason}`,
  );
  return { kind: "halt", result };
}

async function publishArtifact<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
>(
  input: RunDurableArtifactWorkflowInput<
    TPrepared,
    TInterpretation,
    TArtifact,
    TReceipt
  >,
  context: RunContext,
  artifact: TArtifact,
  key: string,
): Promise<DurableArtifactWorkflowResult<TArtifact, TReceipt>> {
  const publicationIdentity = {
    workflowId: durableArtifactWorkflow.id,
    workflowVersion: durableArtifactWorkflow.version,
    runId: context.runId,
    leaseToken: context.leaseToken,
    publicationKey: key,
  } as const;
  let rawOpened: unknown;
  try {
    rawOpened = await input.store.openPublication(publicationIdentity);
  } catch {
    return await hold(
      input,
      context,
      "publish",
      undefined,
      "uncertain",
      "Publication open did not return a conclusive result.",
    );
  }
  const opened = normalizeOpenPublication(rawOpened);
  if (opened === undefined) {
    return await hold(
      input,
      context,
      "publish",
      claimTokenFromMalformed(rawOpened),
      "uncertain",
      "Publication open returned a malformed result.",
    );
  }
  if (opened.status === "cached") {
    return completedResult(
      artifact,
      opened.receipt as TReceipt,
      context,
    );
  }
  if (opened.status !== "acquired") {
    if (opened.status === "uncertain") {
      return await hold(
        input,
        context,
        "publish",
        undefined,
        "uncertain",
        opened.reason,
      );
    }
    return haltResult(opened.status, "publish", opened.reason, context);
  }

  context.publicationAttempted = true;
  let rawAttempt: unknown;
  try {
    rawAttempt = await input.executors.publish({
      runId: context.runId,
      artifact,
      publicationKey: key,
    });
  } catch {
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      "acquired",
      "Publication did not resolve after its checkpoint was acquired.",
    );
  }

  const attempt = normalizeWorkAttempt<TReceipt>(rawAttempt);
  if (attempt === undefined) {
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      "uncertain",
      "Publication executor returned a malformed result.",
    );
  }

  const selected = await selectAttempt(attempt);
  if (selected.kind === "halt") {
    if (selected.result.status === "acquired" || selected.result.status === "uncertain") {
      return await hold(
        input,
        context,
        "publish",
        opened.claimToken,
        selected.result.status,
        selected.result.reason,
      );
    }
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      "uncertain",
      `Publication executor returned ${selected.result.status} after its checkpoint was acquired: ${selected.result.reason}`,
    );
  }

  let rawCommitted: unknown;
  try {
    rawCommitted = await input.store.commitPublication({
      ...publicationIdentity,
      claimToken: opened.claimToken,
      receipt: selected.output,
    });
  } catch {
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      "uncertain",
      "Publication acknowledgement commit was not observed.",
    );
  }

  const committed = normalizeCommitPublication(rawCommitted);
  if (committed === undefined) {
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      "uncertain",
      "Publication commit returned a malformed result.",
    );
  }

  if (committed.status === "cached") {
    return completedResult(
      artifact,
      committed.receipt as TReceipt,
      context,
    );
  }
  if (committed.status === "acquired" || committed.status === "uncertain") {
    return await hold(
      input,
      context,
      "publish",
      opened.claimToken,
      committed.status,
      committed.reason,
    );
  }
  return await hold(
    input,
    context,
    "publish",
    opened.claimToken,
    "uncertain",
    `Publication commit returned ${committed.status} without closing the acquired checkpoint: ${committed.reason}`,
  );
}

async function selectAttempt<T>(
  attempt: WorkAttempt<T>,
  onAcquired?: () => void,
): Promise<StageResult<T>> {
  if (attempt.status === "cached") {
    return { kind: "ready", output: attempt.output };
  }
  if (attempt.status !== "acquired") {
    return {
      kind: "halt",
      result: {
        status: attempt.status,
        phase: "run",
        reason: attempt.reason,
        executedStages: Object.freeze([]),
        publicationAttempted: false,
      },
    };
  }

  onAcquired?.();
  const selected = await selectAcquired(attempt);
  if (selected.kind === "answer") {
    return { kind: "ready", output: selected.output };
  }
  return {
    kind: "halt",
    result: {
      status: selected.status,
      phase: "run",
      reason: selected.reason,
      executedStages: Object.freeze([]),
      publicationAttempted: false,
    },
  };
}

async function selectAcquired<T>(
  attempt: AcquiredWork<T>,
): Promise<SelectedAnswer<T>> {
  const answer = Promise.resolve(attempt.answer).then<
    SelectedAnswer<T>,
    SelectedAnswer<T>
  >(
    (output) => output === undefined
      ? {
          kind: "hold",
          status: "uncertain",
          reason: "Acquired work resolved without a required output.",
        }
      : { kind: "answer", output },
    () => ({
      kind: "hold",
      status: "acquired",
      reason: "Acquired work did not resolve with an output.",
    }),
  );
  if (attempt.observe === undefined) return await answer;

  const observation = Promise.resolve(attempt.observe).then<
    SelectedAnswer<T>,
    SelectedAnswer<T>
  >(
    (observed) => {
      const valid = normalizeObservation(observed);
      return valid === undefined
        ? {
            kind: "hold",
            status: "uncertain",
            reason: "The acquired-work observer returned a malformed result.",
          }
        : {
            kind: "hold",
            status: valid.status,
            reason: valid.reason,
          };
    },
    () => ({
      kind: "hold",
      status: "uncertain",
      reason: "The acquired-work observer failed before a result was selected.",
    }),
  );
  return await Promise.race([answer, observation]);
}

function normalizeRunClaim(value: unknown): RunClaimResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "acquired") {
    return isNonEmptyString(record.leaseToken)
      ? { status: "acquired", leaseToken: record.leaseToken }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeOpenCheckpoint(
  value: unknown,
): OpenCheckpointResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "output")
      ? { status: "cached", output: record.output }
      : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.claimToken)
      ? { status: "acquired", claimToken: record.claimToken }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeCommitCheckpoint(
  value: unknown,
): CommitCheckpointResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "output")
      ? { status: "cached", output: record.output }
      : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.reason)
      ? { status: "acquired", reason: record.reason }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeOpenPublication(
  value: unknown,
): OpenPublicationResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "receipt")
      ? { status: "cached", receipt: record.receipt }
      : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.claimToken)
      ? { status: "acquired", claimToken: record.claimToken }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeCommitPublication(
  value: unknown,
): CommitPublicationResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "receipt")
      ? { status: "cached", receipt: record.receipt }
      : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.reason)
      ? { status: "acquired", reason: record.reason }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeWorkAttempt<T>(value: unknown): WorkAttempt<T> | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "output")
      ? { status: "cached", output: record.output as T }
      : undefined;
  }
  if (record.status === "acquired") {
    if (!isPromiseLike<T>(record.answer)) return undefined;
    if (record.observe === undefined) {
      return { status: "acquired", answer: record.answer };
    }
    return isPromiseLike<AcquiredObservation>(record.observe)
      ? {
          status: "acquired",
          answer: record.answer,
          observe: record.observe,
        }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeObservation(value: unknown): AcquiredObservation | undefined {
  const record = asRecord(value);
  if (
    (record?.status === "acquired" || record?.status === "uncertain")
    && isNonEmptyString(record.reason)
  ) {
    return { status: record.status, reason: record.reason };
  }
  return undefined;
}

function normalizeDisposition(
  record: Record<string, unknown>,
): WorkflowDisposition | undefined {
  if (
    (record.status === "busy"
      || record.status === "uncertain"
      || record.status === "refused")
    && isNonEmptyString(record.reason)
  ) {
    return { status: record.status, reason: record.reason };
  }
  return undefined;
}

function claimTokenFromMalformed(value: unknown): string | undefined {
  const record = asRecord(value);
  return record?.status === "acquired" && isNonEmptyString(record.claimToken)
    ? record.claimToken
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function hasRequiredValue(
  record: Record<string, unknown>,
  key: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
    && record[key] !== undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return false;
  }
  try {
    return typeof (value as { readonly then?: unknown }).then === "function";
  } catch {
    return false;
  }
}

async function hold<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
>(
  input: RunDurableArtifactWorkflowInput<
    TPrepared,
    TInterpretation,
    TArtifact,
    TReceipt
  >,
  context: RunContext,
  phase: ArtifactStageId | "publish",
  claimToken: string | undefined,
  status: "acquired" | "uncertain",
  reason: string,
): Promise<HaltedWorkflowRun> {
  try {
    await input.store.recordHold({
      workflowId: durableArtifactWorkflow.id,
      workflowVersion: durableArtifactWorkflow.version,
      runId: context.runId,
      leaseToken: context.leaseToken,
      phase,
      claimToken,
      status,
      reason,
    });
  } catch {
    throw new DurableWorkflowError(
      "hold_not_recorded",
      `The workflow could not durably record its ${phase} hold.`,
    );
  }
  return haltResult(status, phase, reason, context);
}

function uncertainRun(reason: string): HaltedWorkflowRun {
  return Object.freeze({
    status: "uncertain",
    phase: "run",
    reason,
    executedStages: Object.freeze([]),
    publicationAttempted: false,
  });
}

function haltFromDisposition(
  disposition: WorkflowDisposition,
  phase: WorkflowPhase,
  executedStages: readonly ArtifactStageId[],
  publicationAttempted: boolean,
): HaltedWorkflowRun {
  return Object.freeze({
    status: disposition.status,
    phase,
    reason: disposition.reason,
    executedStages: Object.freeze([...executedStages]),
    publicationAttempted,
  });
}

function haltResult(
  status: HaltedWorkflowRun["status"],
  phase: WorkflowPhase,
  reason: string,
  context: RunContext,
): HaltedWorkflowRun {
  return Object.freeze({
    status,
    phase,
    reason,
    executedStages: Object.freeze([...context.executedStages]),
    publicationAttempted: context.publicationAttempted,
  });
}

function completedResult<TArtifact, TReceipt>(
  artifact: TArtifact,
  receipt: TReceipt,
  context: RunContext,
): DurableArtifactWorkflowResult<TArtifact, TReceipt> {
  return Object.freeze({
    status: "cached",
    artifact,
    receipt,
    executedStages: Object.freeze([...context.executedStages]),
    publicationAttempted: context.publicationAttempted,
  });
}

function publicationKey(runId: string): string {
  return JSON.stringify([
    durableArtifactWorkflow.id,
    durableArtifactWorkflow.version,
    runId,
    "publish",
  ]);
}
