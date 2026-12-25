import type {
  MaybePromise,
  OrdinaryPrivateScope,
} from "@anka-ventures/expert-runtime";

export type ConsentScope = Readonly<
  Pick<OrdinaryPrivateScope, "appId" | "accountId">
>;

export interface NoticeVersion {
  readonly version: string;
  /** SHA-256 hex of the exact UTF-8 notice shown to the user. */
  readonly digest: string;
}

/** Intents to stop future use or work. Erasure is a separate host action. */
export type WithdrawalEffect = "stop_memory" | "cancel_queued_work";

export interface ConsentPurpose {
  readonly kind: "required" | "optional";
  readonly notice: NoticeVersion;
  readonly onWithdrawal?: readonly WithdrawalEffect[];
}

export type PurposeRegistry<P extends string> = Readonly<
  Record<P, ConsentPurpose>
>;

export function definePurposes<const P extends string>(
  purposes: PurposeRegistry<P>,
): PurposeRegistry<P> {
  if (
    !Object.values<ConsentPurpose>(purposes).some(
      (purpose) => purpose.kind === "required",
    )
  ) {
    throw new TypeError("At least one purpose must be required.");
  }

  return Object.freeze(
    Object.fromEntries(
      Object.entries<ConsentPurpose>(purposes).map(([id, purpose]) => {
        if (!id.trim() || !validNotice(purpose.notice)) {
          throw new TypeError(
            "Expected a purpose id, notice version, and lowercase SHA-256 digest.",
          );
        }
        return [
          id,
          Object.freeze({
            ...purpose,
            notice: Object.freeze({ ...purpose.notice }),
            onWithdrawal: Object.freeze([...(purpose.onWithdrawal ?? [])]),
          }),
        ];
      }),
    ),
  ) as PurposeRegistry<P>;
}

const UTF8_ENCODER = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
const NOTICE_DIGEST_RE = /^[a-f0-9]{64}$/;
const REQUIRED_PURPOSES_CACHE = new WeakMap<object, readonly string[]>();

export async function digestNotice(content: string): Promise<string> {
  const bytes = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(content)),
  );
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += HEX[bytes[i]!];
  return hex;
}

export interface ConsentEvidence {
  readonly kind: "explicit_action";
  /** Opaque reference to host-verified evidence. Keep raw input out of receipts. */
  readonly reference: string;
}

export interface ConsentChange<P extends string> {
  readonly id: string;
  readonly purpose: P;
  readonly action: "grant" | "withdraw";
  readonly notice: NoticeVersion;
  readonly surface: string;
  readonly evidence: ConsentEvidence;
}

export interface ConsentReceipt<P extends string> extends ConsentChange<P> {
  readonly scope: ConsentScope;
  readonly recordedAt: string;
}

export type ConsentDecision =
  | { readonly state: "none" }
  | {
      readonly state: "current" | "outdated" | "withdrawn" | "paused";
      readonly receiptId: string;
    };

/** Evaluate one purpose from the last committed receipt for each relevant purpose. */
export function decideConsent<P extends string>(
  registry: PurposeRegistry<P>,
  purpose: NoInfer<P>,
  latest: ReadonlyMap<P, ConsentReceipt<P>>,
): ConsentDecision {
  const definition = purposeDefinition(registry, purpose);
  const receipt = latest.get(purpose);
  if (!receipt) return { state: "none" };
  const receiptId = receipt.id;
  if (receipt.action === "withdraw") return { state: "withdrawn", receiptId };
  if (!sameNotice(receipt.notice, definition.notice))
    return { state: "outdated", receiptId };
  if (definition.kind === "optional" && !requiredCurrent(registry, latest)) {
    return { state: "paused", receiptId };
  }
  return { state: "current", receiptId };
}

function validNotice(notice: NoticeVersion): boolean {
  return notice.version.trim().length > 0 && NOTICE_DIGEST_RE.test(notice.digest);
}

function sameNotice(left: NoticeVersion, right: NoticeVersion): boolean {
  return left.version === right.version && left.digest === right.digest;
}

function purposeDefinition<P extends string>(
  registry: PurposeRegistry<P>,
  purpose: P,
): ConsentPurpose {
  if (!Object.hasOwn(registry, purpose))
    throw new TypeError("Unknown consent purpose.");
  return registry[purpose];
}

function requiredPurposes<P extends string>(registry: PurposeRegistry<P>): readonly P[] {
  const cached = REQUIRED_PURPOSES_CACHE.get(registry);
  if (cached) return cached as readonly P[];
  const list = (Object.keys(registry) as P[]).filter(
    (purpose) => registry[purpose].kind === "required",
  );
  if (Object.isFrozen(registry)) REQUIRED_PURPOSES_CACHE.set(registry, Object.freeze(list));
  return list;
}

function requiredCurrent<P extends string>(
  registry: PurposeRegistry<P>,
  latest: ReadonlyMap<P, ConsentReceipt<P>>,
): boolean {
  return requiredPurposes(registry).every(
    (purpose) => decideConsent(registry, purpose, latest).state === "current",
  );
}

export interface ConsentReader<P extends string> {
  /** Scoped to the transaction's app and account. Use ledger order, never client timestamps. */
  latest(
    purposes: readonly P[],
  ): MaybePromise<ReadonlyMap<P, ConsentReceipt<P>>>;
}

export interface ConsentTransaction<P extends string> extends ConsentReader<P> {
  findReceipt(id: string): MaybePromise<ConsentReceipt<P> | undefined>;
  /** Append the receipt and enqueue its effects together, with a unique scoped receipt id. */
  append(
    receipt: ConsentReceipt<P>,
    effects: readonly WithdrawalEffect[],
  ): MaybePromise<void>;
}

export interface ConsentStorage<P extends string> {
  /** Serialize with all consent changes and consent-fenced effects for the scope. */
  transact<T>(
    scope: ConsentScope,
    work: (tx: ConsentTransaction<P>) => MaybePromise<T>,
  ): Promise<T>;
}

export type ConsentChangeResult<P extends string> =
  | {
      readonly kind: "recorded";
      readonly receipt: ConsentReceipt<P>;
      readonly effects: readonly WithdrawalEffect[];
    }
  | { readonly kind: "replayed"; readonly receipt: ConsentReceipt<P> }
  | {
      readonly kind: "rejected";
      readonly reason:
        "idempotency_conflict" | "notice_changed" | "required_consent";
    };

export async function recordConsent<P extends string>(
  storage: ConsentStorage<P>,
  registry: PurposeRegistry<NoInfer<P>>,
  scope: ConsentScope,
  change: ConsentChange<NoInfer<P>>,
  now: () => Date = () => new Date(),
): Promise<ConsentChangeResult<P>> {
  const definition = purposeDefinition(registry, change.purpose);
  if (
    !change.id.trim() ||
    !change.surface.trim() ||
    !change.evidence.reference.trim() ||
    !validNotice(change.notice) ||
    change.evidence.kind !== "explicit_action" ||
    (change.action !== "grant" && change.action !== "withdraw")
  ) {
    throw new TypeError(
      "Expected an id, decision, notice, surface, and an explicit evidence reference.",
    );
  }

  return storage.transact(scope, async (tx) => {
    const previous = await tx.findReceipt(change.id);
    if (previous) {
      const same =
        previous.purpose === change.purpose &&
        previous.action === change.action &&
        sameNotice(previous.notice, change.notice) &&
        previous.surface === change.surface &&
        previous.evidence.reference === change.evidence.reference;
      return same
        ? { kind: "replayed", receipt: previous }
        : { kind: "rejected", reason: "idempotency_conflict" };
    }

    if (change.action === "grant") {
      if (!sameNotice(change.notice, definition.notice)) {
        return { kind: "rejected", reason: "notice_changed" };
      }
      if (
        definition.kind === "optional" &&
        !requiredCurrent(registry, await tx.latest(requiredPurposes(registry)))
      ) {
        return { kind: "rejected", reason: "required_consent" };
      }
    }

    const receipt: ConsentReceipt<P> = {
      id: change.id,
      purpose: change.purpose,
      action: change.action,
      surface: change.surface,
      scope: { appId: scope.appId, accountId: scope.accountId },
      evidence: {
        kind: change.evidence.kind,
        reference: change.evidence.reference,
      },
      notice: { version: change.notice.version, digest: change.notice.digest },
      recordedAt: now().toISOString(),
    };
    const effects =
      change.action === "withdraw" ? (definition.onWithdrawal ?? []) : [];
    await tx.append(receipt, effects);
    return { kind: "recorded", receipt, effects };
  });
}

export type ConsentCheckpoint<P extends string> = Readonly<{
  purpose: P;
  receiptId: string;
  /** Latest recorded grant time across this purpose and its required purposes. */
  effectiveAt: string;
  required: readonly Readonly<{ purpose: P; receiptId: string }>[];
}>;

function purposeDependencies<P extends string>(
  registry: PurposeRegistry<P>,
  purpose: P,
): readonly P[] {
  return purposeDefinition(registry, purpose).kind === "optional"
    ? requiredPurposes(registry)
    : [];
}

export async function checkPurposeConsent<P extends string>(
  reader: ConsentReader<P>,
  registry: PurposeRegistry<NoInfer<P>>,
  purpose: NoInfer<P>,
): Promise<ConsentDecision> {
  return decideConsent(
    registry,
    purpose,
    await reader.latest([purpose, ...purposeDependencies(registry, purpose)]),
  );
}

export async function captureConsent<P extends string>(
  reader: ConsentReader<P>,
  registry: PurposeRegistry<NoInfer<P>>,
  purpose: NoInfer<P>,
): Promise<ConsentCheckpoint<P> | undefined> {
  const dependencies = purposeDependencies(registry, purpose);
  const latest = await reader.latest([purpose, ...dependencies]);
  const decision = decideConsent(registry, purpose, latest);
  if (decision.state !== "current") return undefined;
  const effectiveAt = Math.max(
    ...[purpose, ...dependencies].map((id) =>
      Date.parse(latest.get(id)!.recordedAt),
    ),
  );
  if (!Number.isFinite(effectiveAt)) return undefined;
  return {
    purpose,
    receiptId: decision.receiptId,
    effectiveAt: new Date(effectiveAt).toISOString(),
    required: dependencies.map((required) => ({
      purpose: required,
      receiptId: latest.get(required)!.id,
    })),
  };
}

/** Check again inside the host admission/effect transaction. A later grant cannot revive old work. */
export async function recheckConsent<P extends string>(
  reader: ConsentReader<P>,
  registry: PurposeRegistry<NoInfer<P>>,
  checkpoint: ConsentCheckpoint<NoInfer<P>>,
): Promise<boolean> {
  const current = await captureConsent(reader, registry, checkpoint.purpose);
  if (
    !current ||
    current.receiptId !== checkpoint.receiptId ||
    current.effectiveAt !== checkpoint.effectiveAt ||
    current.required.length !== checkpoint.required.length
  )
    return false;
  const prior = new Map(
    checkpoint.required.map(({ purpose, receiptId }) => [purpose, receiptId]),
  );
  return current.required.every(
    ({ purpose, receiptId }) => prior.get(purpose) === receiptId,
  );
}

export class ConsentRequiredError extends Error {
  readonly code = "consent_required";

  constructor(
    readonly purpose: string,
    readonly decision: ConsentDecision,
  ) {
    super("Current required consent is needed.");
    this.name = "ConsentRequiredError";
  }
}

/** Compose at the host admission seam before claiming or starting a runtime turn. */
export async function requireConsent<P extends string, T>(
  reader: ConsentReader<P>,
  registry: PurposeRegistry<NoInfer<P>>,
  proceed: () => MaybePromise<T>,
): Promise<T> {
  const purposes = requiredPurposes(registry);
  if (purposes.length === 0)
    throw new TypeError("At least one purpose must be required.");
  const latest = await reader.latest(purposes);
  for (const purpose of purposes) {
    const decision = decideConsent(registry, purpose, latest);
    if (decision.state !== "current")
      throw new ConsentRequiredError(purpose, decision);
  }
  return proceed();
}
