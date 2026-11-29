import { describe, expect, it, vi } from "vitest";
import { definePurposes } from "@anka-ventures/expert-consent";
import type { ConsentReceipt } from "@anka-ventures/expert-consent";

import { createLocalMemory, selectMemory } from "../src/index.js";
import type {
  ExchangeMessage,
  LocalMemoryNote,
  LocalMemoryTransaction,
  MemoryExchange,
} from "../src/index.js";

type Purpose = "core" | "memory";
const scope = { appId: "app", accountId: "account" };
const notice = { version: "1", digest: "a".repeat(64) };
const registry = definePurposes<Purpose>({
  core: { kind: "required", notice },
  memory: { kind: "optional", notice },
});
const budget = { maxNotes: 4, maxContentBytes: 100 };
const exchange = (
  n: number,
  text: string,
  origin: ExchangeMessage["origin"] = "user_text",
  state: MemoryExchange["state"] = "committed",
): MemoryExchange => ({
  id: String(n),
  state,
  committedAt: new Date(n * 1000).toISOString(),
  commitOrder: n,
  messages: [{ id: "m", origin, text }],
});
const proposal = (id: string, content: string, contradicts?: string) => ({
  id,
  slot: "preference",
  content,
  messageId: "m",
  evidenceQuote: content,
  ...(contradicts === undefined ? {} : { contradicts }),
});

function fixture() {
  const receipts = new Map<Purpose, ConsentReceipt<Purpose>>();
  const setConsent = (
    purpose: Purpose,
    id: string,
    action: "grant" | "withdraw" = "grant",
  ) => {
    receipts.set(purpose, {
      id,
      purpose,
      action,
      notice,
      scope,
      recordedAt: "2026-01-01",
      surface: "test",
      evidence: { kind: "explicit_action", reference: id },
    });
  };
  setConsent("core", "core-1");
  setConsent("memory", "memory-1");

  const exchanges = new Map<string, MemoryExchange>();
  const notes = new Map<string, LocalMemoryNote>();
  let inside = false;
  const assertTransaction = () => expect(inside).toBe(true);
  const tx: LocalMemoryTransaction<Purpose> = {
    latest: () => {
      assertTransaction();
      return receipts;
    },
    loadExchange: vi.fn((id) => {
      assertTransaction();
      return exchanges.get(id);
    }),
    listSlot: (slot) =>
      [...notes.values()].filter((note) => note.slot === slot),
    findNote: (id) => notes.get(id),
    listCandidates: vi.fn(() => {
      assertTransaction();
      return [...notes.values()];
    }),
    apply: vi.fn(({ insert, invalidateId }) => {
      assertTransaction();
      if (invalidateId)
        notes.set(invalidateId, {
          ...notes.get(invalidateId)!,
          invalidation: {
            invalidAt: insert.provenance.committedAt,
            replacedBy: insert.id,
          },
        });
      notes.set(insert.id, insert);
    }),
  };
  const memory = createLocalMemory({
    registry,
    purpose: "memory",
    storage: {
      async transact(resolvedScope, work) {
        expect(resolvedScope).toEqual(scope);
        inside = true;
        try {
          return await work(tx);
        } finally {
          inside = false;
        }
      },
    },
  });
  return {
    memory,
    tx,
    notes,
    setConsent,
    async admit(item: MemoryExchange) {
      exchanges.set(item.id, item);
      return memory.admitExtraction(scope, item.id);
    },
    async write(item: MemoryExchange, candidate: ReturnType<typeof proposal>) {
      exchanges.set(item.id, item);
      const admitted = await memory.admitExtraction(scope, item.id);
      if (admitted.kind !== "admitted")
        throw new Error("Expected admitted fixture.");
      return memory.write(scope, item.id, admitted.checkpoint, candidate);
    },
  };
}

describe("local memory", () => {
  it.each(["assistant", "tool", "forwarded", "derived"] as const)(
    "never admits %s evidence",
    async (origin) => {
      const { admit } = fixture();
      expect(await admit(exchange(1, "Text", origin))).toEqual({
        kind: "inadmissible",
      });
    },
  );

  it("ignores uncommitted exchanges and revalidates scoped message and supporting quote on write", async () => {
    const { admit, write, notes } = fixture();
    expect(await admit(exchange(1, "Tea", "user_text", "pending"))).toEqual({
      kind: "inadmissible",
    });
    expect(await admit(exchange(2, "Tea", "user_text", "failed"))).toEqual({
      kind: "inadmissible",
    });
    expect(await admit(exchange(3, "  "))).toEqual({ kind: "inadmissible" });
    const item = exchange(4, "I prefer tea.");
    const mixed = {
      ...item,
      messages: [
        ...item.messages,
        { id: "a", origin: "assistant" as const, text: "coffee" },
      ],
    };
    expect(await admit(mixed)).toMatchObject({
      kind: "admitted",
      messages: item.messages,
    });
    expect(
      await write(mixed, { ...proposal("x", "coffee"), messageId: "a" }),
    ).toEqual({ kind: "skipped", reason: "inadmissible" });
    expect(await write(mixed, proposal("x", "coffee"))).toEqual({
      kind: "skipped",
      reason: "inadmissible",
    });
    expect(notes.size).toBe(0);
  });

  it("deduplicates, detects conflicting key reuse and preserves the invalidated note", async () => {
    const { write, notes, memory } = fixture();
    const first = exchange(1, "cafe\u0301 and tea");
    expect(await write(first, proposal("original", "café"))).toMatchObject({
      kind: "saved",
    });
    expect(await write(first, proposal("original", "tea"))).toEqual({
      kind: "skipped",
      reason: "idempotency_conflict",
    });
    expect(
      await write(exchange(2, "I prefer café"), proposal("same", " café ")),
    ).toEqual({ kind: "duplicate" });
    expect(await write(exchange(3, "tea"), proposal("guess", "tea"))).toEqual({
      kind: "skipped",
      reason: "conflict",
    });
    const next = exchange(4, "tea");
    expect(
      await write(next, proposal("updated", "tea", "original")),
    ).toMatchObject({ kind: "saved" });
    expect(notes.get("original")).toMatchObject({
      content: "café",
      provenance: { exchangeId: "1", messageId: "m", origin: "user_text" },
      invalidation: { invalidAt: next.committedAt, replacedBy: "updated" },
    });
    expect(await write(first, proposal("original", "café"))).toEqual({
      kind: "duplicate",
    });
    expect(
      await write(exchange(3, "café"), proposal("late", "café", "updated")),
    ).toEqual({ kind: "skipped", reason: "stale" });
    expect(await memory.read(scope, budget)).toMatchObject({
      kind: "selected",
      notes: [{ id: "updated" }],
    });
  });

  it("takes corrections from trusted ingress and protects them against later extraction", async () => {
    const { write } = fixture();
    await write(exchange(1, "tea"), proposal("original", "tea"));
    expect(
      await write(
        exchange(2, "tea", "user_correction"),
        proposal("confirmed", "tea"),
      ),
    ).toMatchObject({
      kind: "saved",
      note: { provenance: { origin: "user_correction" } },
    });
    expect(
      await write(
        exchange(3, "coffee"),
        proposal("extracted", "coffee", "confirmed"),
      ),
    ).toEqual({ kind: "skipped", reason: "protected_correction" });
    expect(
      await write(
        exchange(4, "coffee", "user_correction"),
        proposal("corrected", "coffee", "confirmed"),
      ),
    ).toMatchObject({ kind: "saved", note: { content: "coffee" } });
  });

  it("checks consent before host reads and rejects an admitted write after withdrawal or re-grant", async () => {
    const { admit, memory, setConsent, tx } = fixture();
    const item = exchange(1, "tea");
    const admitted = await admit(item);
    if (admitted.kind !== "admitted") throw new Error("Expected admission.");
    setConsent("memory", "withdrawal", "withdraw");
    expect(await memory.read(scope, budget)).toEqual({ kind: "denied" });
    expect(await admit(item)).toEqual({ kind: "denied" });
    expect(
      await memory.write(
        scope,
        item.id,
        admitted.checkpoint,
        proposal("1", "tea"),
      ),
    ).toEqual({ kind: "denied" });
    setConsent("memory", "memory-2");
    expect(
      await memory.write(
        scope,
        item.id,
        admitted.checkpoint,
        proposal("1", "tea"),
      ),
    ).toEqual({ kind: "denied" });
    expect(tx.listCandidates).not.toHaveBeenCalled();
    expect(tx.loadExchange).toHaveBeenCalledOnce();
    expect(tx.apply).not.toHaveBeenCalled();
  });

  it("limits results by rank, active slots, count and UTF-8 bytes", () => {
    const note = (
      slot: string,
      content: string,
      invalid = false,
    ): LocalMemoryNote => ({
      id: slot + content,
      slot,
      content,
      provenance: {
        exchangeId: "x",
        messageId: "m",
        origin: "user_text",
        commitOrder: 1,
        committedAt: "2026-01-01",
      },
      ...(invalid
        ? { invalidation: { invalidAt: "2026-01-02", replacedBy: "next" } }
        : {}),
    });
    const ranked = [
      note("a", "x", true),
      note("b", "🧩"),
      note("c", "é"),
      note("c", "x"),
      note("d", "a"),
      note("e", "b"),
    ];
    expect(
      selectMemory(ranked, { maxNotes: 2, maxContentBytes: 3 }).map(
        ({ content }) => content,
      ),
    ).toEqual(["é", "a"]);
    expect(selectMemory(ranked, { maxNotes: 0, maxContentBytes: 30 })).toEqual(
      [],
    );
    expect(() =>
      selectMemory(ranked, { maxNotes: 2, maxContentBytes: -1 }),
    ).toThrow();
  });
});
