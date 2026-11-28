import {
  ExpertRuntimeError,
  type CompletedText,
  type ExpertExecution,
  type ExpertRuntime,
  type ExpertRuntimeOptions,
  type OrdinaryPrivateScope,
  type ProgressListener,
  type RunTextInput,
  type SkillDefinition,
  type SkillVerifier,
  type TextCall,
  type TextDeltaEvent,
  type TextRepairInput,
  type TextWriterInput,
  type UsageEvent,
  type VerificationDecision,
} from "./types.js";

type CallPhase = "writer" | "repair";
type CallInput = TextWriterInput | TextRepairInput;
type CallFactory<TUsage, TInput extends CallInput> = (
  input: TInput,
) => TextCall<TUsage> | PromiseLike<TextCall<TUsage>>;

interface StaticSkill {
  readonly id: string;
  readonly verify: SkillVerifier | undefined;
}

export function defineSkill<const TId extends string>(
  definition: SkillDefinition<TId>,
): Readonly<SkillDefinition<TId>> {
  if (typeof definition.id !== "string" || definition.id.length === 0) {
    throw new ExpertRuntimeError(
      "invalid_skill_id",
      "A skill id must be a non-empty static string.",
    );
  }

  return Object.freeze({ ...definition });
}

export function createExpertRuntime<TUsage>(
  options: ExpertRuntimeOptions<TUsage>,
): ExpertRuntime<TUsage> {
  const skills = new Map<string, StaticSkill>();

  for (const suppliedSkill of options.skills) {
    const skill = defineSkill(suppliedSkill);
    if (skills.has(skill.id)) {
      throw new ExpertRuntimeError(
        "duplicate_skill_id",
        `Duplicate skill id: ${skill.id}`,
      );
    }

    skills.set(
      skill.id,
      Object.freeze({ id: skill.id, verify: skill.verify }),
    );
  }

  return new StaticExpertRuntime(skills, options.onUsage);
}

class StaticExpertRuntime<TUsage> implements ExpertRuntime<TUsage> {
  readonly #skills: ReadonlyMap<string, StaticSkill>;
  readonly #onUsage: ExpertRuntimeOptions<TUsage>["onUsage"];

  constructor(
    skills: ReadonlyMap<string, StaticSkill>,
    onUsage: ExpertRuntimeOptions<TUsage>["onUsage"],
  ) {
    this.#skills = skills;
    this.#onUsage = onUsage;
  }

  run(input: RunTextInput<TUsage>): ExpertExecution {
    const skill = this.#skills.get(input.skillId);
    if (skill === undefined) {
      throw new ExpertRuntimeError(
        "unknown_skill_id",
        `Unknown skill id: ${input.skillId}`,
      );
    }
    if (!isOrdinaryPrivateScope(input.scope)) {
      throw new ExpertRuntimeError(
        "invalid_scope",
        "Only an ordinary-private scope with opaque app, account, and conversation ids is supported.",
      );
    }

    const scope = Object.freeze({ ...input.scope });
    const listeners = new Set<ProgressListener>();
    const emit = (event: TextDeltaEvent): void => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          listeners.delete(listener);
        }
      }
    };

    const completed = this.#execute(skill, scope, input, emit);

    return Object.freeze({
      completed,
      subscribe(listener: ProgressListener): () => void {
        listeners.add(listener);
        let subscribed = true;

        return () => {
          if (!subscribed) return;
          subscribed = false;
          listeners.delete(listener);
        };
      },
    });
  }

  async #execute(
    skill: StaticSkill,
    scope: OrdinaryPrivateScope,
    input: RunTextInput<TUsage>,
    emit: (event: TextDeltaEvent) => void,
  ): Promise<CompletedText> {
    let text = await this.#executeCall(
      skill.id,
      scope,
      "writer",
      input.writer,
      {
        skillId: skill.id,
        scope,
        signal: input.signal,
      },
      emit,
    );
    let repairCount: 0 | 1 = 0;

    if (skill.verify !== undefined) {
      const initialDecision = await runVerifier(
        skill.verify,
        skill.id,
        scope,
        text,
        repairCount,
        input.signal,
      );

      if (initialDecision.kind === "repair") {
        if (input.repair === undefined) {
          throw new ExpertRuntimeError(
            "missing_repair_writer",
            `Skill ${skill.id} requested a repair, but no repair writer was supplied.`,
          );
        }

        text = await this.#executeCall(
          skill.id,
          scope,
          "repair",
          input.repair,
          {
            skillId: skill.id,
            scope,
            signal: input.signal,
            previousText: text,
            instruction: initialDecision.instruction,
          },
          emit,
        );
        repairCount = 1;

        const repairedDecision = await runVerifier(
          skill.verify,
          skill.id,
          scope,
          text,
          repairCount,
          input.signal,
        );
        if (repairedDecision.kind === "repair") {
          throw new ExpertRuntimeError(
            "repair_limit_exceeded",
            `Skill ${skill.id} requested more than one repair.`,
          );
        }
      }
    }

    return Object.freeze({
      skillId: skill.id,
      scope,
      text,
      repairCount,
    });
  }

  async #executeCall<TInput extends CallInput>(
    skillId: string,
    scope: OrdinaryPrivateScope,
    phase: CallPhase,
    factory: CallFactory<TUsage, TInput>,
    callInput: TInput,
    emit: (event: TextDeltaEvent) => void,
  ): Promise<string> {
    const call = await factory(callInput);
    const drain = async (): Promise<string> => {
      let text = "";
      for await (const delta of call.textStream) {
        if (typeof delta !== "string") {
          throw new ExpertRuntimeError(
            "invalid_text_delta",
            "A text stream yielded a non-string delta.",
          );
        }

        text += delta;
        emit(
          Object.freeze({
            type: "text-delta",
            skillId,
            phase,
            delta,
          }),
        );
      }
      return text;
    };

    const [streamOutcome, usageOutcome] = await Promise.allSettled([
      drain(),
      Promise.resolve(call.usage),
    ] as const);

    let usageCallbackFailed = false;
    let usageCallbackError: unknown;
    if (usageOutcome.status === "fulfilled") {
      const event: UsageEvent<TUsage> = Object.freeze({
        skillId,
        scope,
        phase,
        usage: usageOutcome.value,
      });
      try {
        await this.#onUsage(event);
      } catch (error) {
        usageCallbackFailed = true;
        usageCallbackError = error;
      }
    }

    if (streamOutcome.status === "rejected") throw streamOutcome.reason;
    if (usageOutcome.status === "rejected") throw usageOutcome.reason;
    if (usageCallbackFailed) throw usageCallbackError;

    return streamOutcome.value;
  }
}

async function runVerifier(
  verifier: SkillVerifier,
  skillId: string,
  scope: OrdinaryPrivateScope,
  text: string,
  repairCount: 0 | 1,
  signal: AbortSignal | undefined,
): Promise<VerificationDecision> {
  const decision = await verifier({
    skillId,
    scope,
    text,
    repairCount,
    signal,
  });

  if (decision?.kind === "retain") return decision;
  if (
    decision?.kind === "repair" &&
    typeof decision.instruction === "string"
  ) {
    return decision;
  }

  throw new ExpertRuntimeError(
    "invalid_verifier_result",
    `Skill ${skillId} returned an invalid verification decision.`,
  );
}

function isOrdinaryPrivateScope(
  scope: unknown,
): scope is OrdinaryPrivateScope {
  if (typeof scope !== "object" || scope === null) return false;

  const candidate = scope as Record<string, unknown>;
  return (
    candidate.kind === "ordinary-private" &&
    typeof candidate.appId === "string" &&
    typeof candidate.accountId === "string" &&
    typeof candidate.conversationId === "string"
  );
}
