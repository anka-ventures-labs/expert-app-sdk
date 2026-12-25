import {
  DurableWorkflowError,
  type AcquiredObservation,
  type AcquiredWork,
  type ArtifactStageId,
  type ArtifactWorkflowDescriptor,
  type CommitCheckpointResult,
  type CommitPublicationResult,
  type DurableArtifactWorkflowResult,
  type HaltedWorkflowRun,
  type OpenCheckpointResult,
  type OpenPublicationResult,
  type RunClaimResult,
  type RunDurableArtifactWorkflowInput,
  type WorkAttempt,
  type WorkflowDisposition,
  type WorkflowPhase,
} from "./types.js";

const NO_DEPENDENCIES = Object.freeze([]) as readonly [];
const PREPARE_DEPENDENCY = Object.freeze(["prepare"]) as readonly ["prepare"];
const INTERPRET_DEPENDENCY = Object.freeze(["interpret"]) as readonly ["interpret"];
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

type StepResult<T> =
  | { readonly kind: "ready"; readonly output: T }
  | { readonly kind: "halt"; readonly result: HaltedWorkflowRun };

type SelectedAnswer<T> =
  | { readonly kind: "answer"; readonly output: T }
  | { readonly kind: "hold"; readonly status: "acquired" | "uncertain"; readonly reason: string };

export async function runDurableArtifactWorkflow<TPrepared, TInterpretation, TArtifact, TReceipt>(
  input: RunDurableArtifactWorkflowInput<TPrepared, TInterpretation, TArtifact, TReceipt>,
): Promise<DurableArtifactWorkflowResult<TArtifact, TReceipt>> {
  if (typeof input.runId !== "string" || input.runId.length === 0) {
    throw new DurableWorkflowError("invalid_run_id", "A workflow run id must be a non-empty opaque string.");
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
    return haltStatic("uncertain", "run", "Run lease claim did not return a conclusive result.");
  }
  const claim = normalizeRunClaim(rawClaim);
  if (claim === undefined) return haltStatic("uncertain", "run", "Run lease claim returned a malformed result.");
  if (claim.status !== "acquired") return haltStatic(claim.status, "run", claim.reason);

  const context: RunContext = {
    runId: input.runId,
    leaseToken: claim.leaseToken,
    executedStages: [],
    publicationAttempted: false,
  };

  try {
    const prepared = await runStage(input, context, "prepare", () => input.executors.prepare({ runId: input.runId }));
    if (prepared.kind === "halt") return prepared.result;

    const interpreted = await runStage(input, context, "interpret", () =>
      input.executors.interpret({ runId: input.runId, prepared: prepared.output }),
    );
    if (interpreted.kind === "halt") return interpreted.result;

    const rendered = await runStage(input, context, "render", () =>
      input.executors.render({ runId: input.runId, prepared: prepared.output, interpretation: interpreted.output }),
    );
    if (rendered.kind === "halt") return rendered.result;

    const key = JSON.stringify([durableArtifactWorkflow.id, durableArtifactWorkflow.version, input.runId, "publish"]);
    const publicationIdentity = { ...runIdentity, leaseToken: context.leaseToken, publicationKey: key } as const;
    const published = await runGuardedStep<TPrepared, TInterpretation, TArtifact, TReceipt, TReceipt>(input, context, {
      phase: "publish",
      label: "Publication",
      open: () => input.store.openPublication(publicationIdentity),
      normalizeOpen: normalizeOpenPublication,
      onBeforeExecute: () => {
        context.publicationAttempted = true;
      },
      execute: () => input.executors.publish({ runId: context.runId, artifact: rendered.output, publicationKey: key }),
      commit: (claimToken, receipt) =>
        input.store.commitPublication({ ...publicationIdentity, claimToken, receipt }),
      normalizeCommit: normalizeCommitPublication,
      commitFailMessage: "Publication acknowledgement commit was not observed.",
      execFailMessage: "Publication did not resolve after its checkpoint was acquired.",
    });
    if (published.kind === "halt") return published.result;
    return Object.freeze({
      status: "cached",
      artifact: rendered.output,
      receipt: published.output,
      executedStages: Object.freeze([...context.executedStages]),
      publicationAttempted: context.publicationAttempted,
    });
  } finally {
    try {
      await input.leases.releaseRun({ ...runIdentity, leaseToken: claim.leaseToken });
    } catch {
      // Lease release is best-effort.
    }
  }
}

function runStage<TPrepared, TInterpretation, TArtifact, TReceipt, TOutput>(
  input: RunDurableArtifactWorkflowInput<TPrepared, TInterpretation, TArtifact, TReceipt>,
  context: RunContext,
  stageId: ArtifactStageId,
  execute: () => PromiseLike<WorkAttempt<TOutput>> | WorkAttempt<TOutput>,
): Promise<StepResult<TOutput>> {
  const stageIdentity = {
    workflowId: durableArtifactWorkflow.id,
    workflowVersion: durableArtifactWorkflow.version,
    runId: context.runId,
    leaseToken: context.leaseToken,
    stageId,
  } as const;
  return runGuardedStep(input, context, {
    phase: stageId,
    label: "Checkpoint",
    open: () => input.store.openCheckpoint(stageIdentity),
    normalizeOpen: normalizeOpenCheckpoint,
    onAcquiredWork: () => {
      context.executedStages.push(stageId);
    },
    execute,
    commit: (claimToken, output) => input.store.commitCheckpoint({ ...stageIdentity, claimToken, output }),
    normalizeCommit: normalizeCommitCheckpoint,
    commitFailMessage: "Checkpoint commit acknowledgement was not observed.",
    execFailMessage: "Stage execution did not resolve after its checkpoint was acquired.",
  });
}

async function runGuardedStep<TPrepared, TInterpretation, TArtifact, TReceipt, TOutput>(
  input: RunDurableArtifactWorkflowInput<TPrepared, TInterpretation, TArtifact, TReceipt>,
  context: RunContext,
  step: {
    readonly phase: ArtifactStageId | "publish";
    readonly label: "Checkpoint" | "Publication";
    readonly open: () => unknown;
    readonly normalizeOpen: (value: unknown) => { readonly status: "cached"; readonly value: unknown } | { readonly status: "acquired"; readonly claimToken: string } | WorkflowDisposition | undefined;
    readonly onBeforeExecute?: () => void;
    readonly onAcquiredWork?: () => void;
    readonly execute: () => PromiseLike<WorkAttempt<TOutput>> | WorkAttempt<TOutput>;
    readonly commit: (claimToken: string, value: TOutput) => unknown;
    readonly normalizeCommit: (value: unknown) => { readonly status: "cached"; readonly value: unknown } | { readonly status: "acquired"; readonly reason: string } | WorkflowDisposition | undefined;
    readonly commitFailMessage: string;
    readonly execFailMessage: string;
  },
): Promise<StepResult<TOutput>> {
  const haltWithHold = async (
    claimToken: string | undefined,
    status: "acquired" | "uncertain",
    reason: string,
  ): Promise<StepResult<TOutput>> => ({
    kind: "halt",
    result: await hold(input, context, step.phase, claimToken, status, reason),
  });

  let rawOpened: unknown;
  try {
    rawOpened = await step.open();
  } catch {
    return haltWithHold(undefined, "uncertain", `${step.label} open did not return a conclusive result.`);
  }
  const opened = step.normalizeOpen(rawOpened);
  if (opened === undefined) {
    return haltWithHold(claimTokenFromMalformed(rawOpened), "uncertain", `${step.label} open returned a malformed result.`);
  }
  if (opened.status === "cached") return { kind: "ready", output: opened.value as TOutput };
  if (opened.status !== "acquired") {
    if (opened.status === "uncertain") return haltWithHold(undefined, "uncertain", opened.reason);
    return { kind: "halt", result: haltResult(opened.status, step.phase, opened.reason, context) };
  }

  step.onBeforeExecute?.();
  let rawAttempt: unknown;
  try {
    rawAttempt = await step.execute();
  } catch {
    return haltWithHold(opened.claimToken, "acquired", step.execFailMessage);
  }
  const execNoun = step.phase === "publish" ? "Publication" : "Stage";
  const attempt = normalizeWorkAttempt<TOutput>(rawAttempt);
  if (attempt === undefined) {
    return haltWithHold(opened.claimToken, "uncertain", `${execNoun} executor returned a malformed result.`);
  }

  const selected = await selectAttempt(attempt, step.onAcquiredWork);
  if (selected.kind === "halt") {
    if (selected.result.status === "acquired" || selected.result.status === "uncertain") {
      return haltWithHold(opened.claimToken, selected.result.status, selected.result.reason);
    }
    return haltWithHold(
      opened.claimToken,
      "uncertain",
      `${execNoun} executor returned ${selected.result.status} after its checkpoint was acquired: ${selected.result.reason}`,
    );
  }

  let rawCommitted: unknown;
  try {
    rawCommitted = await step.commit(opened.claimToken, selected.output);
  } catch {
    return haltWithHold(opened.claimToken, "uncertain", step.commitFailMessage);
  }
  const committed = step.normalizeCommit(rawCommitted);
  if (committed === undefined) {
    return haltWithHold(opened.claimToken, "uncertain", `${step.label} commit returned a malformed result.`);
  }
  if (committed.status === "cached") return { kind: "ready", output: committed.value as TOutput };
  if (committed.status === "acquired" || committed.status === "uncertain") {
    return haltWithHold(opened.claimToken, committed.status, committed.reason);
  }
  return haltWithHold(
    opened.claimToken,
    "uncertain",
    `${step.label} commit returned ${committed.status} without closing the acquired checkpoint: ${committed.reason}`,
  );
}

async function selectAttempt<T>(attempt: WorkAttempt<T>, onAcquired?: () => void): Promise<StepResult<T>> {
  if (attempt.status === "cached") return { kind: "ready", output: attempt.output };
  if (attempt.status !== "acquired") {
    return { kind: "halt", result: haltStatic(attempt.status, "run", attempt.reason) };
  }
  onAcquired?.();
  const selected = await selectAcquired(attempt);
  return selected.kind === "answer"
    ? { kind: "ready", output: selected.output }
    : { kind: "halt", result: haltStatic(selected.status, "run", selected.reason) };
}

async function selectAcquired<T>(attempt: AcquiredWork<T>): Promise<SelectedAnswer<T>> {
  const answer = Promise.resolve(attempt.answer).then<SelectedAnswer<T>, SelectedAnswer<T>>(
    (output) =>
      output === undefined
        ? { kind: "hold", status: "uncertain", reason: "Acquired work resolved without a required output." }
        : { kind: "answer", output },
    () => ({ kind: "hold", status: "acquired", reason: "Acquired work did not resolve with an output." }),
  );
  if (attempt.observe === undefined) return await answer;

  const observation = Promise.resolve(attempt.observe).then<SelectedAnswer<T>, SelectedAnswer<T>>(
    (observed) => {
      const valid = normalizeObservation(observed);
      return valid === undefined
        ? { kind: "hold", status: "uncertain", reason: "The acquired-work observer returned a malformed result." }
        : { kind: "hold", status: valid.status, reason: valid.reason };
    },
    () => ({
      kind: "hold",
      status: "uncertain",
      reason: "The acquired-work observer failed before a result was selected.",
    }),
  );
  return await Promise.race([answer, observation]);
}

function normalizeOpen(value: unknown, cachedKey: "output" | "receipt") {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, cachedKey) ? { status: "cached" as const, value: record[cachedKey] } : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.claimToken)
      ? { status: "acquired" as const, claimToken: record.claimToken }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeCommit(value: unknown, cachedKey: "output" | "receipt") {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, cachedKey) ? { status: "cached" as const, value: record[cachedKey] } : undefined;
  }
  if (record.status === "acquired") {
    return isNonEmptyString(record.reason) ? { status: "acquired" as const, reason: record.reason } : undefined;
  }
  return normalizeDisposition(record);
}

const normalizeOpenCheckpoint = (value: unknown) =>
  normalizeOpen(value, "output") as ReturnType<typeof normalizeOpen> & (OpenCheckpointResult | unknown);
const normalizeCommitCheckpoint = (value: unknown) =>
  normalizeCommit(value, "output") as ReturnType<typeof normalizeCommit> & (CommitCheckpointResult | unknown);
const normalizeOpenPublication = (value: unknown) =>
  normalizeOpen(value, "receipt") as ReturnType<typeof normalizeOpen> & (OpenPublicationResult | unknown);
const normalizeCommitPublication = (value: unknown) =>
  normalizeCommit(value, "receipt") as ReturnType<typeof normalizeCommit> & (CommitPublicationResult | unknown);

function normalizeRunClaim(value: unknown): RunClaimResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "acquired") {
    return isNonEmptyString(record.leaseToken) ? { status: "acquired", leaseToken: record.leaseToken } : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeWorkAttempt<T>(value: unknown): WorkAttempt<T> | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (record.status === "cached") {
    return hasRequiredValue(record, "output") ? { status: "cached", output: record.output as T } : undefined;
  }
  if (record.status === "acquired") {
    if (!isPromiseLike<T>(record.answer)) return undefined;
    if (record.observe === undefined) return { status: "acquired", answer: record.answer };
    return isPromiseLike<AcquiredObservation>(record.observe)
      ? { status: "acquired", answer: record.answer, observe: record.observe }
      : undefined;
  }
  return normalizeDisposition(record);
}

function normalizeObservation(value: unknown): AcquiredObservation | undefined {
  const record = asRecord(value);
  return (record?.status === "acquired" || record?.status === "uncertain") && isNonEmptyString(record.reason)
    ? { status: record.status, reason: record.reason }
    : undefined;
}

function normalizeDisposition(record: Record<string, unknown>): WorkflowDisposition | undefined {
  return (record.status === "busy" || record.status === "uncertain" || record.status === "refused") &&
    isNonEmptyString(record.reason)
    ? { status: record.status, reason: record.reason }
    : undefined;
}

function claimTokenFromMalformed(value: unknown): string | undefined {
  const record = asRecord(value);
  return record?.status === "acquired" && isNonEmptyString(record.claimToken) ? record.claimToken : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function hasRequiredValue(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  try {
    return typeof (value as { readonly then?: unknown }).then === "function";
  } catch {
    return false;
  }
}

async function hold<TPrepared, TInterpretation, TArtifact, TReceipt>(
  input: RunDurableArtifactWorkflowInput<TPrepared, TInterpretation, TArtifact, TReceipt>,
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

function haltStatic(status: HaltedWorkflowRun["status"], phase: WorkflowPhase, reason: string): HaltedWorkflowRun {
  return Object.freeze({ status, phase, reason, executedStages: Object.freeze([]), publicationAttempted: false });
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
