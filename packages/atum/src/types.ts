import type {
  CompletedText,
  ExpertExecution,
  MaybePromise,
} from "@anka-ventures/expert-runtime";
import type { TurnMemoryRequest } from "@atum-platform/specialist-protocol";

export interface AtumSavedMessage {
  readonly messageId: string;
  readonly text: string;
}

export interface AtumPrivateTurnError {
  /** Stable, client-safe application error code. */
  readonly code: string;
  readonly retryable: boolean;
}

export type AtumPrivateTurnFailurePhase =
  | "generation"
  | "persist"
  | "deadline"
  | "retain";

/** Internal failure detail supplied only to the owning application. */
export interface AtumPrivateTurnFailure {
  readonly phase: AtumPrivateTurnFailurePhase;
  readonly cause: unknown;
}

export interface AtumReadyPrivateTurn {
  readonly kind: "ready";
  /** Called only after the host accepts ownership of the settlement promise. */
  readonly startExecution: () => ExpertExecution;
  readonly persist: (
    completed: CompletedText,
  ) => MaybePromise<AtumSavedMessage | false>;
  readonly completeReceipt: (
    saved: AtumSavedMessage,
  ) => MaybePromise<boolean>;
  readonly fail: (
    failure: AtumPrivateTurnFailure,
  ) => MaybePromise<AtumPrivateTurnError>;
}

export interface AtumReplayPrivateTurn {
  readonly kind: "replay";
  readonly messageId: string;
  readonly text: string;
  readonly completeReceipt: () => MaybePromise<boolean>;
}

export interface AtumRefusalPrivateTurn {
  readonly kind: "refusal";
  readonly messageId: string;
  readonly text: string;
  readonly completeReceipt: () => MaybePromise<boolean>;
}

export interface AtumErroredPrivateTurn {
  readonly kind: "error";
  readonly error: AtumPrivateTurnError;
}

export type AtumPrivateTurnOpenResult =
  | AtumReadyPrivateTurn
  | AtumReplayPrivateTurn
  | AtumRefusalPrivateTurn
  | AtumErroredPrivateTurn;

export type AtumAdapterErrorPhase =
  | "enabled"
  | "authenticate"
  | "open"
  | "generation"
  | "persist"
  | "receipt"
  | "deadline"
  | "retain"
  | "transport"
  | "fail";

export interface AtumAdapterErrorNotice {
  readonly phase: AtumAdapterErrorPhase;
  /** Stable sanitized code only; no request, identity, credential, or cause. */
  readonly code: string;
}

export interface CreateAtumPrivateTurnRouteOptions {
  /** Checked before authentication or request-body access. */
  readonly isEnabled: () => MaybePromise<boolean>;
  /** Authenticates the transport only; applications resolve identity in open. */
  readonly authenticate: (request: Request) => MaybePromise<boolean>;
  readonly open: (
    turn: TurnMemoryRequest,
    signal: AbortSignal,
  ) => MaybePromise<AtumPrivateTurnOpenResult>;
  /** Host lifetime hook such as waitUntil. Required for every accepted turn. */
  readonly retain: (settlement: Promise<unknown>) => void;
  readonly deadlineMs?: number;
  readonly maxBodyBytes?: number;
  readonly onError?: (notice: AtumAdapterErrorNotice) => void;
}

export type AtumPrivateTurnPostHandler = (
  request: Request,
) => Promise<Response>;
