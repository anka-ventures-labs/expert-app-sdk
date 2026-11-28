export type MaybePromise<T> = T | PromiseLike<T>;

/** A result already owned by the host and safe to replay without executing again. */
export type SavedCommerceOperation<TOutput, TReceipt> =
  | {
      readonly kind: "settled";
      readonly output: TOutput;
      readonly receipt: TReceipt;
    }
  | {
      readonly kind: "receipt-pending";
      readonly output: TOutput;
    };

/**
 * The host atomically classifies an idempotency claim. Acquiring may reserve or
 * debit according to host policy; the SDK neither knows nor chooses that policy.
 */
export type CommerceClaimOutcome<
  TClaim,
  TOutput,
  TReceipt,
  TRefusal = unknown,
> =
  | { readonly kind: "acquired"; readonly claim: TClaim }
  | {
      readonly kind: "replay";
      readonly saved: SavedCommerceOperation<TOutput, TReceipt>;
    }
  | { readonly kind: "busy" }
  | { readonly kind: "refused"; readonly reason: TRefusal }
  | CommerceUncertainty;

export interface CommerceExecutionFailure {
  readonly kind: "failed";
  readonly reason?: unknown;
}

export interface CommercePersistenceFailure {
  readonly kind: "not-persisted";
  readonly reason?: unknown;
}

export interface CommerceUncertainty {
  readonly kind: "unknown";
  readonly reason?: unknown;
}

export interface CommerceCompensated {
  readonly kind: "compensated";
}

export type CommerceExecutionOutcome<TOutput> =
  | { readonly kind: "succeeded"; readonly output: TOutput }
  | CommerceExecutionFailure
  | CommerceUncertainty;

export type CommercePersistenceOutcome =
  | { readonly kind: "persisted" }
  | CommercePersistenceFailure
  | CommerceUncertainty;

export type CommerceSettlementOutcome<TReceipt> =
  | { readonly kind: "settled"; readonly receipt: TReceipt }
  | CommerceUncertainty;

export type CommerceCompensationOutcome =
  | CommerceCompensated
  | CommerceUncertainty;

export type CommerceCompensationCause =
  | {
      readonly phase: "execute";
      readonly failure: CommerceExecutionFailure;
    }
  | {
      readonly phase: "persist";
      readonly failure: CommercePersistenceFailure;
    };

export interface CommerceClaimInput<TRequest> {
  readonly request: TRequest;
}

export interface CommerceClaimedInput<TRequest, TClaim> {
  readonly request: TRequest;
  readonly claim: TClaim;
}

export interface CommercePersistenceInput<TRequest, TClaim, TOutput>
  extends CommerceClaimedInput<TRequest, TClaim> {
  readonly output: TOutput;
}

export interface CommerceCompensationInput<TRequest, TClaim>
  extends CommerceClaimedInput<TRequest, TClaim> {
  readonly cause: CommerceCompensationCause;
}

/** All authority and effects remain in these host-supplied ports. */
export interface CommerceHost<
  TRequest,
  TClaim,
  TOutput,
  TReceipt,
  TRefusal = unknown,
> {
  claim(
    input: CommerceClaimInput<TRequest>,
  ): MaybePromise<
    CommerceClaimOutcome<TClaim, TOutput, TReceipt, TRefusal>
  >;
  execute(
    input: CommerceClaimedInput<TRequest, TClaim>,
  ): MaybePromise<CommerceExecutionOutcome<TOutput>>;
  persist(
    input: CommercePersistenceInput<TRequest, TClaim, TOutput>,
  ): MaybePromise<CommercePersistenceOutcome>;
  settle(
    input: CommercePersistenceInput<TRequest, TClaim, TOutput>,
  ): MaybePromise<CommerceSettlementOutcome<TReceipt>>;
  compensate(
    input: CommerceCompensationInput<TRequest, TClaim>,
  ): MaybePromise<CommerceCompensationOutcome>;
}

export interface RunCommerceOperationInput<
  TRequest,
  TClaim,
  TOutput,
  TReceipt,
  TRefusal = unknown,
> {
  readonly request: TRequest;
  readonly host: CommerceHost<
    TRequest,
    TClaim,
    TOutput,
    TReceipt,
    TRefusal
  >;
}

export type CommerceOperationResult<
  TOutput,
  TReceipt,
  TRefusal = unknown,
> =
  | {
      readonly kind: "completed";
      readonly source: "executed" | "replayed";
      readonly output: TOutput;
      readonly receipt: TReceipt;
    }
  | {
      readonly kind: "saved-receipt-pending";
      readonly source: "executed";
      readonly output: TOutput;
      readonly uncertainty: CommerceUncertainty;
    }
  | {
      readonly kind: "saved-receipt-pending";
      readonly source: "replayed";
      readonly output: TOutput;
    }
  | { readonly kind: "busy" }
  | { readonly kind: "refused"; readonly reason: TRefusal }
  | {
      readonly kind: "pending";
      readonly phase: "claim";
      readonly uncertainty: CommerceUncertainty;
    }
  | {
      readonly kind: "failed";
      readonly phase: "execute";
      readonly failure: CommerceExecutionFailure;
      readonly compensation: CommerceCompensated;
    }
  | {
      readonly kind: "failed";
      readonly phase: "persist";
      readonly output: TOutput;
      readonly failure: CommercePersistenceFailure;
      readonly compensation: CommerceCompensated;
    }
  | {
      readonly kind: "pending";
      readonly phase: "execute";
      readonly uncertainty: CommerceUncertainty;
    }
  | {
      readonly kind: "pending";
      readonly phase: "persist";
      readonly output: TOutput;
      readonly uncertainty: CommerceUncertainty;
    }
  | {
      readonly kind: "pending";
      readonly phase: "compensate";
      readonly failedPhase: "execute";
      readonly failure: CommerceExecutionFailure;
      readonly uncertainty: CommerceUncertainty;
    }
  | {
      readonly kind: "pending";
      readonly phase: "compensate";
      readonly failedPhase: "persist";
      readonly output: TOutput;
      readonly failure: CommercePersistenceFailure;
      readonly uncertainty: CommerceUncertainty;
    };
