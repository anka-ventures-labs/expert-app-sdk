import { describe, expect, it, vi } from "vitest";

import { createDemo, demoScope } from "../src/index.js";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sharedEntry = {
  entry_id: uuid(10),
  content: "Recently started learning a language.",
  category: "life_event",
  sensitivity: "normal",
  source: { specialist: "demo-coach", kind: "user_stated", date: "2026-11-12" },
  grant_version: 1,
};

function turn(
  id: number,
  entries: readonly unknown[] = [],
  authenticated = true,
) {
  return new Request("https://example.invalid/turn", {
    method: "POST",
    headers: {
      "Atum-Protocol-Version": "0",
      "X-Synthetic-Test": authenticated ? "accepted" : "denied",
    },
    body: JSON.stringify({
      profile: "atum.turn-memory/1",
      subject: {
        installation_id: uuid(1),
        subject_id: "ps_demo_subject",
        locale: "en",
        display_name: "Example user",
      },
      turn_id: uuid(id),
      conversation_id: uuid(2),
      message: { text: "I like puzzles." },
      context: {
        channel: "atum",
        client: "web",
        memory: {
          state: entries.length ? "supplied" : "not_supplied",
          context_id: uuid(id + 100),
          entries,
        },
      },
    }),
  });
}

describe("Atum specialist composition", () => {
  it("authenticates, protocol-parses, enforces app consent, and replays a saved reply", async () => {
    const demo = await createDemo();
    expect((await demo.post(turn(3, [sharedEntry], false))).status).toBe(401);
    const invalid = await demo.post(
      turn(3, [{ ...sharedEntry, category: "health" }]),
    );
    expect(invalid.status).toBe(400);
    const duplicate = await demo.post(turn(3, [sharedEntry, sharedEntry]));
    expect(duplicate.status).toBe(400);
    expect(await (await demo.post(turn(3, [sharedEntry]))).text()).toContain(
      "consent_required",
    );
    expect(demo.contextSeen).toEqual([]);
    await demo.record("core-grant", "answer", "grant");
    expect(await (await demo.post(turn(3, [sharedEntry]))).text()).toContain(
      "Here is your answer.",
    );
    expect(JSON.parse(demo.contextSeen[0]!.split("\n")[2]!)).toEqual([
      {
        content: sharedEntry.content,
        category: "life_event",
        sensitivity: "normal",
        attributedTo: "demo-coach",
        sourceKind: "user_stated",
        sourceDate: "2026-11-12",
      },
    ]);
    expect(await (await demo.post(turn(3, [sharedEntry]))).text()).toContain(
      "Here is your answer.",
    );
    expect(demo.contextSeen).toHaveLength(1);
  });

  it("extracts only committed user text and stops using local memory after withdrawal", async () => {
    const demo = await createDemo();
    await demo.record("core-grant", "answer", "grant");
    await demo.record("memory-grant", "memory", "grant");
    expect(await demo.memory.admitExtraction(demoScope, uuid(3))).toEqual({
      kind: "inadmissible",
    });
    expect(await (await demo.post(turn(3))).text()).toContain(
      "Here is your answer.",
    );
    const admitted = await demo.memory.admitExtraction(demoScope, uuid(3));
    if (admitted.kind !== "admitted")
      throw new Error("Expected committed exchange.");
    expect(admitted.messages).toEqual([
      { id: "user", origin: "user_text", text: "I like puzzles." },
    ]);
    const proposal = {
      id: "note",
      slot: "hobby",
      content: "likes puzzles",
      messageId: "user",
      evidenceQuote: "I like puzzles",
    };
    expect(
      await demo.memory.write(
        demoScope,
        uuid(3),
        admitted.checkpoint,
        proposal,
      ),
    ).toMatchObject({ kind: "saved" });
    expect(await (await demo.post(turn(4))).text()).toContain(
      "I have a saved preference",
    );
    expect(await demo.record("stop", "memory", "withdraw")).toMatchObject({
      kind: "recorded",
      effects: ["stop_memory", "cancel_queued_work"],
    });
    expect(
      await demo.memory.write(
        demoScope,
        uuid(3),
        admitted.checkpoint,
        proposal,
      ),
    ).toEqual({ kind: "denied" });
    expect(await (await demo.post(turn(5))).text()).toContain(
      "Here is your answer.",
    );
    expect(
      demo.contextSeen.every((context) => context.split("\n")[2] === "[]"),
    ).toBe(true);
  });

  it("keeps a turn committed during withdrawal out of extraction after a new grant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const demo = await createDemo();
      await demo.record("core-grant", "answer", "grant");
      await demo.record("memory-grant", "memory", "grant");
      await demo.record("withdrawal", "memory", "withdraw");
      expect(await (await demo.post(turn(3))).text()).toContain(
        "Here is your answer.",
      );
      vi.setSystemTime(new Date("2026-01-01T00:00:01Z"));
      await demo.record("new-grant", "memory", "grant");
      expect(await demo.memory.admitExtraction(demoScope, uuid(3))).toEqual({
        kind: "inadmissible",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("erases notes on request, preserves chat replay and fences old extraction", async () => {
    const demo = await createDemo();
    const budget = { maxNotes: 2, maxContentBytes: 100 };
    const exchangeId = uuid(3);
    const proposal = {
      id: "note",
      slot: "hobby",
      content: "likes puzzles",
      messageId: "user",
      evidenceQuote: "I like puzzles",
    };
    await demo.record("core-grant", "answer", "grant");
    await demo.record("memory-grant", "memory", "grant");
    await (await demo.post(turn(3))).text();
    const admitted = await demo.memory.admitExtraction(demoScope, exchangeId);
    if (admitted.kind !== "admitted") throw new Error("Expected admission.");
    expect(
      await demo.memory.write(
        demoScope,
        exchangeId,
        admitted.checkpoint,
        proposal,
      ),
    ).toMatchObject({ kind: "saved" });

    await demo.memory.eraseMemory(demoScope);
    expect(
      await demo.memory.write(
        demoScope,
        exchangeId,
        admitted.checkpoint,
        proposal,
      ),
    ).toEqual({ kind: "skipped", reason: "inadmissible" });
    expect(await demo.memory.admitExtraction(demoScope, exchangeId)).toEqual({
      kind: "inadmissible",
    });
    expect(await demo.memory.read(demoScope, budget)).toEqual({
      kind: "selected",
      notes: [],
    });
    expect(await (await demo.post(turn(3))).text()).toContain(
      "Here is your answer.",
    );

    await (await demo.post(turn(4))).text();
    const next = await demo.memory.admitExtraction(demoScope, uuid(4));
    if (next.kind !== "admitted") throw new Error("Expected new admission.");
    expect(
      await demo.memory.write(demoScope, uuid(4), next.checkpoint, proposal),
    ).toMatchObject({ kind: "saved" });
    await demo.record("withdrawal", "memory", "withdraw");
    await demo.record("new-grant", "memory", "grant");
    expect(await demo.memory.read(demoScope, budget)).toMatchObject({
      notes: [{ id: "note" }],
    });
    await demo.record("withdrawal-again", "memory", "withdraw");
    await demo.memory.eraseMemory(demoScope);
    await demo.memory.eraseMemory(demoScope);
    await demo.record("final-grant", "memory", "grant");
    expect(await demo.memory.read(demoScope, budget)).toEqual({
      kind: "selected",
      notes: [],
    });
  });

  it("serializes queued writes behind an overlapping withdrawal", async () => {
    const demo = await createDemo();
    await demo.record("core-grant", "answer", "grant");
    await demo.record("memory-grant", "memory", "grant");
    await (await demo.post(turn(3))).text();
    const admitted = await demo.memory.admitExtraction(demoScope, uuid(3));
    if (admitted.kind !== "admitted")
      throw new Error("Expected committed exchange.");
    const proposal = {
      id: "note",
      slot: "hobby",
      content: "likes puzzles",
      messageId: "user",
      evidenceQuote: "I like puzzles",
    };
    const [withdrawal, write] = await Promise.all([
      demo.record("withdrawal", "memory", "withdraw"),
      demo.memory.write(demoScope, uuid(3), admitted.checkpoint, proposal),
    ]);
    expect(withdrawal.kind).toBe("recorded");
    expect(write).toEqual({ kind: "denied" });
    await demo.record("new-grant", "memory", "grant");
    expect(
      await demo.memory.read(demoScope, { maxNotes: 1, maxContentBytes: 100 }),
    ).toEqual({ kind: "selected", notes: [] });
  });
});
