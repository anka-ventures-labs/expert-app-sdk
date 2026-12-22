import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AtumPanelEntity } from "../src/panel-context.js";
import { contextMessage, HELLO, ORIGIN, PanelWindow } from "./support/panel-window.js";

// The platform's assembled run must exercise the packed browser and webhook graphs.
const { PANEL_SEAM_STAGE: stage, PANEL_SEAM_DIR: seam, EXPERT_SDK_RELEASE_DIR: release } = process.env;
if (stage) {
  if (!release || !seam || !["sdk-guest", "sdk-reader"].includes(stage)) throw Error("Invalid SDK seam");
  for (const file of ["panel-context", "bot-api", "actions", "text-webhook", "body"]) {
    const packed = execFileSync("tar", [
      "-xOzf", join(release, "anka-ventures-expert-atum-0.5.0.tgz"), `package/dist/${file}.js`,
    ]);
    if (!packed.equals(readFileSync(new URL(`../dist/${file}.js`, import.meta.url)))) {
      throw Error("Build differs from packed adapter");
    }
  }
}
const load = (name: string) => import(/* @vite-ignore */ new URL(
  `../${stage ? "dist" : "src"}/${name}.${stage ? "js" : "ts"}`, import.meta.url,
).href);
const { readAtumPanelContext }: typeof import("../src/bot-api.js") = await load("bot-api");
const { publishAtumPanelContext, clearAtumPanelContext }: typeof import("../src/panel-context.js") = await load("panel-context");
const { createAtumTextWebhook }: typeof import("../src/text-webhook.js") = await load("text-webhook");

function receipt(read: Record<string, string>) {
  writeFileSync(join(seam!, "receipts", `${stage}.json`), JSON.stringify({ stage, read }), { flag: "wx" });
}

// Exact vectors from @atum-platform/app-protocol@0.5.0, independent of the bootstrap pin.
const vectorBytes = readFileSync(new URL("./support/panel-context-v1.json", import.meta.url));
type Vector<T> = { name: string; valid: boolean; value: T };
const vectors = JSON.parse(vectorBytes.toString("utf8")) as {
  guest: Vector<{ nonce: string; context: { path: string; entity?: AtumPanelEntity } }>[];
  update: Vector<Update>[];
  route_cases: { name: string; context: Json }[];
};
const NONCE = "6b0f7c52-3f0e-4c1b-8a4d-51d6a9f0e317";
const NEXT_NONCE = "next-generation-nonce";
const REPORT_ID = "3f2b6c1e-7a54-4d0e-9a51-0c2f6d1b8e77";
const REPORT: AtumPanelEntity = { kind: "report", id: REPORT_ID, label: "Báo cáo tuần 51" };
const REPORT_PATH = `/bao-cao/${REPORT_ID}`;

/** The guest message of the wire contract, byte for byte as compact JSON. */
const GUEST_WIRE =
  `{"profile":"atum.panel/1","type":"context","nonce":"${NONCE}","context":{"path":"/bao-cao/${REPORT_ID}",` +
  `"entity":{"kind":"report","id":"${REPORT_ID}","label":"Báo cáo tuần 51"}}}`;

/** The public webhook example of the wire contract. */
const WEBHOOK_WIRE = `{
  "update_id": 4812,
  "message": {
    "message_id": 977,
    "date": 1766391000,
    "chat": { "id": 88123456789, "type": "private", "first_name": "Minh" },
    "from": { "id": 88123456789, "is_bot": false, "first_name": "Minh" },
    "text": "how about this?",
    "atum_panel_context": {
      "surface": "panel",
      "route_id": "market",
      "path": "/atum/market/FPT",
      "entity": { "kind": "ticker", "id": "FPT", "label": "FPT" }
    }
  }
}`;

type Json = Record<string, unknown>;
type Update = { update_id: number; message: Json & { chat: Json; from: Json; atum_panel_context: Json } };
const webhook = () => JSON.parse(WEBHOOK_WIRE) as Update;
const withContext = (context: unknown) => {
  const update = webhook();
  (update.message as Json).atum_panel_context = context;
  return update;
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("readAtumPanelContext", () => {
  it("reads the public webhook example", () => {
    expect(readAtumPanelContext(webhook())).toEqual({
      surface: "panel",
      routeId: "market",
      path: "/atum/market/FPT",
      entity: { kind: "ticker", id: "FPT", label: "FPT" },
    });
  });

  it("reads a route alone, and a route with a path", () => {
    expect(readAtumPanelContext(withContext({ surface: "panel", route_id: "market" }))).toEqual({
      surface: "panel",
      routeId: "market",
    });
    expect(readAtumPanelContext(withContext({ surface: "panel", route_id: "home", path: "/" }))).toEqual({
      surface: "panel",
      routeId: "home",
      path: "/",
    });
  });

  it("is null without the field and never throws", () => {
    const { atum_panel_context: _, ...message } = webhook().message;
    expect(readAtumPanelContext({ update_id: 1, message })).toBeNull();
    const hostile = Object.defineProperty({}, "message", {
      get() {
        throw new Error("hostile getter");
      },
    });
    for (const value of [undefined, null, 1, "x", [], {}, { message: null }, { message: [] }, hostile]) {
      expect(readAtumPanelContext(value)).toBeNull();
    }
  });

  it("trusts only a private message from the person in that chat", () => {
    const changes: ((update: Update) => void)[] = [
      ({ message }) => { message.chat.type = "group"; },
      ({ message }) => { message.from.is_bot = true; },
      ({ message }) => { delete message.from.is_bot; },
      ({ message }) => { message.from.id = 5; },
      ({ message }) => { message.chat.id = "88123456789"; message.from.id = "88123456789"; },
      ({ message }) => { message.chat.id = -4; message.from.id = -4; },
    ];
    for (const change of changes) {
      const update = webhook();
      change(update);
      expect(readAtumPanelContext(update)).toBeNull();
    }
  });

  it("never reads a quoted message's context", () => {
    const update = webhook();
    const quoted = { message_id: 1, atum_panel_context: update.message.atum_panel_context };
    expect(readAtumPanelContext({ ...update, message: { ...update.message, reply_to_message: quoted } })).toBeNull();
    const { atum_panel_context: _, ...plain } = update.message;
    expect(readAtumPanelContext({ ...update, message: { ...plain, reply_to_message: quoted } })).toBeNull();
    // An ordinary reply keeps its own context.
    expect(
      readAtumPanelContext({ ...update, message: { ...update.message, reply_to_message: { message_id: 1 } } }),
    ).not.toBeNull();
  });

  it("drops the whole context when any part of it is wrong", () => {
    const good = webhook().message.atum_panel_context;
    const entity = good.entity as Json;
    const bad: unknown[] = [
      null, "panel", [], {},
      { ...good, extra: 1 },
      { ...good, v: 1 },
      { ...good, app_id: "00000000-0000-4000-8000-000000000005" },
      { ...good, surface: "web" },
      { ...good, route_id: undefined },
      { ...good, route_id: "Market" },
      { ...good, route_id: "1market" },
      { ...good, route_id: `m${"a".repeat(64)}` },
      { surface: "panel", route_id: "market", entity },
      { ...good, path: null },
      { ...good, path: undefined },
      { ...good, entity: undefined },
      { ...good, entity: { ...entity, label: undefined } },
      { ...good, entity: null },
      { ...good, entity: { ...entity, role: "admin" } },
      { ...good, entity: { id: "FPT" } },
      { ...good, entity: { kind: "ticker" } },
      { ...good, entity: { ...entity, label: null } },
    ];
    for (const context of bad) expect(readAtumPanelContext(withContext(context)), JSON.stringify(context)).toBeNull();
  });

  it("accepts and refuses paths by the wire rule", () => {
    const read = (path: unknown) => readAtumPanelContext(withContext({ surface: "panel", route_id: "a", path }));
    const segment = "a".repeat(64);
    for (const path of ["/", "/a", "/a.b_c~d-e/F", "/...", `/${segment}`, "/1/2/3/4/5/6/7/8", `/${segment}/${segment}/${"b".repeat(29)}`]) {
      expect(read(path)?.path, path).toBe(path);
    }
    for (const path of [
      "", "a", "//a", "/a/", "/a//b", "/a?x=1", "/a#b", "/%61", "/a b", "/báo-cáo", "/.", "/..", "/a/../b", "/a/./b",
      "\\a", "/a\n", `/${segment}a`, "/1/2/3/4/5/6/7/8/9", `/${segment}/${segment}/${"b".repeat(30)}`, 1,
    ]) {
      expect(read(path), String(path)).toBeNull();
    }
  });

  it("accepts and refuses entities by the wire rule", () => {
    const read = (entity: object) =>
      readAtumPanelContext(withContext({ surface: "panel", route_id: "a", path: "/a", entity }))?.entity ?? null;
    const kind = "ticker";
    const id = "FPT";
    for (const entity of [
      { kind: `k${"_".repeat(31)}`, id: "a".repeat(64) },
      { kind, id: "0.a_b:c-d" },
      { kind, id, label: "á".repeat(48) },
      { kind, id, label: "🙂".repeat(48) },
      { kind, id, label: "a".repeat(31) },
      { kind, id, label: `${"a".repeat(31)} ${"b".repeat(16)}` },
    ]) {
      expect(read(entity), JSON.stringify(entity)).toEqual(entity);
    }
    for (const entity of [
      { kind: "Ticker", id }, { kind: "9k", id }, { kind: `k${"_".repeat(32)}`, id }, { kind: "", id },
      { kind, id: "" }, { kind, id: "-a" }, { kind, id: "a/b" }, { kind, id: "a b" }, { kind, id: "a".repeat(65) }, { kind, id: 7 },
      { kind, id, label: "" },
      { kind, id, label: "🙂".repeat(49) },
      { kind, id, label: "a\u202eb" }, { kind, id, label: "a\u200bb" }, { kind, id, label: "a\nb" }, { kind, id, label: "a\u2028b" },
      { kind, id, label: "a\ud800b" },
      { kind, id, label: "<b" }, { kind, id, label: "b>" }, { kind, id, label: "https://x" },
      { kind, id, label: "a".repeat(32) },
      { kind, id, label: "Báo".normalize("NFD") },
    ]) {
      expect(read(entity), JSON.stringify(entity)).toBeNull();
    }
  });

  it("allows 512 bytes and refuses 513", () => {
    const build = (pathTail: number) => ({
      surface: "panel",
      route_id: "r".repeat(64),
      path: `/${"p".repeat(64)}/${"q".repeat(pathTail)}`,
      entity: { kind: "k".repeat(12), id: "i".repeat(64), label: "🙂".repeat(48) },
    });
    const at = build(1 + 512 - bytes(build(1)));
    const over = build(1 + 513 - bytes(build(1)));
    expect([bytes(at), bytes(over)]).toEqual([512, 513]);
    expect(readAtumPanelContext(withContext(at))).not.toBeNull();
    expect(readAtumPanelContext(withContext(over))).toBeNull();
  });
});

describe("text webhook with a panel context", () => {
  const send = async (update: unknown) => {
    const admit = vi.fn(async () => {});
    const route = createAtumTextWebhook({ secret: "test-secret", admit });
    const response = await route(new Request("https://example.org/hook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "test-secret" },
      body: typeof update === "string" ? update : JSON.stringify(update),
    }));
    return { status: response.status, admit };
  };
  const message = { updateId: 4812, chatId: 88123456789, messageId: 977, text: "how about this?" };

  it("pins the protocol vector bytes", () => {
    expect(createHash("sha256").update(vectorBytes).digest("hex")).toBe(
      "eba95bb7dc5dca77a8367276050f6e0fceed1ed8c13405e0bc4cb20c56e060a3",
    );
  });

  // Route eligibility belongs to the platform. Every route case is structurally valid.
  it.each([
    ...vectors.update,
    ...vectors.route_cases.map(({ name, context }) => ({ name, value: withContext(context), valid: true })),
  ])("reviewed update: $name", async ({ value, valid }) => {
    const m = value.message;
    const { route_id, ...rest } = m.atum_panel_context ?? {};
    const expected = valid && route_id ? { ...rest, routeId: route_id } : null;
    expect(readAtumPanelContext(value)).toStrictEqual(expected);
    const { admit, status } = await send(value);
    const privateText = m.chat.type === "private" && m.from.is_bot === false && typeof m.text === "string";
    const mismatch = privateText && m.from.id !== m.chat.id;
    expect(status).toBe(mismatch ? 400 : 204);
    expect(admit.mock.calls).toStrictEqual(privateText && !mismatch ? [[{
      updateId: value.update_id, chatId: m.chat.id, messageId: m.message_id, text: m.text,
      ...(expected === null ? {} : { panelContext: expected }),
    }]] : []);
  });

  if (stage === "sdk-reader") it("consumes the exact assembled webhook bytes", async () => {
    const bytes = readFileSync(join(seam!, "webhook.update.json"));
    const wire = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const expected = { surface: "panel", routeId: "reports", path: REPORT_PATH, entity: REPORT };
    expect(readAtumPanelContext(JSON.parse(wire))).toStrictEqual(expected);
    const { status, admit } = await send(wire);
    expect(status).toBe(204);
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ panelContext: expected }));
    receipt({ "webhook.update.json": createHash("sha256").update(bytes).digest("hex") });
  });

  it("admits the message with its context", async () => {
    const { status, admit } = await send(WEBHOOK_WIRE);
    expect(status).toBe(204);
    expect(admit).toHaveBeenCalledExactlyOnceWith({
      ...message,
      panelContext: {
        surface: "panel",
        routeId: "market",
        path: "/atum/market/FPT",
        entity: { kind: "ticker", id: "FPT", label: "FPT" },
      },
    });
  });

  it("keeps the message and leaves the key out when the context is invalid or absent", async () => {
    const { atum_panel_context: _, ...plain } = webhook().message;
    for (const update of [withContext({ surface: "panel" }), withContext("x"), { ...webhook(), message: plain }]) {
      const { status, admit } = await send(update);
      expect(status).toBe(204);
      expect(admit.mock.calls).toStrictEqual([[message]]);
    }
  });

  it("still answers a chip refresh without admitting anything", async () => {
    const { status, admit } = await send({
      update_id: 5,
      chip_refresh: { chat: { id: 88123456789, type: "private" } },
      atum_panel_context: webhook().message.atum_panel_context,
    });
    expect(status).toBe(204);
    expect(admit).not.toHaveBeenCalled();
  });
});

describe("publishAtumPanelContext", () => {
  let view: PanelWindow;
  const open = (pathname: string, origin?: string) => {
    view = new PanelWindow(pathname, origin);
    vi.stubGlobal("window", view);
    return view;
  };
  /** Finish the handshake with nothing shared yet. */
  const connect = (pathname: string, nonce = NONCE) => {
    open(pathname);
    clearAtumPanelContext();
    publishAtumPanelContext({});
    view.ready(nonce);
    clearAtumPanelContext();
    view.take();
    vi.advanceTimersByTime(1_000);
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(vectors.guest)("reviewed guest: $name", ({ name, value, valid }) => {
    // Apps supply only the selection. Profile, type and path are SDK-owned,
    // so forged envelope keys must never be reproducible on the wire.
    if (!value.context) {
      open(REPORT_PATH);
      publishAtumPanelContext({ entity: REPORT });
      view.take();
      view.receive(value);
      expect(view.take()).toEqual([]);
      return;
    }
    open(value.context.path ?? "");
    publishAtumPanelContext(value.context.entity ? { entity: value.context.entity } : {});
    view.take();
    view.ready(value.nonce);
    const posted = view.take().map((message) => JSON.stringify(message));
    if (valid) expect(posted).toEqual([JSON.stringify(value)]);
    else if (["unknown top-level key", "page title"].includes(name)) {
      expect(posted).toEqual([GUEST_WIRE]);
    } else expect(posted).toEqual([]);
  });

  it("forgets a selection on a same-path navigation", () => {
    connect("/a");
    publishAtumPanelContext({ entity: REPORT });
    view.navigate("/a");
    view.take();
    view.ready(NEXT_NONCE);
    expect(view.take()).toEqual([]);
  });

  it("sends exactly the guest message of the contract, to its own origin only", () => {
    open(REPORT_PATH);
    expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
    expect(view.posted).toEqual([{ message: HELLO, targetOrigin: ORIGIN }]);
    view.ready(NONCE);
    expect(view.posted).toHaveLength(2);
    expect(JSON.stringify(view.posted[1]?.message)).toBe(GUEST_WIRE);
    expect(view.posted[1]?.targetOrigin).toBe(ORIGIN);
    if (stage === "sdk-guest") {
      writeFileSync(join(seam!, "guest.context.json"), JSON.stringify(view.posted[1]?.message), { flag: "wx" });
      receipt({});
    }
  });

  it("does nothing on import, on the server, in a frame, or on an opaque origin", () => {
    expect(typeof window).toBe("undefined");
    expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
    expect(() => clearAtumPanelContext()).not.toThrow();

    open(REPORT_PATH).top = {};
    expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
    expect(view.posted).toEqual([]);

    Object.defineProperty(open(REPORT_PATH), "top", {
      get() {
        throw new Error("cross-origin");
      },
    });
    expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
    expect(view.posted).toEqual([]);

    open(REPORT_PATH, "null");
    expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
    expect(view.posted).toEqual([]);
  });

  it("only says hello, at most once a second, when nothing answers", () => {
    open(REPORT_PATH);
    // An old preload relays its own exchange, which must not look like an answer.
    for (let index = 0; index < 5; index += 1) {
      publishAtumPanelContext({ entity: REPORT });
      view.receive({ profile: "atum.panel/1", type: "ready", nonce: "old" });
      view.receive({ profile: "atum.panel/1", type: "host-context", nonce: "old" });
    }
    expect(view.take()).toEqual([HELLO]);
    vi.advanceTimersByTime(999);
    publishAtumPanelContext({ entity: REPORT });
    expect(view.take()).toEqual([]);
    vi.advanceTimersByTime(1);
    publishAtumPanelContext({ entity: REPORT });
    expect(view.take()).toEqual([HELLO]);
  });

  it("ignores an answer from another window, another origin, or of another shape", () => {
    open(REPORT_PATH);
    publishAtumPanelContext({ entity: REPORT });
    view.take();
    const answer = { profile: "atum.panel/1", type: "context-ready", nonce: NONCE };
    view.receive(answer, { source: new PanelWindow() });
    view.receive(answer, { source: null });
    view.receive(answer, { origin: "https://evil.example.test" });
    for (const data of [
      null, "context-ready", [answer], HELLO,
      { ...answer, profile: "atum.panel/2" }, { ...answer, type: "ready" }, { ...answer, extra: 1 },
      { ...answer, nonce: "n1" }, { ...answer, nonce: "!".repeat(16) }, { ...answer, nonce: "" }, { ...answer, nonce: 1 }, { ...answer, nonce: "a b" }, { ...answer, nonce: "n".repeat(129) },
      { profile: "atum.panel/1", type: "context-ready" },
    ]) {
      view.receive(data);
    }
    expect(view.take()).toEqual([]);
  });

  it("does not repeat itself when the host repeats its answer", () => {
    open(REPORT_PATH);
    publishAtumPanelContext({ entity: REPORT });
    view.ready(NONCE);
    view.take();
    view.ready(NONCE);
    view.receive(contextMessage(NONCE, REPORT_PATH, REPORT));
    expect(view.take()).toEqual([]);
  });

  it("repeats the open item under a new nonce", () => {
    open(REPORT_PATH);
    publishAtumPanelContext({ entity: REPORT });
    view.ready(NONCE);
    view.take();
    view.ready(NEXT_NONCE);
    expect(view.take()).toEqual([contextMessage(NEXT_NONCE, REPORT_PATH, REPORT)]);
  });

  it("publishes the page alone without an entity", () => {
    connect("/atum/market");
    expect(publishAtumPanelContext({ entity: null })).toBe(true);
    expect(view.take()).toEqual([contextMessage(NONCE, "/atum/market")]);
  });

  it("clears the old item at once and sends only the last of a fast run", () => {
    connect("/atum/market");
    const ticker = (id: string) => ({ kind: "ticker", id });
    expect(publishAtumPanelContext({ entity: ticker("FPT") })).toBe(true);
    expect(publishAtumPanelContext({ entity: ticker("VCB") })).toBe(false);
    expect(publishAtumPanelContext({ entity: ticker("HPG") })).toBe(false);
    expect(view.take()).toEqual([
      contextMessage(NONCE, "/atum/market", ticker("FPT")),
      contextMessage(NONCE, "/atum/market"),
    ]);
    vi.advanceTimersByTime(249);
    expect(view.take()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(view.take()).toEqual([contextMessage(NONCE, "/atum/market", ticker("HPG"))]);
    vi.advanceTimersByTime(5_000);
    expect(view.take()).toEqual([]);
  });

  it("keeps working when the wall clock is set back", () => {
    connect("/atum/market");
    publishAtumPanelContext({ entity: { kind: "ticker", id: "FPT" } });
    view.take();
    vi.setSystemTime(Date.now() - 86_400_000);
    vi.advanceTimersByTime(250);
    expect(publishAtumPanelContext({ entity: { kind: "ticker", id: "VCB" } })).toBe(true);
  });

  it("never sends more than four items a second", () => {
    connect("/atum/market");
    // 990 ms: the first send of the next second does not count.
    for (let step = 0; step < 99; step += 1) {
      publishAtumPanelContext({ entity: { kind: "ticker", id: `T${step}` } });
      vi.advanceTimersByTime(10);
    }
    const items = view.take().filter((message) => "entity" in (message as { context: object }).context);
    expect(items).toHaveLength(4);
  });

  it("clears at once, cancels what is waiting, and clears only once", () => {
    connect("/atum/market");
    publishAtumPanelContext({ entity: { kind: "ticker", id: "FPT" } });
    publishAtumPanelContext({ entity: { kind: "ticker", id: "VCB" } });
    view.take();
    clearAtumPanelContext();
    vi.advanceTimersByTime(5_000);
    expect(view.take()).toEqual([]);

    publishAtumPanelContext({ entity: { kind: "ticker", id: "FPT" } });
    view.take();
    clearAtumPanelContext();
    clearAtumPanelContext();
    expect(view.take()).toEqual([contextMessage(NONCE, "/atum/market")]);
  });

  it("forgets an item cleared before the host answered", () => {
    open("/atum/market");
    publishAtumPanelContext({ entity: { kind: "ticker", id: "FPT" } });
    clearAtumPanelContext();
    view.take();
    view.ready(NONCE);
    expect(view.take()).toEqual([]);
  });

  it("treats an invalid item as a clear", () => {
    connect("/atum/market");
    for (const entity of [
      { kind: "Ticker", id: "FPT" },
      { kind: "ticker", id: "a b" },
      { kind: "ticker", id: "FPT", label: "<b>" },
      { kind: "ticker", id: "FPT", owner: "someone" },
    ]) {
      vi.advanceTimersByTime(1_000);
      publishAtumPanelContext({ entity: { kind: "ticker", id: "OK" } });
      view.take();
      expect(publishAtumPanelContext({ entity })).toBe(false);
      expect(view.take()).toEqual([contextMessage(NONCE, "/atum/market")]);
      vi.advanceTimersByTime(1_000);
      expect(view.take()).toEqual([]);
    }
  });

  it("allows 512 bytes and refuses 513", () => {
    const label = "🙂".repeat(48);
    const message = (nonce: string) => contextMessage(nonce, path, { kind: "k", id: "i".repeat(64), label });
    const path = `/${"p".repeat(60)}`;
    const nonce = "n".repeat(512 - bytes(message("")));
    expect(nonce.length).toBeLessThan(128);
    for (const [value, sent] of [[nonce, true], [`${nonce}n`, false]] as const) {
      open(path);
      publishAtumPanelContext({ entity: { kind: "k", id: "i".repeat(64), label } });
      view.take();
      view.ready(value);
      expect(view.take()).toEqual(sent ? [message(value)] : []);
    }
  });

  it("shares nothing for an address that cannot be shared", () => {
    for (const path of ["/báo-cáo", "/a%20b", "/a/", `/${"a".repeat(65)}`]) {
      open(path);
      expect(publishAtumPanelContext({ entity: REPORT })).toBe(false);
      expect(view.posted).toEqual([]);
    }
  });

  it.each(["push", "pop"] as const)("drops the item when the page moves on by %s, and A to B to A does not bring it back", (kind) => {
    connect("/a");
    publishAtumPanelContext({ entity: { kind: "item", id: "A" } });
    view.take();
    view.navigate("/b", kind);
    expect(view.take()).toEqual([contextMessage(NONCE, "/b")]);
    view.navigate("/a", kind);
    vi.advanceTimersByTime(5_000);
    view.ready(NEXT_NONCE);
    expect(view.take()).toEqual([]);
  });

  it("never pairs a waiting item with a later address", () => {
    connect("/a");
    publishAtumPanelContext({ entity: { kind: "item", id: "A" } });
    publishAtumPanelContext({ entity: { kind: "item", id: "A2" } });
    view.take();
    // No event at all: an old browser without the Navigation API after pushState.
    view.location.pathname = "/b";
    vi.advanceTimersByTime(5_000);
    expect(view.take()).toEqual([]);
  });

  it("clears on pagehide and needs a new handshake after it", () => {
    connect("/a");
    publishAtumPanelContext({ entity: { kind: "item", id: "A" } });
    view.take();
    view.dispatchEvent(new Event("pagehide"));
    expect(view.take()).toEqual([contextMessage(NONCE, "/a")]);
    vi.advanceTimersByTime(1_000);
    expect(publishAtumPanelContext({ entity: { kind: "item", id: "A" } })).toBe(false);
    expect(view.take()).toEqual([HELLO]);
    view.ready(NEXT_NONCE);
    expect(view.take()).toEqual([contextMessage(NEXT_NONCE, "/a", { kind: "item", id: "A" })]);
  });

  it("keeps what it was given, not later changes to it", () => {
    open("/a");
    const entity = { kind: "item", id: "A" };
    publishAtumPanelContext({ entity });
    entity.id = "B";
    view.take();
    view.ready(NONCE);
    expect(view.take()).toEqual([contextMessage(NONCE, "/a", { kind: "item", id: "A" })]);
  });
});
