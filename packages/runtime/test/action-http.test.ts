import { describe, expect, it } from "vitest";
import {
  createActionConfirmationHandler,
  createAppActionExecutor,
  createMemoryPendingActionStore,
} from "../src/actions.js";
import { requestIsSameOrigin } from "../src/proxy.js";
import { ORIGIN, clock, handlers, registry, turn } from "./support/registry.js";

const UNKNOWN_ID = "AAAAAAAAAAAAAAAAAAAAAA";

function setup(options: { authenticated?: boolean; fail?: boolean } = {}) {
  const time = clock();
  const h = handlers();
  const store = createMemoryPendingActionStore({ now: time.now });
  const executor = createAppActionExecutor({
    capabilities: registry(h),
    origin: ORIGIN,
    now: time.now,
    pendingStore: options.fail ? { ...store, decide: async () => { throw new Error("db password=hunter2"); } } : store,
  });
  let current = turn();
  const handle = createActionConfirmationHandler({
    executor,
    authenticate: async () => (options.authenticated === false ? null : current),
    isSameOrigin: (request) => requestIsSameOrigin(request, { configuredOrigin: ORIGIN }),
  });
  const propose = async () => {
    const session = executor.forTurn(current);
    await session.execute("record_figure", { value: 5 });
    return session.receipts[0]?.confirmation?.confirmationId as string;
  };
  return { time, h, handle, propose, become: (next: Partial<typeof current>) => { current = { ...current, ...next }; } };
}
const request = (body: unknown, init: { method?: string; headers?: Record<string, string>; origin?: string } = {}) =>
  new Request(`${ORIGIN}/api/actions/confirm`, {
    method: init.method ?? "POST",
    headers: { "Content-Type": "application/json", Origin: init.origin ?? ORIGIN, ...init.headers },
    ...(init.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const confirm = (confirmationId: string) => request({ confirmationId, decision: "confirm" });

describe("createActionConfirmationHandler", () => {
  it("confirms once and returns only a safe receipt", async () => {
    const { handle, propose, h } = setup();
    const id = await propose();
    const response = await handle(confirm(id));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      receipt: { status: "executed", summary: "Figure recorded.", link: { label: "Vault", path: "/kho-ho-so" } },
    });
    expect((await (await handle(confirm(id))).json()).receipt.status).toBe("executed");
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("reports a changed snapshot as stale", async () => {
    const { handle, propose, h } = setup();
    const id = await propose();
    h.prepare.mockResolvedValueOnce({ summary: { title: { vi: "a", en: "b" }, lines: [{ vi: "c", en: "d" }] }, fingerprint: "v2" });
    expect((await (await handle(confirm(id))).json()).receipt.status).toBe("stale");
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each<[number, Request, { authenticated?: boolean }]>([
    [405, request(null, { method: "GET" }), {}],
    [403, request({}, { origin: "https://evil.test" }), {}],
    [415, request({}, { headers: { "Content-Type": "text/plain" } }), {}],
    [401, confirm(UNKNOWN_ID), { authenticated: false }],
    [413, request("x".repeat(1_025)), {}],
    [422, request("{"), {}],
    [422, request({ confirmationId: UNKNOWN_ID }), {}],
    [422, request({ confirmationId: UNKNOWN_ID, decision: "maybe" }), {}],
    [422, request({ confirmationId: UNKNOWN_ID, decision: "confirm", accountId: "account-2" }), {}],
    [422, request([UNKNOWN_ID, "confirm"]), {}],
  ])("answers %i", async (status, input, options) => {
    const response = await setup(options).handle(input);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("stops reading a streamed body at the cap", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(600));
      },
    });
    const response = await setup().handle(new Request(`${ORIGIN}/api/actions/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body,
      duplex: "half",
    } as RequestInit));
    expect(response.status).toBe(413);
    expect(pulls).toBeLessThan(6);
  });

  it("answers unknown, wrong-account and expired ids with the same bytes", async () => {
    const unknown = await (await setup().handle(confirm(UNKNOWN_ID))).text();
    const other = setup();
    const otherId = await other.propose();
    other.become({ scope: { kind: "ordinary-private", appId: "app-1", accountId: "account-2", conversationId: "conversation-1" } });
    const wrongAccount = await (await other.handle(confirm(otherId))).text();
    const late = setup();
    const lateId = await late.propose();
    late.time.advance(601);
    const expired = await (await late.handle(confirm(lateId))).text();
    expect(new Set([unknown, wrongAccount, expired]).size).toBe(1);
    expect(JSON.parse(unknown).receipt.status).toBe("expired");
  });

  it("does not leak a store error or claim that nothing happened", async () => {
    const response = await setup({ fail: true }).handle(confirm(UNKNOWN_ID));
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"unavailable"}');
  });
});
