import { describe, expect, it, vi } from "vitest";
import {
  createAppActionExecutor,
  createMemoryPendingActionStore,
  type ActionDecisionInput,
  type ActionTurn,
  type AppActionExecutorOptions,
  type PendingActionStore,
} from "../src/actions.js";
import { ORIGIN, REPORT_ID, auditLog, clock, handlers, registry, turn, type Host } from "./support/registry.js";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl";

function setup(options: Partial<AppActionExecutorOptions<Host>> = {}) {
  const time = clock();
  const h = handlers();
  const log = auditLog();
  const store = options.pendingStore ?? createMemoryPendingActionStore({ now: time.now });
  const executor = createAppActionExecutor({
    capabilities: registry(h),
    origin: ORIGIN,
    now: time.now,
    onEvent: log.onEvent,
    ...options,
    pendingStore: store,
  });
  const propose = async (at: ActionTurn<Host>, value = 5) => {
    const session = executor.forTurn(at);
    const result = await session.execute("record_figure", { value });
    const receipt = session.receipts[0];
    const confirmation = receipt?.confirmation;
    const ref = confirmation?.code === undefined
      ? { id: confirmation?.confirmationId ?? "" }
      : { code: confirmation.code };
    return { session, result, receipt, ref };
  };
  return { time, h, log, store, executor, propose, types: () => log.events.map((event) => event.type) };
}
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("construction", () => {
  const base = { capabilities: registry(), origin: ORIGIN, pendingStore: createMemoryPendingActionStore() };
  it("rejects unsafe configuration", () => {
    expect(() => createAppActionExecutor(base)).not.toThrow();
    expect(() => createAppActionExecutor({ capabilities: registry(), origin: ORIGIN })).toThrow(/pendingStore/);
    expect(() => createAppActionExecutor({ ...base, origin: `${ORIGIN}/` })).toThrow(/origin/);
    expect(() => createAppActionExecutor({ ...base, reservedToolNames: ["save_note"] })).toThrow(/save_note/);
    expect(() => createAppActionExecutor({ ...base, reservedToolNames: ["open_app_screen"] })).toThrow(/open_app_screen/);
    expect(() => createAppActionExecutor({ ...base, maxCallsPerTurn: 0 })).toThrow(/maxCallsPerTurn/);
  });
  it("rejects an incomplete turn", () => {
    const executor = createAppActionExecutor(base);
    expect(() => executor.forTurn(turn({ turnId: "" }))).toThrow(TypeError);
    expect(() => executor.forTurn(turn({ bindingRevision: "" }))).toThrow(TypeError);
    expect(() => executor.forTurn(turn({ authorize: undefined as never }))).toThrow(TypeError);
    expect(() => executor.forTurn(turn({ scope: { kind: "shared" } as never }))).toThrow(TypeError);
  });
});

describe("execute_now", () => {
  it("runs the handler once and returns the server's summary", async () => {
    const { executor, h, types } = setup();
    const at = turn();
    const session = executor.forTurn(at);
    const result = await session.execute("save_note", { text: "xin chào" }, { toolCallId: "call-1" });
    expect(result).toEqual({
      status: "executed",
      summary: "Note saved.",
      link: { label: "Vault", url: `${ORIGIN}/kho-ho-so` },
      instruction: expect.stringMatching(/^Done/),
    });
    expect(session.receipts).toEqual([
      expect.objectContaining({ actionId: "save_note", policy: "execute_now", status: "executed", replayed: false }),
    ]);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(at.host.writes[0]?.key).toBe(session.receipts[0]?.idempotencyKey);
    expect(types()).toEqual(["executed"]);
  });

  it("gives the same durable key for the same turn after a restart, and another for any other scope", async () => {
    const key = async (overrides: Partial<ActionTurn<Host>>) => {
      const at = turn({ turnId: "stable", ...overrides });
      await setup().executor.forTurn(at).execute("save_note", { text: "a" });
      return at.host.writes[0]?.key;
    };
    const scope = turn().scope;
    const base = await key({});
    expect(base).toMatch(/^act_[0-9a-f]{64}$/);
    expect(await key({})).toBe(base);
    const others = await Promise.all([
      key({ turnId: "other" }),
      key({ channel: "atum_panel" }),
      key({ bindingRevision: "binding-2" }),
      key({ scope: { ...scope, appId: "app-2" } }),
      key({ scope: { ...scope, accountId: "account-2" } }),
      key({ scope: { ...scope, conversationId: "conversation-2" } }),
      // The tuple is encoded, so moving a separator between fields changes the key.
      key({ scope: { ...scope, accountId: 'account-1","conversation' } }),
    ]);
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });

  it("coalesces identical parallel calls and refuses a second distinct change", async () => {
    const { executor, h } = setup();
    const session = executor.forTurn(turn());
    const [first, second, other] = await Promise.all([
      session.execute("save_note", { text: "a" }),
      session.execute("save_note", '{"text":"a"}'),
      session.execute("save_note", { text: "b" }),
    ]);
    expect(second).toBe(first);
    expect(other.status).toBe("refused");
    expect((await session.execute("record_figure", { value: 1 })).status).toBe("refused");
    expect((await session.execute("lookup_company", { tax_number: "0100000000" })).status).toBe("executed");
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it("does not let an unrelated read release the turn's mutation slot", async () => {
    const { executor, h } = setup();
    const session = executor.forTurn(turn());
    await session.execute("save_note", { text: "one" });
    h.lookup.mockResolvedValueOnce({ status: "needs_input", message: "More?", missing: [] });
    await session.execute("lookup_company", { tax_number: "123" });
    expect((await session.execute("save_note", { text: "two" })).status).toBe("refused");
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it("lets a corrected call through after needs_input", async () => {
    const { executor, h } = setup();
    h.save.mockResolvedValueOnce({ status: "needs_input", message: { vi: "Ghi gì?", en: "What should it say?" }, missing: ["text"] });
    const session = executor.forTurn(turn());
    expect(await session.execute("save_note", { text: "?" })).toMatchObject({ status: "needs_input", summary: "What should it say?" });
    expect((await session.execute("save_note", { text: "milk" })).status).toBe("executed");
  });

  it("rejects unknown, filtered and shared-room calls without running code", async () => {
    const { executor, h } = setup();
    expect((await executor.forTurn(turn()).execute("delete_everything", {})).status).toBe("not_available");
    expect((await executor.forTurn(turn()).execute("constructor", {})).status).toBe("not_available");
    expect((await executor.forTurn(turn({ commerceFree: true })).execute("buy_plan", {})).status).toBe("not_available");
    const shared = executor.forTurn(turn({ shared: true }));
    expect(shared.tools).toEqual([]);
    for (const name of ["save_note", "open_app_screen"]) {
      expect((await shared.execute(name, { text: "a" })).status).toBe("not_available");
    }
    expect(shared.chips()).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
  });

  it("rejects invalid input with stable codes and never repeats a value", async () => {
    const { executor, h } = setup();
    const session = executor.forTurn(turn());
    const result = await session.execute("save_note", { text: "a", policy: "execute_now", [JWT]: 1 });
    expect(result).toMatchObject({ status: "invalid_input", errors: ["input:unexpected_field"] });
    expect(JSON.stringify(result)).not.toContain(JWT);
    expect((await session.execute("save_note", "{")).errors).toEqual(["input:malformed_json"]);
    expect(h.save).not.toHaveBeenCalled();
    expect(session.receipts).toEqual([]);
  });

  it("caps calls per turn", async () => {
    const { executor, h } = setup({ maxCallsPerTurn: 2 });
    const session = executor.forTurn(turn());
    for (const number of ["001", "002", "003"]) await session.execute("lookup_company", { tax_number: number });
    expect(h.lookup).toHaveBeenCalledTimes(2);
    const other = setup().executor.forTurn(turn());
    const results = await Promise.all(Array.from({ length: 9 }, (_, n) => other.execute("lookup_company", { tax_number: `00${n}` })));
    expect(results.map((result) => result.status)).toEqual([...Array<string>(8).fill("executed"), "refused"]);
  });

  it.each([
    ["false", () => false],
    ["a truthy non-boolean", () => "yes" as never],
    ["a throw", () => { throw new Error("db down"); }],
  ])("denies when authorize gives %s", async (_name, authorize) => {
    const { executor, h, log } = setup();
    const result = await executor.forTurn(turn({ authorize })).execute("save_note", { text: "a" });
    expect(result.status).toBe("refused");
    expect(JSON.stringify([result, log.events])).not.toContain("db down");
    expect(h.save).not.toHaveBeenCalled();
  });

  it("treats a throw during a write as uncertain and does not repeat it", async () => {
    const { executor, h, log } = setup();
    h.save.mockRejectedValueOnce(new Error(`insert failed for ${JWT}`));
    const session = executor.forTurn(turn());
    const result = await session.execute("save_note", { text: "a" });
    expect(result.status).toBe("uncertain");
    expect((await session.execute("save_note", { text: "a" })).status).toBe("uncertain");
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([result, session.receipts, log.events])).not.toMatch(/insert failed|eyJ/);
  });

  it("treats a throw during a read as a plain failure, and an unknown outcome of a write as uncertain", async () => {
    const { executor, h } = setup();
    h.lookup.mockRejectedValueOnce(new Error("x"));
    h.save.mockResolvedValueOnce({ status: "great" } as never);
    const session = executor.forTurn(turn());
    expect((await session.execute("lookup_company", { tax_number: "001" })).status).toBe("failed");
    expect((await session.execute("save_note", { text: "a" })).status).toBe("uncertain");
  });

  it("does not start a handler for an aborted turn", async () => {
    const { executor, h } = setup();
    const result = await executor.forTurn(turn({ signal: AbortSignal.abort() })).execute("save_note", { text: "a" });
    expect(result.status).toBe("failed");
    expect(h.save).not.toHaveBeenCalled();
  });

  it("is not affected by a failing audit sink", async () => {
    const { executor } = setup({ onEvent: () => { throw new Error("sink"); } });
    expect((await executor.forTurn(turn()).execute("save_note", { text: "a" })).status).toBe("executed");
  });
});

describe("credential leaks", () => {
  const leaks: [string, Record<string, unknown>][] = [
    ["a nested token", { data: { a: { b: [{ access_token: "abc" }] } } }],
    ["a JWT in a list", { data: { items: ["ok", JWT] } }],
    ["a signed purchase link", { data: { next: `${ORIGIN}/buy?t=9f8e7d6c5b4a` } }],
    ["a percent-encoded signed link", { data: { next: encodeURIComponent(encodeURIComponent(`${ORIGIN}/buy?t=9f8e7d6c5b4a`)) } }],
    ["a base64 link", { data: { next: btoa(`${ORIGIN}/buy?token=9f8e7d6c5b4a`) } }],
    ["a login link in the summary", { summary: `Open ${ORIGIN}/login/abc123` }],
    ["a bearer header in the summary", { summary: "Authorization: Bearer abcdef1234567890" }],
    ["a bot confirmation command", { summary: "Send: Xác nhận K7Q2M4F3W6T5R8Z9" }],
    ["a private key", { data: { pem: "-----BEGIN PRIVATE KEY-----" } }],
  ];
  it.each(leaks)("blocks %s, keeps the true status and writes once", async (_name, extra) => {
    const { executor, h, log } = setup();
    h.save.mockResolvedValueOnce({ status: "ok", summary: "Saved.", ...extra } as never);
    const session = executor.forTurn(turn());
    const result = await session.execute("save_note", { text: "a" });
    expect(result).toMatchObject({ status: "executed", summary: "The action was carried out." });
    expect(result.data).toBeUndefined();
    expect(log.events.map((event) => event.type)).toEqual(["leak_blocked", "executed"]);
    const seen = JSON.stringify([result, session.receipts, session.chips(), log.events]);
    expect(seen).not.toMatch(/eyJ|9f8e7d6c5b4a|abc123|abcdef1234567890|K7Q2M4F3W6T5R8Z9|PRIVATE KEY|access_token/);
    await session.execute("save_note", { text: "a" });
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it("blocks credentials in a valid field before running a handler", async () => {
    const { executor, h, types } = setup();
    const result = await executor.forTurn(turn()).execute("save_note", { text: JWT });
    expect(result.status).toBe("invalid_input");
    expect(h.save).not.toHaveBeenCalled();
    expect(types()).toEqual(["leak_blocked"]);
  });

  it("only projects data matching the declared public schema", async () => {
    const h = handlers();
    const base = registry(h);
    const { executor } = setup({ capabilities: { ...base, actions: base.actions.map((a) =>
      a.id !== "lookup_company" ? a : { ...a, publicData: {
        type: "object", additionalProperties: false, properties: { active: { type: "boolean" } },
      } }) } });
    const lookup = () => executor.forTurn(turn()).execute("lookup_company", { tax_number: "123" });
    expect((await lookup()).data).toBeUndefined();
    h.lookup.mockResolvedValueOnce({ status: "ok", summary: "Yes", data: { active: true } });
    expect((await lookup()).data).toEqual({ active: true });
    h.save.mockResolvedValueOnce({ status: "ok", summary: "OK", data: { note: "private" } });
    const session = executor.forTurn(turn());
    const result = await session.execute("save_note", { text: "private" });
    expect(JSON.stringify([result, session.receipts])).not.toContain("private");
  });

  it("drops data that is not bounded plain JSON but keeps the status", async () => {
    const { executor, h } = setup();
    for (const data of [{ big: "x".repeat(20_000) }, { at: new Date(0) }, { n: NaN }]) {
      h.lookup.mockResolvedValueOnce({ status: "ok", summary: "Found.", data } as never);
      const result = await executor.forTurn(turn()).execute("lookup_company", { tax_number: "001" });
      expect(result).toMatchObject({ status: "executed", summary: "Found." });
      expect(result.data).toBeUndefined();
    }
  });
});

describe("navigation and handoff", () => {
  it("returns a verified link and the walkthrough id", async () => {
    const { executor } = setup();
    const session = executor.forTurn(turn({ locale: "vi" }));
    expect(await session.execute("open_app_screen", { screen: "vault" })).toMatchObject({
      status: "executed", link: { label: "Kho hồ sơ", url: `${ORIGIN}/kho-ho-so` },
    });
    expect(session.receipts[0]).toMatchObject({ guideId: "vault-tour", actionId: "open_app_screen" });
    expect(session.chips()).toEqual([expect.objectContaining({ kind: "navigate", label: "Mở Kho hồ sơ" })]);
    expect((await session.execute("open_app_screen", { screen: "report", report: REPORT_ID })).status).toBe("executed");
  });

  it.each([
    [{ screen: "nowhere" }, "screen:enum"],
    [{ screen: "report" }, "report:required"],
    [{ screen: "report", report: "abc" }, "report:pattern"],
    [{ screen: "vault", report: REPORT_ID }, "params:unexpected_field"],
    [{ screen: "vault", url: "https://evil.test" }, "input:unexpected_field"],
  ])("rejects %j", async (input, error) => {
    const { executor } = setup();
    const session = executor.forTurn(turn());
    expect(await session.execute("open_app_screen", input)).toMatchObject({ status: "invalid_input", errors: [error] });
    expect(session.chips()).toEqual([]);
  });

  it("does not offer a screen that is hidden on this surface", async () => {
    const { executor } = setup();
    const result = await executor.forTurn(turn({ commerceFree: true })).execute("open_app_screen", { screen: "offers" });
    expect(result.status).toBe("invalid_input");
  });

  it("hands off with a plain link and calls no handler", async () => {
    const { executor, h, types } = setup();
    const session = executor.forTurn(turn());
    const result = await session.execute("buy_plan", { sku: "plus" });
    expect(result).toMatchObject({ status: "handoff", link: { url: `${ORIGIN}/goi-dich-vu` } });
    expect(result.instruction).toMatch(/not done/);
    expect(session.chips()).toEqual([expect.objectContaining({ kind: "handoff", commerce: true, tone: "primary" })]);
    expect((await session.execute("buy_plan", { sku: "plus", policy: "execute_now" })).status).toBe("invalid_input");
    expect([h.save, h.record, h.lookup].every((handler) => handler.mock.calls.length === 0)).toBe(true);
    expect(types()).toEqual(["handoff"]);
  });

  it("drops a handler's link to a screen outside the view", async () => {
    const { executor, h } = setup();
    h.save.mockResolvedValueOnce({ status: "ok", summary: "Saved.", screen: { id: "offers" } });
    h.lookup.mockResolvedValueOnce({ status: "refused", reason: "Needs a plan.", handoffScreen: "offers" });
    const session = executor.forTurn(turn({ commerceFree: true }));
    expect(await session.execute("save_note", { text: "a" })).toMatchObject({ status: "executed" });
    expect(await session.execute("lookup_company", { tax_number: "001" })).toMatchObject({ status: "refused" });
    expect(session.receipts.some((receipt) => receipt.link)).toBe(false);
  });
});

describe("confirm_first", () => {
  it("only proposes, and tells the model neither the id nor the code", async () => {
    for (const channel of ["web", "atum_panel", "atum_bot", "telegram", "zalo"] as const) {
      const { propose, h } = setup();
      const { result, receipt, session } = await propose(turn({ channel }));
      expect(h.record).not.toHaveBeenCalled();
      expect(receipt?.status).toBe("confirmation_required");
      expect(receipt?.confirmation?.confirmationId).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const isBot = ["atum_bot", "telegram", "zalo"].includes(channel);
      expect(receipt?.confirmation?.code === undefined).toBe(!isBot);
      expect(Object.keys(result).sort()).toEqual(["instruction", "status", "summary"]);
      const text = JSON.stringify([result, session.tools]);
      expect(text).not.toContain(receipt?.confirmation?.confirmationId);
      if (isBot) expect(text).not.toContain(receipt?.confirmation?.code);
    }
  });

  it("runs once on confirm, with the stored input, the pending id as key and the approved fingerprint", async () => {
    const { propose, executor, h, types } = setup();
    const at = turn();
    const { ref } = await propose(at, 42);
    const done = await executor.confirm({ ...at, ref });
    expect(done).toMatchObject({ status: "executed", summary: "Figure recorded.", replayed: false });
    expect(at.host.writes).toEqual([{ key: (ref as { id: string }).id, value: { value: 42 } }]);
    const again = await executor.confirm({ ...at, ref });
    expect(again).toMatchObject({ status: "executed", replayed: true });
    expect(await executor.cancel({ ...at, ref })).toMatchObject({ status: "executed", replayed: true });
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(types()).toEqual(["proposed", "confirmed", "executed"]);
  });

  it("runs at most one handler for racing decisions, and reports the truth to the loser", async () => {
    const { propose, executor, h } = setup();
    const at = turn();
    const { ref } = await propose(at);
    const gate = deferred<void>();
    h.record.mockImplementationOnce(async () => {
      await gate.promise;
      return { status: "ok", summary: "Recorded." };
    });
    const winner = executor.confirm({ ...at, ref });
    const losers = await Promise.all([executor.confirm({ ...at, ref }), executor.cancel({ ...at, ref })]);
    expect(losers.map((result) => result.status)).toEqual(["uncertain", "uncertain"]);
    gate.resolve();
    expect((await winner).status).toBe("executed");
    expect((await executor.cancel({ ...at, ref })).status).toBe("executed");
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("cancels, and a later confirm cannot revive it", async () => {
    const { propose, executor, h } = setup();
    const at = turn();
    const { ref } = await propose(at);
    expect((await executor.cancel({ ...at, ref })).status).toBe("cancelled");
    expect((await executor.confirm({ ...at, ref })).status).toBe("cancelled");
    expect(h.record).not.toHaveBeenCalled();
  });

  it("gives every wrong binding and wrong kind of reference one generic answer", async () => {
    const { propose, executor, h, store } = setup();
    const at = turn({ channel: "atum_bot" });
    const { ref, receipt } = await propose(at);
    const scope = at.scope;
    const id = receipt?.confirmation?.confirmationId as string;
    const attempts: ActionDecisionInput<Host>[] = [
      { ...at, scope: { ...scope, appId: "app-2" }, ref },
      { ...at, scope: { ...scope, accountId: "account-2" }, ref },
      { ...at, scope: { ...scope, conversationId: "conversation-2" }, ref },
      { ...at, bindingRevision: "binding-2", ref },
      { ...at, channel: "telegram", ref },
      { ...at, channel: "web", ref: { id } },
      { ...at, ref: { id } },
      { ...at, ref: { ...ref, id } as never },
      { ...at, ref: { code: "k7q2m4f3w6t5r8z9" } },
      { ...at, ref: { code: "0000000000000000" } },
      { ...at, ref: null as never },
    ];
    const answers = [];
    for (const attempt of attempts) {
      answers.push(await executor.confirm(attempt), await executor.cancel(attempt));
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]).toEqual({ status: "expired", summary: expect.any(String) });
    expect(h.record).not.toHaveBeenCalled();
    // One genuine miss so far, and none was charged from another binding.
    expect((await executor.confirm({ ...at, ref })).status).toBe("executed");
    expect(await store.decide({ scope, channel: "web", bindingRevision: "binding-1" }, { id }, "confirm")).toBeNull();
  });

  it("cancels the live proposal after five wrong codes", async () => {
    const { propose, executor, h } = setup();
    const at = turn({ channel: "atum_bot" });
    const { ref } = await propose(at);
    for (let miss = 0; miss < 5; miss += 1) await executor.confirm({ ...at, turnId: String(miss), ref: { code: "0000000000000000" } });
    expect((await executor.confirm({ ...at, ref })).status).toBe("cancelled");
    expect(h.record).not.toHaveBeenCalled();
  });

  it("never executes if the proposal expires during the confirmation recheck", async () => {
    const { executor, propose, time, h } = setup();
    const at = turn();
    const { ref } = await propose(at);
    const result = await executor.confirm({ ...at, ref, authorize: () => { time.advance(600); return true; } });
    expect(result).toEqual({ status: "expired", summary: expect.any(String) });
    expect(h.record).not.toHaveBeenCalled();
  });

  it("does not count redelivery of one failed bot update against a later proposal", async () => {
    const { executor, propose } = setup();
    const at = turn({ channel: "atum_bot" });
    const miss = { ...at, turnId: "old", ref: { code: "0000000000000000" } };
    await executor.confirm(miss);
    const { ref } = await propose(at);
    for (let i = 0; i < 6; i++) await executor.confirm(miss);
    expect((await executor.confirm({ ...at, ref })).status).toBe("executed");
  });

  it("expires by time and by a newer proposal", async () => {
    const { propose, executor, time, h } = setup();
    const first = turn();
    const { ref } = await propose(first);
    const second = turn();
    const newer = await propose(second, 6);
    expect((await executor.confirm({ ...first, ref })).status).toBe("expired");
    time.advance(600);
    expect(newer.session.chips()).toEqual([]);
    expect((await executor.confirm({ ...second, ref: newer.ref })).status).toBe("expired");
    expect(h.record).not.toHaveBeenCalled();
  });

  it("reuses this turn's live proposal, and never recreates a settled or superseded one", async () => {
    const { propose, executor } = setup();
    const at = turn();
    const first = await propose(at);
    const retry = await propose(at);
    expect(retry.ref).toEqual(first.ref);
    expect((await propose(at, 99)).result.status).toBe("refused");

    const next = turn();
    const newer = await propose(next);
    expect((await propose(at)).result.status).toBe("refused");
    expect((await executor.confirm({ ...next, ref: newer.ref })).status).toBe("executed");
    const late = await propose(next);
    expect(late.result.status).toBe("refused");
    expect(late.session.chips()).toEqual([]);
  });

  it("leaves one actionable proposal when two turns propose at once", async () => {
    const { propose, executor, h } = setup();
    const turns = [turn(), turn(), turn()];
    const proposals = await Promise.all(turns.map((at, index) => propose(at, index)));
    const results = await Promise.all(proposals.map(({ ref }, index) => executor.confirm({ ...(turns[index] as ActionTurn<Host>), ref })));
    expect(results.map((result) => result.status).sort()).toEqual(["executed", "expired", "expired"]);
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("refuses when the fingerprint or the shown summary changed", async () => {
    const { propose, executor, h } = setup();
    const moved = turn();
    const first = await propose(moved);
    moved.host.version = 2;
    expect(await executor.confirm({ ...moved, ref: first.ref })).toMatchObject({ status: "refused", reasonCode: "stale" });
    const recosted = turn();
    const second = await propose(recosted);
    h.prepare.mockResolvedValueOnce({ summary: { title: { vi: "x", en: "x" }, lines: [{ vi: "y", en: "y" }] }, fingerprint: "v1" });
    expect(await executor.confirm({ ...recosted, ref: second.ref })).toMatchObject({ status: "refused", reasonCode: "stale" });
    expect(await executor.confirm({ ...recosted, ref: second.ref })).toMatchObject({ status: "refused", replayed: true });
    expect(h.record).not.toHaveBeenCalled();
  });

  it("lets the native conditional write stop a race after the recheck", async () => {
    const { propose, executor, h } = setup();
    const at = turn();
    const { ref } = await propose(at);
    h.prepare.mockImplementationOnce(async (input) => {
      const value = String(input.value);
      queueMicrotask(() => { at.host.version = 2; });
      return { summary: { title: { vi: "Ghi nhận số liệu", en: "Record a figure" }, lines: [{ vi: `Giá trị mới: ${value}`, en: `New value: ${value}` }] }, fingerprint: "v1" };
    });
    expect(await executor.confirm({ ...at, ref })).toMatchObject({ status: "refused", summary: "The figure changed." });
    expect(at.host.writes).toEqual([]);
  });

  it("compares the summary in the language the user approved", async () => {
    const { propose, executor } = setup();
    const at = turn({ locale: "vi" });
    const { ref } = await propose(at);
    expect((await executor.confirm({ ...at, locale: "en", ref })).status).toBe("executed");
  });

  it("rechecks surface and authorization before the write and before a replay", async () => {
    const { propose, executor, h } = setup();
    const phases: string[] = [];
    const at = turn({ authorize: (_id, _input, phase) => { phases.push(phase); return true; } });
    const { ref } = await propose(at);
    expect((await executor.confirm({ ...at, authorize: () => false, ref })).status).toBe("refused");
    expect(h.record).not.toHaveBeenCalled();

    const next = turn({ authorize: at.authorize });
    const done = await propose(next);
    await executor.confirm({ ...next, ref: done.ref });
    const denied = await executor.confirm({ ...next, authorize: (_id, _input, phase) => phase !== "replay", ref: done.ref });
    expect(denied).toEqual({ status: "refused", summary: expect.any(String) });
    expect(JSON.stringify(denied)).not.toContain("Figure recorded");
    expect((await executor.confirm({ ...next, shared: true, ref: done.ref })).status).toBe("refused");
    expect(phases).toEqual(["dispatch", "dispatch", "confirm"]);
  });

  it("blocks a commerce proposal at confirmation and hides a settled receipt on replay", async () => {
    const h = handlers();
    const base = registry(h);
    const { executor, propose } = setup({ capabilities: { ...base, actions: base.actions.map((a) =>
      a.id === "record_figure" ? { ...a, commerce: true } : a) } });
    const at = turn();
    const first = await propose(at);
    expect(first.session.chips()).toHaveLength(2);
    expect((await executor.confirm({ ...at, commerceFree: true, ref: first.ref })).status).toBe("refused");
    expect(h.record).not.toHaveBeenCalled();
    const next = turn();
    const { ref } = await propose(next);
    expect((await executor.confirm({ ...next, ref })).status).toBe("executed");
    expect(await executor.confirm({ ...next, commerceFree: true, ref })).toEqual({
      status: "refused", summary: expect.any(String),
    });
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("does not run an action that is gone, hidden or changed at confirm time", async () => {
    const h = handlers();
    const store = createMemoryPendingActionStore();
    const make = (change: (capabilities: ReturnType<typeof registry>) => object = () => ({})) => {
      const capabilities = registry(h);
      return createAppActionExecutor({ capabilities: { ...capabilities, ...change(capabilities) }, origin: ORIGIN, pendingStore: store });
    };
    const patch = (extra: object) => (capabilities: ReturnType<typeof registry>) => ({
      actions: capabilities.actions.map((action) => (action.id === "record_figure" ? { ...action, ...extra } : action)),
    });
    const changes: Parameters<typeof make>[0][] = [
      (capabilities) => ({ actions: capabilities.actions.filter((action) => action.id !== "record_figure") }),
      patch({ effect: "delete" }),
      patch({ channels: ["telegram"] }),
      patch({ policy: "execute_now", prepare: undefined }),
      patch({ input: { type: "object", properties: { value: { type: "integer", maximum: 1 } }, additionalProperties: false } }),
    ];
    for (const change of changes) {
      const at = turn();
      const session = make().forTurn(at);
      await session.execute("record_figure", { value: 5 });
      const id = session.receipts[0]?.confirmation?.confirmationId as string;
      expect((await make(change).confirm({ ...at, ref: { id } })).status).toBe("refused");
    }
    expect(h.record).not.toHaveBeenCalled();
  });

  it("never retries an uncertain write and blocks a conflicting proposal until it is resolved", async () => {
    const { propose, executor, h } = setup();
    const at = turn();
    const { ref } = await propose(at);
    h.record.mockRejectedValueOnce(new Error("timeout"));
    expect((await executor.confirm({ ...at, ref })).status).toBe("uncertain");
    expect((await executor.confirm({ ...at, ref })).status).toBe("uncertain");
    expect((await executor.cancel({ ...at, ref })).status).toBe("uncertain");
    expect((await propose(turn())).result.status).toBe("refused");
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("answers uncertain when a write's settlement is lost, and never runs it again", async () => {
    const inner = createMemoryPendingActionStore({ now: clock().now });
    const store: PendingActionStore = { ...inner, settle: async () => { throw new Error("connection lost"); } };
    const { propose, executor, h } = setup({ pendingStore: store });
    const at = turn();
    const { ref } = await propose(at);
    expect((await executor.confirm({ ...at, ref })).status).toBe("uncertain");
    expect((await executor.confirm({ ...at, ref })).status).toBe("uncertain");
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("fails closed on a bad snapshot or store", async () => {
    const { propose, h, types } = setup();
    h.prepare.mockRejectedValueOnce(new Error("x"));
    expect((await propose(turn())).result.status).toBe("failed");
    h.prepare.mockResolvedValueOnce({ summary: { title: { vi: "", en: "" }, lines: [] }, fingerprint: "" });
    expect((await propose(turn())).result.status).toBe("failed");
    h.prepare.mockResolvedValueOnce({ summary: { title: { vi: JWT, en: JWT }, lines: [{ vi: "a", en: "a" }] }, fingerprint: "v1" });
    expect((await propose(turn())).result.status).toBe("failed");
    expect(types()).toContain("leak_blocked");
    const broken = setup({ pendingStore: { ...createMemoryPendingActionStore(), propose: async () => { throw new Error("db"); } } });
    expect((await broken.propose(turn())).result.status).toBe("failed");
  });

  it("does not trust a row the store returns for another binding", async () => {
    const inner = createMemoryPendingActionStore({ now: clock().now });
    const store: PendingActionStore = {
      ...inner,
      decide: async (binding, ref, decision) =>
        inner.decide({ ...binding, scope: { ...binding.scope, accountId: "account-1" } }, ref, decision),
    };
    const { propose, executor, h } = setup({ pendingStore: store });
    const at = turn();
    const { ref } = await propose(at);
    const other = { ...at, scope: { ...at.scope, accountId: "account-2" }, ref };
    expect((await executor.confirm(other)).status).toBe("expired");
    expect(h.record).not.toHaveBeenCalled();
  });

  it("blocks a handler that returns the bot code", async () => {
    const { propose, executor, h, types } = setup();
    const at = turn({ channel: "atum_bot" });
    const { ref } = await propose(at);
    const code = (ref as { code: string }).code;
    h.record.mockResolvedValueOnce({ status: "ok", summary: "Recorded.", data: { reference: code } });
    const done = await executor.confirm({ ...at, ref });
    expect(done.status).toBe("executed");
    expect(JSON.stringify(done)).not.toContain(code);
    expect(types()).toContain("leak_blocked");
  });
});

it("audit events carry no input, summary, id or code", async () => {
  const onEvent = vi.fn();
  const { propose, executor } = setup({ onEvent });
  const at = turn({ channel: "atum_bot" });
  const { ref, receipt } = await propose(at, 987_654);
  await executor.confirm({ ...at, ref });
  for (const [event, scope] of onEvent.mock.calls) {
    expect(Object.keys(event as object).every((key) => ["type", "actionId", "policy", "channel", "durationMs", "reason"].includes(key))).toBe(true);
    expect(scope).toEqual(at.scope);
  }
  const text = JSON.stringify(onEvent.mock.calls.map(([event]) => event as unknown));
  expect(text).not.toMatch(/987654|Figure/);
  expect(text).not.toContain((ref as { code: string }).code);
  expect(text).not.toContain(receipt?.confirmation?.confirmationId);
});
