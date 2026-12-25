import { describe, expect, it, vi } from "vitest";
import { createExpertRuntime } from "@anka-ventures/expert-runtime";

import {
  captureConsent,
  checkPurposeConsent,
  decideConsent,
  definePurposes,
  digestNotice,
  recheckConsent,
  recordConsent,
  requireConsent,
} from "../src/index.js";
import type {
  ConsentChange,
  ConsentReceipt,
  ConsentStorage,
  WithdrawalEffect,
} from "../src/index.js";

const core = { version: "1", digest: "a".repeat(64) };
const optional = { version: "1", digest: "b".repeat(64) };
type Purpose = "core" | "memory";
const registry = (notice = core) =>
  definePurposes<Purpose>({
    core: { kind: "required", notice },
    memory: {
      kind: "optional",
      notice: optional,
      onWithdrawal: ["stop_memory", "cancel_queued_work"],
    },
  });
const scope = { appId: "app", accountId: "account" };
const change = (
  id: string,
  purpose: Purpose,
  action: ConsentChange<Purpose>["action"] = "grant",
  notice = registry()[purpose].notice,
): ConsentChange<Purpose> => ({
  id,
  purpose,
  action,
  notice,
  surface: "web",
  evidence: { kind: "explicit_action", reference: "synthetic-action" },
});

function fixture() {
  const receipts: ConsentReceipt<Purpose>[] = [];
  const outbox: WithdrawalEffect[] = [];
  const reader = {
    latest: () =>
      new Map(receipts.map((receipt) => [receipt.purpose, receipt])),
  };
  const storage: ConsentStorage<Purpose> = {
    async transact(_scope, work) {
      return work({
        ...reader,
        findReceipt: (id) => receipts.find((receipt) => receipt.id === id),
        append: (receipt, effects) => {
          receipts.push(receipt);
          outbox.push(...effects);
        },
      });
    },
  };
  return { receipts, outbox, reader, storage };
}

describe("consent", () => {
  it("reads current purpose kinds from a shallow-frozen host registry", async () => {
    const { reader, storage } = fixture();
    const reg = registry();
    await recordConsent(storage, reg, scope, change("1", "core"));
    await recordConsent(storage, reg, scope, change("2", "memory"));
    const extra: { kind: "optional" | "required"; notice: typeof core } = { kind: "optional", notice: core };
    const host = Object.freeze({ ...reg, extra });
    expect(decideConsent(host, "memory", reader.latest()).state).toBe("current");
    extra.kind = "required";
    expect(decideConsent(host, "memory", reader.latest()).state).toBe("paused");
  });

  it("rejects invalid consent changes through the promise without opening a transaction", async () => {
    const { storage } = fixture();
    const transact = vi.spyOn(storage, "transact");
    const result = recordConsent(
      storage,
      registry(),
      scope,
      change(" ", "core"),
    );
    await expect(result).rejects.toThrow(TypeError);
    expect(transact).not.toHaveBeenCalled();
  });

  it("hashes exact notice bytes and validates registry metadata", async () => {
    expect(await digestNotice("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await digestNotice("abc\n")).not.toBe(await digestNotice("abc"));
    expect(() =>
      definePurposes({ memory: { kind: "optional", notice: optional } }),
    ).toThrow();
    expect(() => registry({ ...core, digest: "bad" })).toThrow();
    expect(Object.isFrozen(registry().core.notice)).toBe(true);
  });

  it("decides current, none, outdated, paused and withdrawn from ledger order", async () => {
    const { reader, storage } = fixture();
    const reg = registry();
    expect(decideConsent(reg, "core", reader.latest())).toEqual({
      state: "none",
    });
    await recordConsent(storage, reg, scope, change("1", "core"));
    await recordConsent(storage, reg, scope, change("2", "memory"));
    expect(decideConsent(reg, "memory", reader.latest())).toEqual({
      state: "current",
      receiptId: "2",
    });
    for (const notice of [
      { ...core, version: "2" },
      { ...core, digest: "c".repeat(64) },
    ]) {
      expect(
        decideConsent(registry(notice), "core", reader.latest()),
      ).toMatchObject({ state: "outdated" });
      expect(
        decideConsent(registry(notice), "memory", reader.latest()),
      ).toMatchObject({ state: "paused" });
    }
    await recordConsent(storage, reg, scope, change("3", "memory", "withdraw"));
    expect(await checkPurposeConsent(reader, reg, "memory")).toMatchObject({
      state: "withdrawn",
    });
  });

  it("checks shown notices and appends receipt plus effect intents exactly once", async () => {
    const { storage, receipts, outbox } = fixture();
    const reg = registry();
    expect(
      await recordConsent(storage, reg, scope, change("early", "memory")),
    ).toEqual({ kind: "rejected", reason: "required_consent" });
    expect(
      await recordConsent(
        storage,
        registry({ ...core, version: "2" }),
        scope,
        change("old", "core"),
      ),
    ).toEqual({ kind: "rejected", reason: "notice_changed" });
    await recordConsent(storage, reg, scope, change("1", "core"));
    await recordConsent(storage, reg, scope, change("2", "memory"));
    const withdraw = change("3", "memory", "withdraw", {
      ...optional,
      version: "old",
    });
    const result = await recordConsent(
      storage,
      reg,
      scope,
      withdraw,
      () => new Date("2026-01-01"),
    );
    expect(result).toEqual({
      kind: "recorded",
      receipt: { ...withdraw, scope, recordedAt: "2026-01-01T00:00:00.000Z" },
      effects: ["stop_memory", "cancel_queued_work"],
    });
    expect(await recordConsent(storage, reg, scope, withdraw)).toMatchObject({
      kind: "replayed",
    });
    expect(
      await recordConsent(storage, reg, scope, {
        ...withdraw,
        surface: "other",
      }),
    ).toEqual({ kind: "rejected", reason: "idempotency_conflict" });
    expect(receipts).toHaveLength(3);
    expect(outbox).toEqual(["stop_memory", "cancel_queued_work"]);
  });

  it("gates runtime entry and fails closed when consent storage fails", async () => {
    const { reader, storage } = fixture();
    const reg = registry();
    const runtime = createExpertRuntime({
      skills: [{ id: "answer" }],
      onUsage: () => {},
    });
    const writer = vi.fn(() => ({
      textStream: (async function* () {
        yield "answer";
      })(),
      usage: Promise.resolve(1),
    }));
    const run = () =>
      runtime.run({
        skillId: "answer",
        scope: { ...scope, kind: "ordinary-private", conversationId: "thread" },
        writer,
      }).completed;
    await expect(requireConsent(reader, reg, run)).rejects.toMatchObject({
      code: "consent_required",
    });
    await expect(
      requireConsent<Purpose, unknown>(
        {
          latest: () => Promise.reject(new Error("unavailable")),
        },
        reg,
        run,
      ),
    ).rejects.toThrow("unavailable");
    expect(writer).not.toHaveBeenCalled();
    await recordConsent(storage, reg, scope, change("1", "core"));
    await expect(requireConsent(reader, reg, run)).resolves.toMatchObject({
      text: "answer",
    });
    expect(writer).toHaveBeenCalledOnce();
  });

  it.each(["core", "memory"] as const)(
    "fences work after %s is withdrawn and granted again",
    async (purpose) => {
      const { reader, storage } = fixture();
      const reg = registry();
      await recordConsent(storage, reg, scope, change("1", "core"));
      await recordConsent(storage, reg, scope, change("2", "memory"));
      const checkpoint = (await captureConsent(reader, reg, "memory"))!;
      expect(await recheckConsent(reader, reg, checkpoint)).toBe(true);
      await recordConsent(
        storage,
        reg,
        scope,
        change("3", purpose, "withdraw"),
      );
      expect(await recheckConsent(reader, reg, checkpoint)).toBe(false);
      await recordConsent(storage, reg, scope, change("4", purpose));
      expect(await checkPurposeConsent(reader, reg, "memory")).toMatchObject({
        state: "current",
      });
      expect(await recheckConsent(reader, reg, checkpoint)).toBe(false);
    },
  );

  it("uses the latest applicable grant time and revalidates it on recheck", async () => {
    const { reader, storage } = fixture();
    const reg = registry();
    const date = (day: number) => () => new Date(Date.UTC(2026, 0, day));
    await recordConsent(storage, reg, scope, change("1", "core"), date(1));
    await recordConsent(storage, reg, scope, change("2", "memory"), date(2));
    await recordConsent(
      storage,
      reg,
      scope,
      change("3", "core", "withdraw"),
      date(3),
    );
    await recordConsent(storage, reg, scope, change("4", "core"), date(4));
    const checkpoint = (await captureConsent(reader, reg, "memory"))!;
    expect(checkpoint.effectiveAt).toBe("2026-01-04T00:00:00.000Z");
    expect(await recheckConsent(reader, reg, checkpoint)).toBe(true);
    expect(
      await recheckConsent(reader, reg, {
        ...checkpoint,
        effectiveAt: "2026-01-02T00:00:00.000Z",
      }),
    ).toBe(false);
  });
});
