import { describe, expect, it, vi } from "vitest";

import {
  ExpertRuntimeError,
  createExpertRuntime,
  defineSkill,
  type OrdinaryPrivateScope,
  type TextCall,
} from "../src/index.js";

interface TestUsage {
  readonly tokens: number;
}

const scope: OrdinaryPrivateScope = {
  kind: "ordinary-private",
  appId: "app-opaque",
  accountId: "account-opaque",
  conversationId: "conversation-opaque",
};

function call(
  deltas: readonly string[],
  usage: TestUsage,
): TextCall<TestUsage> {
  return {
    textStream: (async function* () {
      for (const delta of deltas) yield delta;
    })(),
    usage: Promise.resolve(usage),
  };
}

describe("expert runtime", () => {
  it("streams deltas in order and completes with the full text", async () => {
    const onUsage = vi.fn(async () => undefined);
    const writer = vi.fn(() => call(["Hel", "lo", "!"], { tokens: 3 }));
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer,
    });
    expect(writer).toHaveBeenCalledOnce();
    const deltas: string[] = [];
    execution.subscribe((event) => deltas.push(event.delta));

    await expect(execution.completed).resolves.toMatchObject({
      text: "Hello!",
      repairCount: 0,
    });
    expect(deltas).toEqual(["Hel", "lo", "!"]);
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it("detaches a throwing subscriber without breaking generation", async () => {
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["one", "two"], { tokens: 2 }),
    });
    const throwingListener = vi.fn(() => {
      throw new Error("transport closed");
    });
    const survivingDeltas: string[] = [];
    execution.subscribe(throwingListener);
    execution.subscribe((event) => survivingDeltas.push(event.delta));

    await expect(execution.completed).resolves.toMatchObject({ text: "onetwo" });
    expect(throwingListener).toHaveBeenCalledOnce();
    expect(survivingDeltas).toEqual(["one", "two"]);
  });

  it("does not complete until onUsage settles", async () => {
    let markUsageStarted!: () => void;
    const usageStarted = new Promise<void>((resolve) => {
      markUsageStarted = resolve;
    });
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => {
        markUsageStarted();
        await usageGate;
      },
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["answer"], { tokens: 1 }),
    });
    let completed = false;
    void execution.completed.then(() => {
      completed = true;
    });

    await usageStarted;
    await Promise.resolve();
    expect(completed).toBe(false);
    releaseUsage();

    await expect(execution.completed).resolves.toMatchObject({ text: "answer" });
    expect(completed).toBe(true);
  });

  it("rejects completion when onUsage rejects", async () => {
    const accountingError = new Error("usage unavailable");
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => {
        throw accountingError;
      },
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["answer"], { tokens: 1 }),
    });

    await expect(execution.completed).rejects.toBe(accountingError);
  });

  it("rejects completion when writer creation fails", async () => {
    const writerError = new Error("provider unavailable");
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => {
        throw writerError;
      },
    });

    await expect(execution.completed).rejects.toBe(writerError);
  });

  it("rejects completion when the text stream fails without retrying", async () => {
    const streamError = new Error("generation interrupted");
    const writer = vi.fn((): TextCall<TestUsage> => ({
      textStream: (async function* () {
        yield "partial";
        throw streamError;
      })(),
      usage: Promise.resolve({ tokens: 1 }),
    }));
    const onUsage = vi.fn(async () => undefined);
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage,
    });
    const execution = runtime.run({ skillId: "reflection", scope, writer });

    await expect(execution.completed).rejects.toBe(streamError);
    expect(writer).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it("rejects completion when the usage promise fails", async () => {
    const usageError = new Error("provider usage unavailable");
    const onUsage = vi.fn(async () => undefined);
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => ({
        textStream: (async function* () {
          yield "answer";
        })(),
        usage: Promise.reject(usageError),
      }),
    });

    await expect(execution.completed).rejects.toBe(usageError);
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("rejects completion when verification fails", async () => {
    const verificationError = new Error("verification unavailable");
    const runtime = createExpertRuntime<TestUsage>({
      skills: [
        defineSkill({
          id: "reflection",
          verify: () => {
            throw verificationError;
          },
        }),
      ],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["answer"], { tokens: 1 }),
    });

    await expect(execution.completed).rejects.toBe(verificationError);
  });

  it("passes caller cancellation to call creation independently of subscribers", async () => {
    const controller = new AbortController();
    const abortError = new Error("caller cancelled");
    const seenSignals: Array<AbortSignal | undefined> = [];
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection" })],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      signal: controller.signal,
      writer: ({ signal }) => {
        seenSignals.push(signal);
        return {
          textStream: (async function* () {
            if (signal?.aborted) throw signal.reason;
            await new Promise<never>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          })(),
          usage: Promise.resolve({ tokens: 0 }),
        };
      },
    });
    const unsubscribe = execution.subscribe(() => undefined);
    unsubscribe();
    controller.abort(abortError);

    await expect(execution.completed).rejects.toBe(abortError);
    expect(seenSignals).toEqual([controller.signal]);
  });

  it("retains a verified answer without calling repair", async () => {
    const verify = vi.fn(() => ({ kind: "retain" as const }));
    const repair = vi.fn(() => call(["unused"], { tokens: 2 }));
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection", verify })],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["kept"], { tokens: 1 }),
      repair,
    });

    await expect(execution.completed).resolves.toMatchObject({
      text: "kept",
      repairCount: 0,
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(repair).not.toHaveBeenCalled();
  });

  it("allows one repair and accounts for it separately", async () => {
    const seenUsage: Array<{ phase: string; tokens: number }> = [];
    const verify = vi
      .fn()
      .mockReturnValueOnce({ kind: "repair", instruction: "be specific" })
      .mockReturnValueOnce({ kind: "retain" });
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "reflection", verify })],
      onUsage: async (event) => {
        seenUsage.push({ phase: event.phase, tokens: event.usage.tokens });
      },
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["draft"], { tokens: 1 }),
      repair: (input) => {
        expect(input.previousText).toBe("draft");
        expect(input.instruction).toBe("be specific");
        return call(["final"], { tokens: 2 });
      },
    });

    await expect(execution.completed).resolves.toMatchObject({
      text: "final",
      repairCount: 1,
    });
    expect(seenUsage).toEqual([
      { phase: "writer", tokens: 1 },
      { phase: "repair", tokens: 2 },
    ]);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("rejects a second requested repair without making another call", async () => {
    const repair = vi.fn(() => call(["still wrong"], { tokens: 2 }));
    const runtime = createExpertRuntime<TestUsage>({
      skills: [
        defineSkill({
          id: "reflection",
          verify: () => ({ kind: "repair", instruction: "try again" }),
        }),
      ],
      onUsage: async () => undefined,
    });
    const execution = runtime.run({
      skillId: "reflection",
      scope,
      writer: () => call(["draft"], { tokens: 1 }),
      repair,
    });

    await expect(execution.completed).rejects.toMatchObject({
      code: "repair_limit_exceeded",
    });
    expect(repair).toHaveBeenCalledOnce();
  });

  it("rejects duplicate and unknown skill ids", () => {
    expect(() =>
      createExpertRuntime<TestUsage>({
        skills: [defineSkill({ id: "same" }), defineSkill({ id: "same" })],
        onUsage: async () => undefined,
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ExpertRuntimeError>>({
        code: "duplicate_skill_id",
      }),
    );

    const writer = vi.fn(() => call(["unused"], { tokens: 0 }));
    const runtime = createExpertRuntime<TestUsage>({
      skills: [defineSkill({ id: "known" })],
      onUsage: async () => undefined,
    });
    expect(() =>
      runtime.run({ skillId: "missing", scope, writer }),
    ).toThrowError(
      expect.objectContaining<Partial<ExpertRuntimeError>>({
        code: "unknown_skill_id",
      }),
    );
    expect(writer).not.toHaveBeenCalled();
  });
});
