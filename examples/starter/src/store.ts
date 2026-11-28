import type { OrdinaryPrivateScope } from "@anka-ventures/expert-runtime";

import type {
  StarterAtumClaimResult,
  StarterMessage,
  StarterSavedAssistant,
  StarterStore,
  StarterTurnError,
  StarterUserSaveResult,
} from "./types.js";

interface ConversationState {
  readonly messages: StarterMessage[];
  readonly users: Map<string, StarterMessage>;
  readonly assistants: Map<string, StarterSavedAssistant>;
  readonly failed: Set<string>;
}

interface AtumTurnState {
  state: "open" | "saved" | "complete" | "failed";
  message: StarterSavedAssistant | null;
  requestFingerprint: string;
  activeFingerprint: string;
}

export interface InMemoryStarterStoreOptions {
  /** Test/demo seam for exercising uncertain receipt state. */
  readonly completeAtumReceipt?: (input: {
    readonly turnId: string;
    readonly message: StarterSavedAssistant;
  }) => boolean | PromiseLike<boolean>;
}

/**
 * Process-local demonstration storage only. It is neither durable nor safe for
 * multi-instance production use. Each instance owns all state it can access.
 */
export class InMemoryStarterStore implements StarterStore {
  readonly #conversations = new Map<string, ConversationState>();
  readonly #atumTurns = new Map<string, AtumTurnState>();
  readonly #completeAtumReceipt: NonNullable<
    InMemoryStarterStoreOptions["completeAtumReceipt"]
  >;
  #sequence = 0;

  constructor(options: InMemoryStarterStoreOptions = {}) {
    this.#completeAtumReceipt = options.completeAtumReceipt ?? (() => true);
  }

  loadConversation(scope: OrdinaryPrivateScope): readonly StarterMessage[] {
    return this.#conversation(scope).messages.map(copyMessage);
  }

  saveUserMessage(input: Parameters<StarterStore["saveUserMessage"]>[0]): StarterUserSaveResult {
    const conversation = this.#conversation(input.scope);
    const key = requestKey(input.surface, input.requestId);
    const existing = conversation.users.get(key);
    if (existing !== undefined) {
      if (existing.text !== input.text) {
        throw new Error("An idempotency key cannot identify different user text.");
      }
      if (conversation.failed.delete(key)) {
        return Object.freeze({ kind: "saved", message: copyMessage(existing) });
      }
      return Object.freeze({
        kind: "duplicate",
        message: copyMessage(existing),
        assistant: copySaved(conversation.assistants.get(key) ?? null),
      });
    }

    const message = Object.freeze<StarterMessage>({
      messageId: this.#nextId("user"),
      role: "user",
      text: input.text,
    });
    conversation.users.set(key, message);
    conversation.messages.push(message);
    return Object.freeze({ kind: "saved", message: copyMessage(message) });
  }

  saveAssistantMessage(
    input: Parameters<StarterStore["saveAssistantMessage"]>[0],
  ): StarterSavedAssistant | false {
    const conversation = this.#conversation(input.scope);
    const key = requestKey(input.surface, input.requestId);
    if (!conversation.users.has(key)) return false;

    const existing = conversation.assistants.get(key);
    if (existing !== undefined) {
      if (existing.text !== input.text) {
        throw new Error("An idempotency key cannot identify different assistant text.");
      }
      return copySaved(existing);
    }

    const saved = Object.freeze<StarterSavedAssistant>({
      messageId: this.#nextId("assistant"),
      text: input.text,
    });
    conversation.assistants.set(key, saved);
    conversation.failed.delete(key);
    conversation.messages.push(
      Object.freeze({ ...saved, role: "assistant" as const }),
    );
    if (input.surface === "atum") {
      const turn = this.#atumTurns.get(turnKey(input.scope, input.requestId));
      if (turn !== undefined) {
        turn.state = "saved";
        turn.message = saved;
      }
    }
    return copySaved(saved);
  }

  claimAtumTurn(
    input: Parameters<StarterStore["claimAtumTurn"]>[0],
  ): StarterAtumClaimResult {
    const key = turnKey(input.scope, input.turnId);
    const existing = this.#atumTurns.get(key);
    if (existing === undefined) {
      this.#atumTurns.set(key, {
        state: "open",
        message: null,
        requestFingerprint: input.requestFingerprint,
        activeFingerprint: input.activeFingerprint,
      });
      return Object.freeze({ kind: "ready" });
    }
    if (existing.requestFingerprint !== input.requestFingerprint) {
      return Object.freeze({
        kind: "error",
        error: Object.freeze({ code: "changed_replay", retryable: false }),
      });
    }
    if (existing.message !== null) {
      return Object.freeze({ kind: "replay", message: copySaved(existing.message) });
    }
    if (existing.state === "failed") {
      existing.state = "open";
      existing.activeFingerprint = input.activeFingerprint;
      return Object.freeze({ kind: "ready" });
    }
    if (existing.activeFingerprint !== input.activeFingerprint) {
      return Object.freeze({
        kind: "error",
        error: Object.freeze({ code: "changed_replay", retryable: false }),
      });
    }
    return Object.freeze({
      kind: "error",
      error: Object.freeze({ code: "turn_in_progress", retryable: true }),
    });
  }

  async completeAtumReceipt(
    input: Parameters<StarterStore["completeAtumReceipt"]>[0],
  ): Promise<boolean> {
    const key = turnKey(input.scope, input.turnId);
    const turn = this.#atumTurns.get(key);
    if (turn?.message === null || turn?.message === undefined) return false;
    if (
      turn.message.messageId !== input.message.messageId ||
      turn.message.text !== input.message.text
    ) {
      return false;
    }
    const completed = await this.#completeAtumReceipt({
      turnId: input.turnId,
      message: copySaved(input.message),
    });
    if (completed) turn.state = "complete";
    return completed;
  }

  failOrCompensate(
    input: Parameters<StarterStore["failOrCompensate"]>[0],
  ): StarterTurnError {
    const conversation = this.#conversation(input.scope);
    const request = requestKey(input.surface, input.requestId);
    if (
      conversation.users.has(request) &&
      !conversation.assistants.has(request)
    ) {
      conversation.failed.add(request);
    }
    if (input.surface === "atum") {
      const turn = this.#atumTurns.get(turnKey(input.scope, input.requestId));
      if (turn !== undefined && turn.message === null) turn.state = "failed";
    }
    return Object.freeze({ code: `${input.phase}_failed`, retryable: true });
  }

  #conversation(scope: OrdinaryPrivateScope): ConversationState {
    const key = scopeKey(scope);
    let state = this.#conversations.get(key);
    if (state === undefined) {
      state = {
        messages: [],
        users: new Map(),
        assistants: new Map(),
        failed: new Set(),
      };
      this.#conversations.set(key, state);
    }
    return state;
  }

  #nextId(role: "user" | "assistant"): string {
    this.#sequence += 1;
    return `${role}-${this.#sequence}`;
  }
}

function scopeKey(scope: OrdinaryPrivateScope): string {
  return JSON.stringify([
    scope.kind,
    scope.appId,
    scope.accountId,
    scope.conversationId,
  ]);
}

function turnKey(scope: OrdinaryPrivateScope, turnId: string): string {
  return `${scopeKey(scope)}\n${JSON.stringify(turnId)}`;
}

function requestKey(surface: "web" | "atum", requestId: string): string {
  return JSON.stringify([surface, requestId]);
}

function copyMessage(message: StarterMessage): StarterMessage {
  return Object.freeze({ ...message });
}

function copySaved(message: StarterSavedAssistant): StarterSavedAssistant;
function copySaved(message: null): null;
function copySaved(
  message: StarterSavedAssistant | null,
): StarterSavedAssistant | null;
function copySaved(
  message: StarterSavedAssistant | null,
): StarterSavedAssistant | null {
  return message === null ? null : Object.freeze({ ...message });
}
