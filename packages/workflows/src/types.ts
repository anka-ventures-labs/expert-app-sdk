export type MaybePromise<T> = T | PromiseLike<T>;

export type ArtifactStageId = "prepare" | "interpret" | "render";
export type WorkflowPhase = "run" | ArtifactStageId | "publish";
export type WorkflowStatus =
  | "acquired"
  | "cached"
  | "busy"
  | "uncertain"
  | "refused";

export interface ArtifactWorkflowDescriptor {
  readonly id: "expert.durable-artifact";
  readonly version: 1;
  readonly stages: readonly [
    {
      readonly id: "prepare";
      readonly dependsOn: readonly [];
    },
    {
      readonly id: "interpret";
      readonly dependsOn: readonly ["prepare"];
    },
    {
      readonly id: "render";
      readonly dependsOn: readonly ["interpret"];
    },
  ];
  readonly publication: {
    readonly id: "publish";
    readonly dependsOn: "render";
  };
}

export interface WorkflowDisposition {
  readonly status: "busy" | "uncertain" | "refused";
  readonly reason: string;
}

export interface AcquiredObservation {
  /** `acquired` means the effect started but no conclusive answer was observed. */
  readonly status: "acquired" | "uncertain";
  readonly reason: string;
}

export interface AcquiredWork<T> {
  readonly status: "acquired";
  /** The raw result. It is never committed if `observe` settles first. */
  readonly answer: PromiseLike<T>;
  /** A host-owned deadline or receipt observer. The package creates no timer. */
  readonly observe?: PromiseLike<AcquiredObservation>;
}

export interface CachedWork<T> {
  readonly status: "cached";
  readonly output: T;
}

export type WorkAttempt<T> =
  | AcquiredWork<T>
  | CachedWork<T>
  | WorkflowDisposition;

export interface RunLeaseClaim {
  readonly status: "acquired";
  readonly leaseToken: string;
}

export type RunClaimResult = RunLeaseClaim | WorkflowDisposition;

export interface ClaimRunInput {
  readonly workflowId: ArtifactWorkflowDescriptor["id"];
  readonly workflowVersion: ArtifactWorkflowDescriptor["version"];
  readonly runId: string;
}

export interface ReleaseRunInput extends ClaimRunInput {
  readonly leaseToken: string;
}

export interface WorkflowLeasePort {
  claimRun(input: ClaimRunInput): MaybePromise<RunClaimResult>;
  releaseRun(input: ReleaseRunInput): MaybePromise<void>;
}

export interface AcquiredCheckpoint {
  readonly status: "acquired";
  readonly claimToken: string;
}

export interface CachedCheckpoint {
  readonly status: "cached";
  readonly output: unknown;
}

export type OpenCheckpointResult =
  | AcquiredCheckpoint
  | CachedCheckpoint
  | WorkflowDisposition;

export interface OpenCheckpointInput extends ReleaseRunInput {
  readonly stageId: ArtifactStageId;
}

export interface CommitCheckpointInput extends OpenCheckpointInput {
  readonly claimToken: string;
  readonly output: unknown;
}

export interface AcquiredCommit {
  /** The write was acquired but its durable outcome is not yet conclusive. */
  readonly status: "acquired";
  readonly reason: string;
}

export interface CachedCommit {
  /** The returned value is the store's canonical durable value. */
  readonly status: "cached";
  readonly output: unknown;
}

export type CommitCheckpointResult =
  | AcquiredCommit
  | CachedCommit
  | WorkflowDisposition;

export interface OpenPublicationInput extends ReleaseRunInput {
  readonly publicationKey: string;
}

export interface AcquiredPublication {
  readonly status: "acquired";
  readonly claimToken: string;
}

export interface CachedPublication {
  readonly status: "cached";
  readonly receipt: unknown;
}

export type OpenPublicationResult =
  | AcquiredPublication
  | CachedPublication
  | WorkflowDisposition;

export interface CommitPublicationInput extends OpenPublicationInput {
  readonly claimToken: string;
  readonly receipt: unknown;
}

export interface CachedPublicationCommit {
  readonly status: "cached";
  readonly receipt: unknown;
}

export type CommitPublicationResult =
  | AcquiredCommit
  | CachedPublicationCommit
  | WorkflowDisposition;

export interface RecordWorkflowHoldInput extends ReleaseRunInput {
  readonly phase: ArtifactStageId | "publish";
  readonly status: "acquired" | "uncertain";
  readonly reason: string;
  /** Absent when uncertainty was discovered before a claim token was readable. */
  readonly claimToken: string | undefined;
}

export interface WorkflowStorePort {
  openCheckpoint(input: OpenCheckpointInput): MaybePromise<OpenCheckpointResult>;
  commitCheckpoint(
    input: CommitCheckpointInput,
  ): MaybePromise<CommitCheckpointResult>;
  openPublication(
    input: OpenPublicationInput,
  ): MaybePromise<OpenPublicationResult>;
  commitPublication(
    input: CommitPublicationInput,
  ): MaybePromise<CommitPublicationResult>;
  recordHold(input: RecordWorkflowHoldInput): MaybePromise<void>;
}

export interface BaseStageInput {
  readonly runId: string;
}

export interface InterpretStageInput<TPrepared> extends BaseStageInput {
  readonly prepared: TPrepared;
}

export interface RenderStageInput<TPrepared, TInterpretation>
  extends InterpretStageInput<TPrepared> {
  readonly interpretation: TInterpretation;
}

export interface PublishInput<TArtifact> extends BaseStageInput {
  readonly artifact: TArtifact;
  /** Stable across retries of this run; the host publisher must use it. */
  readonly publicationKey: string;
}

export interface DurableArtifactExecutors<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
> {
  readonly prepare: (
    input: BaseStageInput,
  ) => MaybePromise<WorkAttempt<TPrepared>>;
  readonly interpret: (
    input: InterpretStageInput<TPrepared>,
  ) => MaybePromise<WorkAttempt<TInterpretation>>;
  readonly render: (
    input: RenderStageInput<TPrepared, TInterpretation>,
  ) => MaybePromise<WorkAttempt<TArtifact>>;
  readonly publish: (
    input: PublishInput<TArtifact>,
  ) => MaybePromise<WorkAttempt<TReceipt>>;
}

export interface RunDurableArtifactWorkflowInput<
  TPrepared,
  TInterpretation,
  TArtifact,
  TReceipt,
> {
  readonly runId: string;
  readonly leases: WorkflowLeasePort;
  readonly store: WorkflowStorePort;
  readonly executors: DurableArtifactExecutors<
    TPrepared,
    TInterpretation,
    TArtifact,
    TReceipt
  >;
}

export interface CompletedWorkflowRun<TArtifact, TReceipt> {
  /** Completion is returned only after artifact and publication are durable. */
  readonly status: "cached";
  readonly artifact: TArtifact;
  readonly receipt: TReceipt;
  readonly executedStages: readonly ArtifactStageId[];
  readonly publicationAttempted: boolean;
}

export interface HaltedWorkflowRun {
  readonly status: "acquired" | "busy" | "uncertain" | "refused";
  readonly phase: WorkflowPhase;
  readonly reason: string;
  readonly executedStages: readonly ArtifactStageId[];
  readonly publicationAttempted: boolean;
}

export type DurableArtifactWorkflowResult<TArtifact, TReceipt> =
  | CompletedWorkflowRun<TArtifact, TReceipt>
  | HaltedWorkflowRun;

export type DurableWorkflowErrorCode =
  | "invalid_run_id"
  | "hold_not_recorded";

export class DurableWorkflowError extends Error {
  readonly code: DurableWorkflowErrorCode;

  constructor(code: DurableWorkflowErrorCode, message: string) {
    super(message);
    this.name = "DurableWorkflowError";
    this.code = code;
  }
}
