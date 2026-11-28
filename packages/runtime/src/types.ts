export type MaybePromise<T> = T | PromiseLike<T>;

/**
 * Server applications create this scope after their own authentication and
 * authorization. The runtime treats every identity as an opaque string.
 */
export interface OrdinaryPrivateScope {
  readonly kind: "ordinary-private";
  readonly appId: string;
  readonly accountId: string;
  readonly conversationId: string;
}

export interface TextCall<TUsage> {
  /** A structural text stream; no provider SDK type is required. */
  readonly textStream: AsyncIterable<string>;
  /** Must settle with the usage for this exact application call. */
  readonly usage: PromiseLike<TUsage>;
}

export interface TextWriterInput {
  readonly skillId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly signal: AbortSignal | undefined;
}

export interface TextRepairInput extends TextWriterInput {
  readonly previousText: string;
  readonly instruction: string;
}

export type TextWriter<TUsage> = (
  input: TextWriterInput,
) => MaybePromise<TextCall<TUsage>>;

export type TextRepairWriter<TUsage> = (
  input: TextRepairInput,
) => MaybePromise<TextCall<TUsage>>;

export type VerificationDecision =
  | { readonly kind: "retain" }
  | { readonly kind: "repair"; readonly instruction: string };

export interface SkillVerificationInput {
  readonly skillId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly text: string;
  readonly repairCount: 0 | 1;
  readonly signal: AbortSignal | undefined;
}

export type SkillVerifier = (
  input: SkillVerificationInput,
) => MaybePromise<VerificationDecision>;

export interface SkillDefinition<TId extends string = string> {
  readonly id: TId;
  readonly verify?: SkillVerifier;
}

export interface UsageEvent<TUsage> {
  readonly skillId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly phase: "writer" | "repair";
  readonly usage: TUsage;
}

export interface TextDeltaEvent {
  readonly type: "text-delta";
  readonly skillId: string;
  readonly phase: "writer" | "repair";
  readonly delta: string;
}

export type ProgressListener = (event: TextDeltaEvent) => void;

export interface CompletedText {
  readonly skillId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly text: string;
  readonly repairCount: 0 | 1;
}

export interface RunTextInput<TUsage> {
  readonly skillId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly signal?: AbortSignal;
  readonly writer: TextWriter<TUsage>;
  readonly repair?: TextRepairWriter<TUsage>;
}

export interface ExpertExecution {
  /** Generation, verification, repairs, and all required usage handling. */
  readonly completed: Promise<CompletedText>;

  /**
   * Subscribes synchronously to future deltas only. Listener failures detach
   * that listener. Unsubscribing never cancels the caller-owned generation.
   */
  subscribe(listener: ProgressListener): () => void;
}

export interface ExpertRuntimeOptions<TUsage> {
  readonly skills: readonly SkillDefinition[];
  readonly onUsage: (event: UsageEvent<TUsage>) => MaybePromise<void>;
}

export interface ExpertRuntime<TUsage> {
  run(input: RunTextInput<TUsage>): ExpertExecution;
}

export type ExpertRuntimeErrorCode =
  | "duplicate_skill_id"
  | "invalid_scope"
  | "invalid_skill_id"
  | "invalid_text_delta"
  | "invalid_verifier_result"
  | "missing_repair_writer"
  | "repair_limit_exceeded"
  | "unknown_skill_id";

export class ExpertRuntimeError extends Error {
  readonly code: ExpertRuntimeErrorCode;

  constructor(code: ExpertRuntimeErrorCode, message: string) {
    super(message);
    this.name = "ExpertRuntimeError";
    this.code = code;
  }
}
