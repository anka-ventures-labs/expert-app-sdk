import { describe, expect, it, vi } from "vitest";

import {
  runCommerceOperation,
  type CommerceHost,
} from "../src/index.js";

interface Request {
  readonly idempotencyKey: string;
}

interface Claim {
  readonly claimId: string;
}

interface Output {
  readonly answer: string;
}

interface Receipt {
  readonly receiptId: string;
}

type Host = CommerceHost<Request, Claim, Output, Receipt, string>;

const request: Request = { idempotencyKey: "operation-1" };
const claim: Claim = { claimId: "claim-1" };
const output: Output = { answer: "saved answer" };
const receipt: Receipt = { receiptId: "receipt-1" };

const malformedEnvelopeCases = [
  { label: "undefined", value: undefined },
  { label: "null", value: null },
  { label: "an empty object", value: {} },
  { label: "an array", value: [] },
  { label: "an unknown kind", value: { kind: "unexpected" } },
] as const;

function createHost(overrides: Partial<Host> = {}): Host {
  return {
    claim: async () => ({ kind: "acquired", claim }),
    execute: async () => ({ kind: "succeeded", output }),
    persist: async () => ({ kind: "persisted" }),
    settle: async () => ({ kind: "settled", receipt }),
    compensate: async () => ({ kind: "compensated" }),
    ...overrides,
  };
}

async function run(host: Host) {
  return runCommerceOperation({ request, host });
}

describe("runCommerceOperation", () => {
  it("orders claim, execute, persistence, and settlement", async () => {
    const callbacks: string[] = [];
    const host = createHost({
      claim: async (input) => {
        callbacks.push("claim");
        expect(input).toEqual({ request });
        return { kind: "acquired", claim };
      },
      execute: async (input) => {
        callbacks.push("execute");
        expect(input).toEqual({ request, claim });
        return { kind: "succeeded", output };
      },
      persist: async (input) => {
        callbacks.push("persist");
        expect(input).toEqual({ request, claim, output });
        return { kind: "persisted" };
      },
      settle: async (input) => {
        callbacks.push("settle");
        expect(input).toEqual({ request, claim, output });
        return { kind: "settled", receipt };
      },
      compensate: async () => {
        callbacks.push("compensate");
        return { kind: "compensated" };
      },
    });

    await expect(run(host)).resolves.toEqual({
      kind: "completed",
      source: "executed",
      output,
      receipt,
    });
    expect(callbacks).toEqual(["claim", "execute", "persist", "settle"]);
  });

  it("returns busy to a concurrent caller without a second execution", async () => {
    let owned = false;
    let markExecutionStarted!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      markExecutionStarted = resolve;
    });
    let releaseExecution!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const execute = vi.fn<Host["execute"]>(async () => {
      markExecutionStarted();
      await executionGate;
      return { kind: "succeeded", output };
    });
    const host = createHost({
      claim: async () => {
        if (owned) return { kind: "busy" };
        owned = true;
        return { kind: "acquired", claim };
      },
      execute,
    });

    const first = run(host);
    await executionStarted;
    await expect(run(host)).resolves.toEqual({ kind: "busy" });
    expect(execute).toHaveBeenCalledOnce();

    releaseExecution();
    await expect(first).resolves.toMatchObject({ kind: "completed" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "a settled result",
      saved: { kind: "settled", output, receipt } as const,
      expected: {
        kind: "completed",
        source: "replayed",
        output,
        receipt,
      },
    },
    {
      label: "saved output whose receipt is pending",
      saved: { kind: "receipt-pending", output } as const,
      expected: {
        kind: "saved-receipt-pending",
        source: "replayed",
        output,
      },
    },
  ])("replays $label without downstream effects", async ({ saved, expected }) => {
    const execute = vi.fn<Host["execute"]>();
    const persist = vi.fn<Host["persist"]>();
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>();
    const host = createHost({
      claim: async () => ({ kind: "replay", saved }),
      execute,
      persist,
      settle,
      compensate,
    });

    await expect(run(host)).resolves.toEqual(expected);
    expect(execute).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it("returns host refusal without executing", async () => {
    const execute = vi.fn<Host["execute"]>();
    const host = createHost({
      claim: async () => ({ kind: "refused", reason: "host-policy" }),
      execute,
    });

    await expect(run(host)).resolves.toEqual({
      kind: "refused",
      reason: "host-policy",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "explicitly unknown",
      claim: async () => ({
        kind: "unknown",
        reason: "claim commit unavailable",
      }) as const,
    },
    {
      label: "thrown",
      claim: async () => {
        throw new Error("connection ended after claim request");
      },
    },
  ])("holds a $label claim without executing or compensating", async ({ claim }) => {
    const execute = vi.fn<Host["execute"]>();
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(createHost({ claim, execute, compensate }));

    expect(result).toMatchObject({ kind: "pending", phase: "claim" });
    expect(execute).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it.each([
    ...malformedEnvelopeCases,
    {
      label: "an acquired result without a claim",
      value: { kind: "acquired" },
    },
    {
      label: "an acquired result with a null claim",
      value: { kind: "acquired", claim: null },
    },
    { label: "a refusal without a reason", value: { kind: "refused" } },
    { label: "a replay without saved state", value: { kind: "replay" } },
    {
      label: "a replay with an invalid saved kind",
      value: { kind: "replay", saved: { kind: "unexpected" } },
    },
    {
      label: "a settled replay without output",
      value: { kind: "replay", saved: { kind: "settled", receipt } },
    },
    {
      label: "a settled replay without a receipt",
      value: { kind: "replay", saved: { kind: "settled", output } },
    },
    {
      label: "a receipt-pending replay without output",
      value: { kind: "replay", saved: { kind: "receipt-pending" } },
    },
    {
      label: "an otherwise valid result with extra fields",
      value: { kind: "busy", extra: true },
    },
  ])("holds malformed claim result: $label", async ({ value }) => {
    const execute = vi.fn<Host["execute"]>();
    const persist = vi.fn<Host["persist"]>();
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(
      createHost({
        claim: async () => value as never,
        execute,
        persist,
        settle,
        compensate,
      }),
    );

    expect(result).toMatchObject({
      kind: "pending",
      phase: "claim",
      uncertainty: { kind: "unknown", reason: expect.any(TypeError) },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it("compensates one confirmed execution failure exactly once", async () => {
    const failure = { kind: "failed", reason: "confirmed-no-effect" } as const;
    const persist = vi.fn<Host["persist"]>();
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>(async (input) => {
      expect(input).toEqual({
        request,
        claim,
        cause: { phase: "execute", failure },
      });
      return { kind: "compensated" };
    });
    const host = createHost({
      execute: async () => failure,
      persist,
      settle,
      compensate,
    });

    await expect(run(host)).resolves.toEqual({
      kind: "failed",
      phase: "execute",
      failure,
      compensation: { kind: "compensated" },
    });
    expect(compensate).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "explicitly unknown",
      execute: async () => ({
        kind: "unknown",
        reason: "provider outcome unavailable",
      }) as const,
    },
    {
      label: "thrown",
      execute: async () => {
        throw new Error("transport ended after request");
      },
    },
  ])("holds a $label execution outcome without compensation", async ({ execute }) => {
    const compensate = vi.fn<Host["compensate"]>();
    const persist = vi.fn<Host["persist"]>();
    const result = await run(createHost({ execute, persist, compensate }));

    expect(result).toMatchObject({ kind: "pending", phase: "execute" });
    expect(compensate).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([
    ...malformedEnvelopeCases,
    { label: "success without output", value: { kind: "succeeded" } },
    {
      label: "success with null output",
      value: { kind: "succeeded", output: null },
    },
    {
      label: "a failure with extra fields",
      value: { kind: "failed", extra: true },
    },
  ])("holds malformed execution result: $label", async ({ value }) => {
    const persist = vi.fn<Host["persist"]>();
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(
      createHost({
        execute: async () => value as never,
        persist,
        settle,
        compensate,
      }),
    );

    expect(result).toMatchObject({
      kind: "pending",
      phase: "execute",
      uncertainty: { kind: "unknown", reason: expect.any(TypeError) },
    });
    expect(persist).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it("compensates one confirmed non-persistence outcome exactly once", async () => {
    const failure = {
      kind: "not-persisted",
      reason: "compare-and-set returned false",
    } as const;
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>(async (input) => {
      expect(input).toEqual({
        request,
        claim,
        cause: { phase: "persist", failure },
      });
      return { kind: "compensated" };
    });
    const host = createHost({
      persist: async () => failure,
      settle,
      compensate,
    });

    await expect(run(host)).resolves.toEqual({
      kind: "failed",
      phase: "persist",
      output,
      failure,
      compensation: { kind: "compensated" },
    });
    expect(compensate).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "explicitly unknown",
      persist: async () => ({
        kind: "unknown",
        reason: "commit response unavailable",
      }) as const,
    },
    {
      label: "thrown",
      persist: async () => {
        throw new Error("connection ended during commit");
      },
    },
  ])("holds $label persistence without compensation", async ({ persist }) => {
    const compensate = vi.fn<Host["compensate"]>();
    const settle = vi.fn<Host["settle"]>();
    const result = await run(createHost({ persist, settle, compensate }));

    expect(result).toMatchObject({
      kind: "pending",
      phase: "persist",
      output,
    });
    expect(compensate).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it.each([
    ...malformedEnvelopeCases,
    {
      label: "a persisted result with extra fields",
      value: { kind: "persisted", extra: true },
    },
    {
      label: "a non-persisted result with extra fields",
      value: { kind: "not-persisted", extra: true },
    },
  ])("holds malformed persistence result: $label", async ({ value }) => {
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(
      createHost({
        persist: async () => value as never,
        settle,
        compensate,
      }),
    );

    expect(result).toMatchObject({
      kind: "pending",
      phase: "persist",
      output,
      uncertainty: { kind: "unknown", reason: expect.any(TypeError) },
    });
    expect(settle).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "explicitly uncertain",
      settle: async () => ({
        kind: "unknown",
        reason: "receipt commit unavailable",
      }) as const,
    },
    {
      label: "thrown",
      settle: async () => {
        throw new Error("receipt connection ended");
      },
    },
  ])("retains saved output when settlement is $label", async ({ settle }) => {
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(createHost({ settle, compensate }));

    expect(result).toMatchObject({
      kind: "saved-receipt-pending",
      source: "executed",
      output,
      uncertainty: { kind: "unknown" },
    });
    expect(result.kind).not.toBe("failed");
    expect(compensate).not.toHaveBeenCalled();
  });

  it.each([
    ...malformedEnvelopeCases,
    { label: "settled without a receipt", value: { kind: "settled" } },
    {
      label: "settled with a null receipt",
      value: { kind: "settled", receipt: null },
    },
    {
      label: "settled with extra fields",
      value: { kind: "settled", receipt, extra: true },
    },
  ])("holds malformed settlement result: $label", async ({ value }) => {
    const compensate = vi.fn<Host["compensate"]>();
    const result = await run(
      createHost({
        settle: async () => value as never,
        compensate,
      }),
    );

    expect(result).toMatchObject({
      kind: "saved-receipt-pending",
      source: "executed",
      output,
      uncertainty: { kind: "unknown", reason: expect.any(TypeError) },
    });
    expect(result.kind).not.toBe("completed");
    expect(compensate).not.toHaveBeenCalled();
  });

  it("holds an uncertain compensation after one callback", async () => {
    const failure = { kind: "failed", reason: "confirmed-no-effect" } as const;
    const compensate = vi.fn<Host["compensate"]>(async () => {
      throw new Error("compensation response unavailable");
    });
    const result = await run(
      createHost({ execute: async () => failure, compensate }),
    );

    expect(result).toMatchObject({
      kind: "pending",
      phase: "compensate",
      failedPhase: "execute",
      failure,
      uncertainty: { kind: "unknown" },
    });
    expect(compensate).toHaveBeenCalledOnce();
  });

  it.each([
    ...malformedEnvelopeCases,
    {
      label: "a compensated result with extra fields",
      value: { kind: "compensated", extra: true },
    },
  ])("holds malformed compensation result: $label", async ({ value }) => {
    const failure = { kind: "failed", reason: "confirmed-no-effect" } as const;
    const persist = vi.fn<Host["persist"]>();
    const settle = vi.fn<Host["settle"]>();
    const compensate = vi.fn<Host["compensate"]>(
      async () => value as never,
    );
    const result = await run(
      createHost({
        execute: async () => failure,
        persist,
        settle,
        compensate,
      }),
    );

    expect(result).toMatchObject({
      kind: "pending",
      phase: "compensate",
      failedPhase: "execute",
      failure,
      uncertainty: { kind: "unknown", reason: expect.any(TypeError) },
    });
    expect(compensate).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("accepts present opaque falsy claim, output, and receipt values", async () => {
    type FalsyHost = CommerceHost<string, false, 0, "", string>;
    const callbacks: string[] = [];
    const host: FalsyHost = {
      claim: async () => {
        callbacks.push("claim");
        return { kind: "acquired", claim: false };
      },
      execute: async () => {
        callbacks.push("execute");
        return { kind: "succeeded", output: 0 };
      },
      persist: async () => {
        callbacks.push("persist");
        return { kind: "persisted" };
      },
      settle: async () => {
        callbacks.push("settle");
        return { kind: "settled", receipt: "" };
      },
      compensate: async () => {
        callbacks.push("compensate");
        return { kind: "compensated" };
      },
    };

    await expect(runCommerceOperation({ request: "", host })).resolves.toEqual({
      kind: "completed",
      source: "executed",
      output: 0,
      receipt: "",
    });
    expect(callbacks).toEqual(["claim", "execute", "persist", "settle"]);
  });
});
