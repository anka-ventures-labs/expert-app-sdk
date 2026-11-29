import { createAtumPrivateTurnRoute } from "@anka-ventures/expert-atum";
import {
  ConsentRequiredError,
  definePurposes,
  digestNotice,
  recordConsent,
  requireConsent,
} from "@anka-ventures/expert-consent";
import {
  createLocalMemory,
  renderSharedMemory,
  sharedMemoryForTurn,
} from "@anka-ventures/expert-memory";
import { createExpertRuntime } from "@anka-ventures/expert-runtime";

import { createDemoHost } from "./host.js";
import type { Purpose } from "./host.js";

export const demoScope = {
  appId: "demo-specialist",
  accountId: "demo-account",
} as const;
const installation = "00000000-0000-4000-8000-000000000001";
const subject = "ps_demo_subject";

export async function createDemo() {
  const host = createDemoHost();
  const registry = definePurposes<Purpose>({
    answer: {
      kind: "required",
      notice: {
        version: "1",
        digest: await digestNotice("Process the question to answer it."),
      },
      onWithdrawal: ["cancel_queued_work"],
    },
    memory: {
      kind: "optional",
      notice: {
        version: "1",
        digest: await digestNotice("Store a preference for future turns."),
      },
      onWithdrawal: ["stop_memory", "cancel_queued_work"],
    },
  });
  const memory = createLocalMemory({
    storage: host,
    registry,
    purpose: "memory",
  });
  const runtime = createExpertRuntime({
    skills: [{ id: "answer" }],
    onUsage: () => undefined,
  });
  const retained: Promise<unknown>[] = [];
  const contextSeen: string[] = [];

  const post = createAtumPrivateTurnRoute({
    isEnabled: () => true,
    authenticate: (request) =>
      request.headers.get("X-Synthetic-Test") === "accepted",
    retain: (settlement) => retained.push(settlement),
    async open(turn, signal) {
      if (
        turn.subject.installation_id !== installation ||
        turn.subject.subject_id !== subject
      ) {
        return {
          kind: "error",
          error: { code: "unknown_account", retryable: false },
        };
      }
      const scope = {
        ...demoScope,
        kind: "ordinary-private",
        conversationId: turn.conversation_id,
      } as const;
      let claim;
      try {
        claim = await host.transact(scope, (tx) =>
          requireConsent(tx, registry, () => tx.claim(turn.turn_id)),
        );
      } catch (error) {
        if (!(error instanceof ConsentRequiredError)) throw error;
        return { kind: "error", error: { code: error.code, retryable: false } };
      }
      if (claim === "busy")
        return { kind: "error", error: { code: "turn_busy", retryable: true } };
      if (claim !== "claimed")
        return { kind: "replay", ...claim, completeReceipt: () => true };

      return {
        kind: "ready",
        startExecution: () =>
          runtime.run({
            skillId: "answer",
            scope,
            signal,
            async writer() {
              await host.transact(scope, (tx) =>
                requireConsent(tx, registry, () => undefined),
              );
              const local = await memory.read(scope, {
                maxNotes: 3,
                maxContentBytes: 300,
              });
              contextSeen.push(renderSharedMemory(sharedMemoryForTurn(turn)));
              const reply =
                local.kind === "selected" && local.notes.length
                  ? "I have a saved preference to use in this answer."
                  : "Here is your answer.";
              return {
                textStream: (async function* () {
                  yield reply;
                })(),
                usage: Promise.resolve({ calls: 1 }),
              };
            },
          }),
        async persist({ text }) {
          try {
            return await host.transact(scope, (tx) =>
              requireConsent(tx, registry, () => {
                const reply = { messageId: turn.turn_id, text };
                tx.commit(turn.turn_id, turn.message.text, reply);
                return reply;
              }),
            );
          } catch (error) {
            if (error instanceof ConsentRequiredError) return false;
            throw error;
          }
        },
        completeReceipt: () => true,
        fail: async ({ cause }) => {
          await host.transact(scope, (tx) => tx.release(turn.turn_id));
          return cause instanceof ConsentRequiredError
            ? { code: cause.code, retryable: false }
            : { code: "turn_failed", retryable: true };
        },
      };
    },
  });

  return {
    post,
    memory,
    contextSeen, // Test instrumentation only.
    retained,
    record: (id: string, purpose: Purpose, action: "grant" | "withdraw") =>
      recordConsent(host, registry, demoScope, {
        id,
        purpose,
        action,
        notice: registry[purpose].notice,
        surface: "test",
        evidence: { kind: "explicit_action", reference: id },
      }),
  };
}
