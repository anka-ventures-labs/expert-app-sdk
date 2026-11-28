import type {
  CommerceClaimOutcome,
  CommerceCompensationCause,
  CommerceCompensationOutcome,
  CommerceExecutionFailure,
  CommerceExecutionOutcome,
  CommerceOperationResult,
  CommercePersistenceFailure,
  CommercePersistenceOutcome,
  CommerceSettlementOutcome,
  CommerceUncertainty,
  RunCommerceOperationInput,
  SavedCommerceOperation,
} from "./types.js";

type HostPort = "claim" | "execute" | "persist" | "settle" | "compensate";

/**
 * Coordinates one host-owned commerce operation. It never retries an effect:
 * unknown outcomes are returned for authoritative host reconciliation.
 */
export async function runCommerceOperation<
  TRequest,
  TClaim,
  TOutput,
  TReceipt,
  TRefusal = unknown,
>(
  input: RunCommerceOperationInput<
    TRequest,
    TClaim,
    TOutput,
    TReceipt,
    TRefusal
  >,
): Promise<CommerceOperationResult<TOutput, TReceipt, TRefusal>> {
  const claimOutcome = await classifyHostOutcome(
    () => input.host.claim({ request: input.request }),
    isClaimOutcome<TClaim, TOutput, TReceipt, TRefusal>,
    "claim",
  );

  switch (claimOutcome.kind) {
    case "unknown":
      return { kind: "pending", phase: "claim", uncertainty: claimOutcome };
    case "busy":
      return { kind: "busy" };
    case "refused":
      return { kind: "refused", reason: claimOutcome.reason };
    case "replay":
      return claimOutcome.saved.kind === "settled"
        ? {
            kind: "completed",
            source: "replayed",
            output: claimOutcome.saved.output,
            receipt: claimOutcome.saved.receipt,
          }
        : {
            kind: "saved-receipt-pending",
            source: "replayed",
            output: claimOutcome.saved.output,
          };
    case "acquired":
      break;
  }

  const claimedInput = {
    request: input.request,
    claim: claimOutcome.claim,
  };
  const execution = await classifyHostOutcome(
    () => input.host.execute(claimedInput),
    isExecutionOutcome<TOutput>,
    "execute",
  );

  if (execution.kind === "unknown") {
    return { kind: "pending", phase: "execute", uncertainty: execution };
  }
  if (execution.kind === "failed") {
    return compensateExecutionFailure(input, claimOutcome.claim, execution);
  }

  const persistedInput = {
    ...claimedInput,
    output: execution.output,
  };
  const persistence = await classifyHostOutcome(
    () => input.host.persist(persistedInput),
    isPersistenceOutcome,
    "persist",
  );

  if (persistence.kind === "unknown") {
    return {
      kind: "pending",
      phase: "persist",
      output: execution.output,
      uncertainty: persistence,
    };
  }
  if (persistence.kind === "not-persisted") {
    return compensatePersistenceFailure(
      input,
      claimOutcome.claim,
      execution.output,
      persistence,
    );
  }

  const settlement = await classifyHostOutcome(
    () => input.host.settle(persistedInput),
    isSettlementOutcome<TReceipt>,
    "settle",
  );
  if (settlement.kind === "unknown") {
    return {
      kind: "saved-receipt-pending",
      source: "executed",
      output: execution.output,
      uncertainty: settlement,
    };
  }

  return {
    kind: "completed",
    source: "executed",
    output: execution.output,
    receipt: settlement.receipt,
  };
}

async function compensateExecutionFailure<
  TRequest,
  TClaim,
  TOutput,
  TReceipt,
  TRefusal,
>(
  input: RunCommerceOperationInput<
    TRequest,
    TClaim,
    TOutput,
    TReceipt,
    TRefusal
  >,
  claim: TClaim,
  failure: CommerceExecutionFailure,
): Promise<CommerceOperationResult<TOutput, TReceipt, TRefusal>> {
  const cause: CommerceCompensationCause = {
    phase: "execute",
    failure,
  };
  const compensation = await classifyHostOutcome(
    () => input.host.compensate({ request: input.request, claim, cause }),
    isCompensationOutcome,
    "compensate",
  );

  return compensation.kind === "compensated"
    ? {
        kind: "failed",
        phase: "execute",
        failure,
        compensation,
      }
    : {
        kind: "pending",
        phase: "compensate",
        failedPhase: "execute",
        failure,
        uncertainty: compensation,
      };
}

async function compensatePersistenceFailure<
  TRequest,
  TClaim,
  TOutput,
  TReceipt,
  TRefusal,
>(
  input: RunCommerceOperationInput<
    TRequest,
    TClaim,
    TOutput,
    TReceipt,
    TRefusal
  >,
  claim: TClaim,
  output: TOutput,
  failure: CommercePersistenceFailure,
): Promise<CommerceOperationResult<TOutput, TReceipt, TRefusal>> {
  const cause: CommerceCompensationCause = {
    phase: "persist",
    failure,
  };
  const compensation = await classifyHostOutcome(
    () => input.host.compensate({ request: input.request, claim, cause }),
    isCompensationOutcome,
    "compensate",
  );

  return compensation.kind === "compensated"
    ? {
        kind: "failed",
        phase: "persist",
        output,
        failure,
        compensation,
      }
    : {
        kind: "pending",
        phase: "compensate",
        failedPhase: "persist",
        output,
        failure,
        uncertainty: compensation,
      };
}

async function classifyHostOutcome<T>(
  operation: () => T | PromiseLike<T>,
  validate: (value: unknown) => value is T,
  port: HostPort,
): Promise<T | CommerceUncertainty> {
  try {
    const outcome: unknown = await operation();
    return validate(outcome)
      ? outcome
      : {
          kind: "unknown",
          reason: new TypeError(`Host ${port} returned a malformed outcome`),
        };
  } catch (reason) {
    return { kind: "unknown", reason } satisfies CommerceUncertainty;
  }
}

function isClaimOutcome<TClaim, TOutput, TReceipt, TRefusal>(
  value: unknown,
): value is CommerceClaimOutcome<TClaim, TOutput, TReceipt, TRefusal> {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "acquired":
      return (
        hasExactKeys(value, ["kind", "claim"]) && isPresent(value.claim)
      );
    case "replay":
      return (
        hasExactKeys(value, ["kind", "saved"]) &&
        isSavedOperation<TOutput, TReceipt>(value.saved)
      );
    case "busy":
      return hasExactKeys(value, ["kind"]);
    case "refused":
      return (
        hasExactKeys(value, ["kind", "reason"]) && isPresent(value.reason)
      );
    case "unknown":
      return hasExactKeys(value, ["kind"], ["reason"]);
    default:
      return false;
  }
}

function isSavedOperation<TOutput, TReceipt>(
  value: unknown,
): value is SavedCommerceOperation<TOutput, TReceipt> {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "settled":
      return (
        hasExactKeys(value, ["kind", "output", "receipt"]) &&
        isPresent(value.output) &&
        isPresent(value.receipt)
      );
    case "receipt-pending":
      return (
        hasExactKeys(value, ["kind", "output"]) && isPresent(value.output)
      );
    default:
      return false;
  }
}

function isExecutionOutcome<TOutput>(
  value: unknown,
): value is CommerceExecutionOutcome<TOutput> {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "succeeded":
      return (
        hasExactKeys(value, ["kind", "output"]) && isPresent(value.output)
      );
    case "failed":
    case "unknown":
      return hasExactKeys(value, ["kind"], ["reason"]);
    default:
      return false;
  }
}

function isPersistenceOutcome(
  value: unknown,
): value is CommercePersistenceOutcome {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "persisted":
      return hasExactKeys(value, ["kind"]);
    case "not-persisted":
    case "unknown":
      return hasExactKeys(value, ["kind"], ["reason"]);
    default:
      return false;
  }
}

function isSettlementOutcome<TReceipt>(
  value: unknown,
): value is CommerceSettlementOutcome<TReceipt> {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "settled":
      return (
        hasExactKeys(value, ["kind", "receipt"]) && isPresent(value.receipt)
      );
    case "unknown":
      return hasExactKeys(value, ["kind"], ["reason"]);
    default:
      return false;
  }
}

function isCompensationOutcome(
  value: unknown,
): value is CommerceCompensationOutcome {
  if (!isRecord(value)) return false;

  switch (value.kind) {
    case "compensated":
      return hasExactKeys(value, ["kind"]);
    case "unknown":
      return hasExactKeys(value, ["kind"], ["reason"]);
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function hasExactKeys(
  value: Record<PropertyKey, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);

  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => typeof key === "string" && allowed.has(key))
  );
}
