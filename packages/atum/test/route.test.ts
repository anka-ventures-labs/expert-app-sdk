import {
  createExpertRuntime,
  defineSkill,
  type CompletedText,
  type ExpertExecution,
  type OrdinaryPrivateScope,
} from "@anka-ventures/expert-runtime";
import {
  parseSpecialistEvent,
  type SpecialistEvent,
  type TurnMemoryRequest,
} from "@atum-platform/specialist-protocol";
import { describe, expect, it, vi } from "vitest";

import {
  createAtumPrivateTurnRoute,
  type AtumPrivateTurnFailure,
  type AtumPrivateTurnOpenResult,
  type CreateAtumPrivateTurnRouteOptions,
} from "../src/index.js";

const turn: TurnMemoryRequest = {
  profile: "atum.turn-memory/1",
  turn_id: "11111111-1111-4111-8111-111111111111",
  conversation_id: "22222222-2222-4222-8222-222222222222",
  subject: {
    subject_id: "ps_synthetic_subject",
    installation_id: "33333333-3333-4333-8333-333333333333",
    locale: "en-US",
    display_name: "Synthetic User",
  },
  message: { text: "Reflect on this.", attachments: [] },
  context: {
    channel: "atum",
    client: "web",
    capabilities: { version: 1, enabled: ["response.streaming"] },
    memory: {
      state: "not_supplied",
      context_id: "44444444-4444-4444-8444-444444444444",
      entries: [],
    },
    handoff: null,
  },
};

const scope: OrdinaryPrivateScope = {
  kind: "ordinary-private",
  appId: "app-opaque",
  accountId: "account-opaque",
  conversationId: turn.conversation_id,
};

function turnRequest(
  body: unknown = turn,
  version = "0",
): Request {
  return new Request("https://specialist.invalid/api/atum/turn", {
    method: "POST",
    headers: {
      authorization: "Bearer synthetic",
      "atum-protocol-version": version,
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function eventsFrom(text: string): SpecialistEvent[] {
  return text
    .split("\n\n")
    .filter((frame) => frame.length > 0)
    .map((frame) => parseSpecialistEvent(`${frame}\n\n`));
}

function completed(text = "Synthetic answer"): CompletedText {
  return { skillId: "reflection", scope, text, repairCount: 0 };
}

function executionFrom(promise: Promise<CompletedText>): ExpertExecution {
  return {
    completed: promise,
    subscribe: () => () => undefined,
  };
}

function ready(
  execution: ExpertExecution | (() => ExpertExecution),
  overrides: Partial<Extract<AtumPrivateTurnOpenResult, { kind: "ready" }>> = {},
): Extract<AtumPrivateTurnOpenResult, { kind: "ready" }> {
  return {
    kind: "ready",
    startExecution: typeof execution === "function"
      ? execution
      : () => execution,
    persist: async (result) => ({
      messageId: "message-synthetic",
      text: result.text,
    }),
    completeReceipt: async () => true,
    fail: async () => ({ code: "turn_failed", retryable: true }),
    ...overrides,
  };
}

function route(
  overrides: Partial<CreateAtumPrivateTurnRouteOptions> = {},
): ReturnType<typeof createAtumPrivateTurnRoute> {
  return createAtumPrivateTurnRoute({
    isEnabled: () => true,
    authenticate: () => true,
    open: () => ({
      kind: "error",
      error: { code: "not_configured", retryable: false },
    }),
    retain: () => undefined,
    ...overrides,
  });
}

describe("Atum private turn route", () => {
  it("enforces enabled, authentication, version, and body-size ordering", async () => {
    const authenticate = vi.fn(() => true);
    const disabledRequest = turnRequest("not json");
    const disabled = route({ isEnabled: () => false, authenticate });
    const disabledResponse = await disabled(disabledRequest);
    expect(disabledResponse.status).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
    expect(disabledRequest.bodyUsed).toBe(false);

    const rejectedRequest = turnRequest("not json");
    const rejected = route({ authenticate: () => false });
    const rejectedResponse = await rejected(rejectedRequest);
    expect(rejectedResponse.status).toBe(401);
    expect(rejectedRequest.bodyUsed).toBe(false);

    const wrongVersionRequest = turnRequest("not json", "99");
    const wrongVersion = await route()(wrongVersionRequest);
    expect(wrongVersion.status).toBe(426);
    expect(wrongVersionRequest.bodyUsed).toBe(false);

    const open = vi.fn<CreateAtumPrivateTurnRouteOptions["open"]>();
    const oversized = await route({ maxBodyBytes: 128, open })(
      turnRequest({ ...turn, padding: "x".repeat(512) }),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "payload_too_large" });
    expect(open).not.toHaveBeenCalled();
    expect(oversized.headers.get("atum-protocol-version")).toBe("0");
  });

  it("uses canonical malformed JSON and turn-memory responses", async () => {
    const malformed = await route()(turnRequest("{"));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_json" });
    expect(malformed.headers.get("atum-protocol-version")).toBe("0");

    const invalid = await route()(turnRequest({ profile: "unknown.profile/1" }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_turn_memory" });
  });

  it("rejects attachments before app open", async () => {
    const open = vi.fn<CreateAtumPrivateTurnRouteOptions["open"]>();
    const response = await route({ open })(
      turnRequest({
        ...turn,
        message: {
          ...turn.message,
          attachments: [
            {
              kind: "image",
              url: "https://example.invalid/synthetic.png",
              mime: "image/png",
            },
          ],
        },
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "attachments_unsupported" });
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["atum.turn-advisory/1", "atum.turn-room/1", "atum.turn-room/2"])(
    "fails the unsupported %s profile closed",
    async (profile) => {
      const open = vi.fn<CreateAtumPrivateTurnRouteOptions["open"]>();
      const response = await route({ open })(turnRequest({ profile }));

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "invalid_turn_memory",
      });
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("emits canonical typing, deltas, and one message.complete in order", async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const runtime = createExpertRuntime<{ tokens: number }>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => undefined,
    });
    const retained: Promise<unknown>[] = [];
    const response = await route({
      retain: (settlement) => retained.push(settlement),
      open: () =>
        ready(
          runtime.run({
            skillId: "reflection",
            scope,
            writer: () => ({
              textStream: (async function* () {
                await streamGate;
                yield "Synthetic ";
                yield "answer";
              })(),
              usage: Promise.resolve({ tokens: 2 }),
            }),
          }),
        ),
    })(turnRequest());

    expect(retained).toHaveLength(1);
    releaseStream();
    const events = eventsFrom(await response.text());
    expect(events).toEqual([
      { event: "typing", data: {} },
      { event: "delta", data: { text: "Synthetic " } },
      { event: "delta", data: { text: "answer" } },
      {
        event: "message.complete",
        data: { message_id: "message-synthetic", text: "Synthetic answer" },
      },
    ]);
    await expect(retained[0]).resolves.toMatchObject({ kind: "complete" });
  });

  it("registers retained settlement before subscribing to progress", async () => {
    const order: string[] = [];
    const execution: ExpertExecution = {
      completed: Promise.resolve(completed()),
      subscribe(listener) {
        order.push("subscribe");
        listener({
          type: "text-delta",
          skillId: "reflection",
          phase: "writer",
          delta: "Synthetic answer",
        });
        return () => order.push("unsubscribe");
      },
    };
    const response = await route({
      retain: () => order.push("retain"),
      open: () => ready(execution),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(order.slice(0, 2)).toEqual(["retain", "subscribe"]);
    expect(events.map((event) => event.event)).toEqual([
      "typing",
      "delta",
      "message.complete",
    ]);
  });

  it("does not start generation until host retention succeeds", async () => {
    const order: string[] = [];
    const startExecution = vi.fn(() => {
      order.push("start");
      return createExpertRuntime<{ tokens: number }>({
        skills: [defineSkill({ id: "reflection" })],
        onUsage: async () => undefined,
      }).run({
        skillId: "reflection",
        scope,
        writer: () => ({
          textStream: (async function* () {
            yield "Immediate answer";
          })(),
          usage: Promise.resolve({ tokens: 1 }),
        }),
      });
    });
    const response = await route({
      retain: () => order.push("retain"),
      open: () => ready(startExecution),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(order.slice(0, 2)).toEqual(["retain", "start"]);
    expect(startExecution).toHaveBeenCalledOnce();
    expect(events.map((event) => event.event)).toEqual([
      "typing",
      "delta",
      "message.complete",
    ]);
  });

  it("compensates an accepted ready turn when host retention fails", async () => {
    const startExecution = vi.fn(() => executionFrom(Promise.resolve(completed())));
    let retainedFailure: AtumPrivateTurnFailure | undefined;
    const fail = vi.fn(async (failure: AtumPrivateTurnFailure) => {
      retainedFailure = failure;
      return {
      code: "turn_retain_failed",
      retryable: true,
      };
    });
    const response = await route({
      retain: () => {
        throw new Error("host retention unavailable");
      },
      open: () => ready(startExecution, { fail }),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(startExecution).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
    expect(retainedFailure).toMatchObject({ phase: "retain" });
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_retain_failed", retryable: true },
    });
  });

  it("waits for runtime usage handling before persistence", async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let usageStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      usageStarted = resolve;
    });
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const runtime = createExpertRuntime<{ tokens: number }>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => {
        usageStarted();
        await usageGate;
      },
    });
    const persist = vi.fn(async (result: CompletedText) => ({
      messageId: "message-synthetic",
      text: result.text,
    }));
    const response = await route({
      open: () =>
        ready(
          runtime.run({
            skillId: "reflection",
            scope,
            writer: () => ({
              textStream: (async function* () {
                await streamGate;
                yield "Synthetic answer";
              })(),
              usage: Promise.resolve({ tokens: 1 }),
            }),
          }),
          { persist },
        ),
    })(turnRequest());

    releaseStream();
    await started;
    expect(persist).not.toHaveBeenCalled();
    releaseUsage();
    await response.text();
    expect(persist).toHaveBeenCalledOnce();
  });

  it("calls app fail once when generation fails", async () => {
    let rejectGeneration!: (error: unknown) => void;
    const generated = new Promise<CompletedText>((_resolve, reject) => {
      rejectGeneration = reject;
    });
    const fail = vi.fn(async (_failure: unknown) => ({
      code: "generation_failed",
      retryable: true,
    }));
    const persist = vi.fn();
    const response = await route({
      open: () => ready(executionFrom(generated), { fail, persist }),
    })(turnRequest());
    rejectGeneration(new Error("synthetic provider failure"));

    const events = eventsFrom(await response.text());
    expect(fail).toHaveBeenCalledOnce();
    expect(fail.mock.calls[0]?.[0]).toMatchObject({ phase: "generation" });
    expect(persist).not.toHaveBeenCalled();
    expect(events.filter((event) => event.event === "error")).toHaveLength(1);
    expect(events.some((event) => event.event === "message.complete")).toBe(false);
  });

  it("calls app fail once when persistence returns false", async () => {
    const fail = vi.fn(async (_failure: unknown) => ({
      code: "persist_failed",
      retryable: false,
    }));
    const completeReceipt = vi.fn();
    const response = await route({
      open: () =>
        ready(executionFrom(Promise.resolve(completed())), {
          persist: async (): Promise<false> => false,
          completeReceipt,
          fail,
        }),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(fail).toHaveBeenCalledOnce();
    expect(fail.mock.calls[0]?.[0]).toMatchObject({ phase: "persist" });
    expect(completeReceipt).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "persist_failed", retryable: false },
    });
  });

  it("does not compensate when persistence throws with an unknown outcome", async () => {
    const fail = vi.fn();
    const response = await route({
      open: () =>
        ready(executionFrom(Promise.resolve(completed())), {
          persist: async () => {
            throw new Error("persistence acknowledgement unknown");
          },
          fail,
        }),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(fail).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_persist_unknown", retryable: true },
    });
  });

  it("closes at deadline while retaining late persistence without compensation", async () => {
    const fail = vi.fn();
    let persisted = false;
    let releasePersist!: (value: {
      messageId: string;
      text: string;
    }) => void;
    const persistence = new Promise<{ messageId: string; text: string }>((resolve) => {
      releasePersist = resolve;
    });
    const completeReceipt = vi.fn(async () => true);
    const retained: Promise<unknown>[] = [];
    const response = await route({
      deadlineMs: 5,
      retain: (settlement) => retained.push(settlement),
      open: () =>
        ready(executionFrom(Promise.resolve(completed())), {
          persist: async (result) => {
            const saved = await persistence;
            persisted = true;
            expect(saved.text).toBe(result.text);
            return saved;
          },
          completeReceipt,
          fail,
        }),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(persisted).toBe(false);
    expect(fail).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_persist_unknown", retryable: true },
    });
    releasePersist({ messageId: "late-saved", text: "Synthetic answer" });
    await Promise.all(retained);
    expect(persisted).toBe(true);
    expect(completeReceipt).toHaveBeenCalledOnce();
    expect(fail).not.toHaveBeenCalled();
  });

  it("closes at deadline when persistence never settles", async () => {
    const fail = vi.fn();
    const response = await route({
      deadlineMs: 5,
      open: () =>
        ready(executionFrom(Promise.resolve(completed())), {
          persist: () => new Promise<never>(() => undefined),
          fail,
        }),
    })(turnRequest());

    expect(eventsFrom(await response.text()).at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_persist_unknown", retryable: true },
    });
    expect(fail).not.toHaveBeenCalled();
  });

  it.each([
    ["false", async () => false],
    ["throw", async () => { throw new Error("receipt unknown"); }],
  ])("keeps saved reply authoritative when receipt returns %s", async (_name, receipt) => {
    const fail = vi.fn();
    const response = await route({
      open: () =>
        ready(executionFrom(Promise.resolve(completed())), {
          completeReceipt: receipt,
          fail,
        }),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(fail).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_complete_failed", retryable: true },
    });
    expect(events.filter((event) =>
      event.event === "error" || event.event === "message.complete"
    )).toHaveLength(1);
  });

  it.each(["replay", "refusal"] as const)(
    "completes %s receipt before message.complete without execution",
    async (kind) => {
      const order: string[] = [];
      const response = await route({
        retain: () => order.push("retain"),
        open: () => ({
          kind,
          messageId: "saved-message",
          text: "Saved synthetic answer",
          completeReceipt: async () => {
            order.push("receipt");
            return true;
          },
        }),
      })(turnRequest());

      const events = eventsFrom(await response.text());
      expect(order).toEqual(["retain", "receipt"]);
      expect(events.at(-1)).toEqual({
        event: "message.complete",
        data: {
          message_id: "saved-message",
          text: "Saved synthetic answer",
        },
      });
      expect(events.some((event) => event.event === "delta")).toBe(false);
    },
  );

  it("continues persistence and receipt settlement after disconnect", async () => {
    let resolveGeneration!: (value: CompletedText) => void;
    const generated = new Promise<CompletedText>((resolve) => {
      resolveGeneration = resolve;
    });
    const persist = vi.fn(async (result: CompletedText) => ({
      messageId: "message-synthetic",
      text: result.text,
    }));
    const completeReceipt = vi.fn(async () => true);
    const retained: Promise<unknown>[] = [];
    const response = await route({
      retain: (settlement) => retained.push(settlement),
      open: () =>
        ready(executionFrom(generated), { persist, completeReceipt }),
    })(turnRequest());

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.cancel();
    resolveGeneration(completed());
    await retained[0];

    expect(persist).toHaveBeenCalledOnce();
    expect(completeReceipt).toHaveBeenCalledOnce();
  });

  it("aborts at the deadline, fails once, and never emits completion", async () => {
    let seenSignal: AbortSignal | undefined;
    const fail = vi.fn(async (_failure: unknown) => ({
      code: "deadline_failed",
      retryable: true,
    }));
    const response = await route({
      deadlineMs: 5,
      open: (_turn, signal) => {
        seenSignal = signal;
        const generated = new Promise<CompletedText>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
        return ready(executionFrom(generated), { fail });
      },
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(seenSignal?.aborted).toBe(true);
    expect(fail).toHaveBeenCalledOnce();
    expect(fail.mock.calls[0]?.[0]).toMatchObject({ phase: "deadline" });
    expect(events.filter((event) =>
      event.event === "error" || event.event === "message.complete"
    )).toEqual([
      expect.objectContaining({
        event: "error",
        data: expect.objectContaining({ code: "deadline_failed" }),
      }),
    ]);
  });

  it("hard-bounds an open callback that ignores its abort signal", async () => {
    const response = await route({
      deadlineMs: 5,
      open: () => new Promise<AtumPrivateTurnOpenResult>(() => undefined),
    })(turnRequest());

    const events = eventsFrom(await response.text());
    expect(events.at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_deadline_exceeded", retryable: true },
    });
  });

  it("settles a ready result that arrives after the open deadline", async () => {
    let resolveOpen!: (value: AtumPrivateTurnOpenResult) => void;
    const lateOpen = new Promise<AtumPrivateTurnOpenResult>((resolve) => {
      resolveOpen = resolve;
    });
    let lateFailure: AtumPrivateTurnFailure | undefined;
    const fail = vi.fn(async (failure: AtumPrivateTurnFailure) => {
      lateFailure = failure;
      return { code: "deadline_failed", retryable: true };
    });
    const startExecution = vi.fn(() => executionFrom(Promise.resolve(completed())));
    const retained: Promise<unknown>[] = [];
    const responsePromise = route({
      deadlineMs: 5,
      retain: (settlement) => retained.push(settlement),
      open: () => lateOpen,
    })(turnRequest());
    const response = await responsePromise;
    expect(eventsFrom(await response.text()).at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_deadline_exceeded", retryable: true },
    });

    resolveOpen(ready(startExecution, { fail }));
    await Promise.all(retained);
    expect(startExecution).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
    expect(lateFailure).toMatchObject({ phase: "deadline" });
  });

  it("closes a detached backpressured response while settlement continues", async () => {
    const notices: Array<{ phase: string; code: string }> = [];
    const retained: Promise<unknown>[] = [];
    const text = "x".repeat(1024);
    const execution: ExpertExecution = {
      completed: Promise.resolve(completed(text.repeat(80))),
      subscribe(listener) {
        for (let index = 0; index < 80; index += 1) {
          listener({
            type: "text-delta",
            skillId: "reflection",
            phase: "writer",
            delta: text,
          });
        }
        return () => undefined;
      },
    };
    const response = await route({
      retain: (settlement) => retained.push(settlement),
      onError: (notice) => notices.push(notice),
      open: () => ready(execution),
    })(turnRequest());

    await expect(retained[0]).resolves.toMatchObject({ kind: "complete" });
    await expect(response.text()).resolves.toEqual(expect.any(String));
    expect(notices).toContainEqual({
      phase: "transport",
      code: "transport_backpressure",
    });
  });

  it("sanitizes thrown open errors and onError notices", async () => {
    const notices: unknown[] = [];
    const response = await route({
      open: () => {
        throw new Error("credential=must-not-leak");
      },
      onError: (notice) => notices.push(notice),
    })(turnRequest());

    const body = await response.text();
    expect(body).not.toContain("credential");
    expect(eventsFrom(body).at(-1)).toMatchObject({
      event: "error",
      data: { code: "turn_open_failed", retryable: true },
    });
    expect(notices).toEqual([{ phase: "open", code: "turn_open_failed" }]);
  });
});
