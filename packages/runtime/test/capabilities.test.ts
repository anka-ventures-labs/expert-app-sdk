import { describe, expect, it, vi } from "vitest";
import {
  buildAppLink,
  defineAppCapabilities,
  resolveCapabilityView,
  type AppCapabilities,
} from "../src/actions.js";
import { ORIGIN, REPORT_ID, registry } from "./support/registry.js";

type Loose = Record<string, unknown>;

const screen = (extra: Loose = {}): Loose => ({
  id: "home",
  path: "/home",
  label: "Home",
  description: "Start",
  whenToSuggest: "always",
  ...extra,
});
const action = (extra: Loose = {}): Loose => ({
  id: "do_thing",
  label: "Do",
  description: "Does it.",
  whenToUse: "When asked.",
  effect: "update",
  policy: "execute_now",
  input: { type: "object", properties: {}, additionalProperties: false },
  claimPatterns: [/did it/],
  handler: () => ({ status: "ok", summary: "ok" }),
  ...extra,
});
const confirm = (extra: Loose = {}) =>
  action({ policy: "confirm_first", prepare: () => ({ summary: { title: "t", lines: ["l"] }, fingerprint: "f" }), ...extra });
const handoff = (extra: Loose = {}) =>
  action({
    effect: "opt_in",
    policy: "handoff_only",
    handler: undefined,
    handoff: { screen: "home", reason: "You decide." },
    ...extra,
  });
const input = (properties: Loose, extra: Loose = {}) => ({
  input: { type: "object", properties, additionalProperties: false, ...extra },
});
const define = (parts: { routes?: unknown[]; actions?: unknown[] } & Loose) =>
  defineAppCapabilities({ appName: "App", routes: [screen()], actions: [], ...parts } as unknown as AppCapabilities);

describe("defineAppCapabilities", () => {
  it("snapshots a host action once before validating and reusing it", () => {
    const policy = vi.fn(() => "execute_now");
    const source = { ...action(), get policy() { return policy(); } };
    const caps = define({ actions: [source] });
    expect(defineAppCapabilities(caps)).toBe(caps);
    expect(policy).toHaveBeenCalledOnce();
    expect(caps.actions[0]?.policy).toBe("execute_now");
  });

  it("accepts the valid building blocks used below", () => {
    expect(() => define({ actions: [action()] })).not.toThrow();
    expect(() => define({ actions: [confirm()] })).not.toThrow();
    expect(() => define({ actions: [handoff()] })).not.toThrow();
    expect(() => define({ actions: [action(input({ cost_basis: { type: "number" }, target_price: { type: "number" } }))] })).not.toThrow();
  });

  const rejected: [name: string, parts: { routes?: unknown[]; actions?: unknown[] } & Loose][] = [
    ["duplicate screen ids", { routes: [screen(), screen()] }],
    ["duplicate action ids", { actions: [action(), action()] }],
    ["an action named like the navigation tool", { actions: [action({ id: "open_app_screen" })] }],
    ["an action named like a custom navigation tool", { navigateToolName: "do_thing", actions: [action()] }],
    ["an invalid action id", { actions: [action({ id: "Do-Thing" })] }],
    ["a prototype key as an action id", { actions: [action({ id: "constructor" })] }],
    ["a prototype key as a screen id", { routes: [screen({ id: "constructor" })] }],
    ["an invalid navigation tool name", { navigateToolName: "Open" }],
    ["an unknown effect", { actions: [action({ effect: "teleport" })] }],
    ["an effect named like a prototype key", { actions: [action({ effect: "toString" })] }],
    ["an unknown policy", { actions: [action({ policy: "sometimes" })] }],
    ["delete as execute_now", { actions: [action({ effect: "delete" })] }],
    ["external_send as execute_now", { actions: [action({ effect: "external_send" })] }],
    ["spend as execute_now", { actions: [action({ effect: "spend", commerce: false })] }],
    ["opt_in as confirm_first", { actions: [confirm({ effect: "opt_in" })] }],
    ["identity as confirm_first", { actions: [confirm({ effect: "identity" })] }],
    ["payment as confirm_first", { actions: [confirm({ effect: "payment", commerce: true })] }],
    ["payment without commerce", { actions: [handoff({ effect: "payment" })] }],
    ["payment with commerce: false", { actions: [handoff({ effect: "payment", commerce: false })] }],
    ["spend without a commerce decision", { actions: [confirm({ effect: "spend" })] }],
    ["a handler on a handoff", { actions: [handoff({ handler: () => undefined })] }],
    ["prepare on a handoff", { actions: [handoff({ prepare: () => undefined })] }],
    ["a handoff without a target", { actions: [handoff({ handoff: undefined })] }],
    ["execute_now without a handler", { actions: [action({ handler: undefined })] }],
    ["confirm_first without prepare", { actions: [confirm({ prepare: undefined })] }],
    ["confirm_first without a handler", { actions: [confirm({ handler: undefined })] }],
    ["a ttl above the maximum", { actions: [confirm({ ttlSeconds: 3_601 })] }],
    ["a zero ttl", { actions: [confirm({ ttlSeconds: 0 })] }],
    ["a write without claimPatterns", { actions: [action({ claimPatterns: undefined })] }],
    ["empty claimPatterns", { actions: [confirm({ claimPatterns: [] })] }],
    ["a handoff without claimPatterns", { actions: [handoff({ claimPatterns: undefined })] }],
    ["an unknown linked screen", { actions: [action({ screen: "nowhere" })] }],
    ["an unknown handoff screen", { actions: [handoff({ handoff: { screen: "nowhere", reason: "r" } })] }],
    ["a non-commerce action on a commerceOnly screen", { routes: [screen({ commerceOnly: true })], actions: [action({ screen: "home" })] }],
    ["a non-commerce handoff to a commerceOnly screen", { routes: [screen({ commerceOnly: true })], actions: [handoff()] }],
    ["an undeclared path param", { routes: [screen({ path: "/a/:id" })] }],
    ["an undeclared fragment param", { routes: [screen({ fragment: "x=:id" })] }],
    ["an unused declared param", { routes: [screen({ params: { id: "uuid" } })] }],
    ["a login route", { routes: [screen({ path: "/login" })] }],
    ["a credential in public text", { routes: [screen({ label: "/buy?t=example" })] }],
    ["a localized route replacement", { routes: [screen({ localized: { en: { path: "/buy" } } })] }],
    ["a dot segment", { routes: [screen({ path: "/a/../b" })] }],
    ["a query in the path", { routes: [screen({ path: "/a?b=1" })] }],
    ["a double slash", { routes: [screen({ path: "//evil.test" })] }],
    ["an encoded path", { routes: [screen({ path: "/a%2fb" })] }],
    ["an invalid atumRouteId", { routes: [screen({ atumRouteId: "Market" })] }],
    ["an unknown channel", { routes: [screen({ channels: ["fax"] })] }],
    ["a boolean enum", { actions: [action(input({ on: { type: "boolean", enum: [true] } }))] }],
    ["an unsupported keyword", { actions: [action(input({ a: { type: "string", maxLength: 5, pattern: "x" } }))] }],
    ["an unsupported top-level keyword", { actions: [action(input({}, { oneOf: [] }))] }],
    ["a nested object field", { actions: [action(input({ a: { type: "object" } }))] }],
    ["an unbounded string", { actions: [action(input({ a: { type: "string" } }))] }],
    ["crossed string bounds", { actions: [action(input({ a: { type: "string", minLength: 5, maxLength: 2 } }))] }],
    ["crossed number bounds", { actions: [action(input({ a: { type: "integer", minimum: 5, maximum: 2 } }))] }],
    ["a non-finite bound", { actions: [action(input({ a: { type: "number", maximum: Infinity } }))] }],
    ["an unknown required field", { actions: [action(input({}, { required: ["a"] }))] }],
    ["additional properties", { actions: [action(input({}, { additionalProperties: true }))] }],
    ["a reserved field name", { actions: [action(input({ constructor: { type: "boolean" } }))] }],
    ...["t", "token", "access_token", "code", "otp", "session", "sig", "key", "secret", "password", "auth"].flatMap(
      (name): [string, { routes: unknown[] }][] => [
        [`a query key named ${name}`, { routes: [screen({ query: { [name]: ["a"] } })] }],
        [`a param named ${name}`, { routes: [screen({ path: `/a/:${name}`, params: { [name]: "slug" } })] }],
      ],
    ),
    ["a credential-like fragment key", { routes: [screen({ fragment: "token=:id", params: { id: "slug" } })] }],
    ...[
      "user_id", "userId", "account_id", "actorId", "owner_id", "tenant_id", "entity_id", "taxpayer_key", "customer_id",
      "profile_id", "role", "roles", "scope", "is_admin", "permissions", "price", "amount", "total_vnd", "discount",
      "ownerId", "user__id", "accessToken", "constructor", "prototype", "__proto__", "currency", "fee", "credits", "session_id", "binding_revision", "channel", "policy", "credential", "api_key",
      "refreshToken", "password", "conversation_id",
    ].map((name): [string, { actions: unknown[] }] => [
      `an input field named ${name}`,
      { actions: [action(input({ [name]: { type: "string", maxLength: 10 } }))] },
    ]),
  ];
  it.each(rejected)("rejects %s", (_name, parts) => {
    expect(() => define(parts)).toThrow(TypeError);
  });

  it("copies and freezes data, and leaves host functions and regexes usable", () => {
    const pattern = /did it/g;
    const handler = Object.assign(() => ({ status: "ok", summary: "ok" }), { calls: 0 });
    const source = { appName: "App", routes: [screen()], actions: [action({ claimPatterns: [pattern], handler })] };
    const result = defineAppCapabilities(source as unknown as AppCapabilities);
    (source.routes[0] as Loose).label = "Changed";
    expect(result.routes[0]?.label).toBe("Home");
    expect(Object.isFrozen(result.routes[0])).toBe(true);
    expect(Object.isFrozen(result.actions[0]?.input.properties)).toBe(true);
    expect(Object.isFrozen(handler)).toBe(false);
    pattern.lastIndex = 3;
    const copy = result.actions[0]?.claimPatterns?.[0];
    expect(copy).not.toBe(pattern);
    expect(copy?.lastIndex).toBe(0);
    expect(copy?.test("did it")).toBe(true);
  });
});

describe("resolveCapabilityView", () => {
  it("only reuses compiled screens and views from a registered snapshot", () => {
    const tabs = ["summary"];
    const route = Object.freeze({ ...registry().routes[0]!, query: Object.freeze({ tab: tabs }) });
    const raw = { appName: "App", routes: [route], actions: [] };
    const view = resolveCapabilityView(raw);
    const registered = defineAppCapabilities(raw);
    expect(defineAppCapabilities(registered)).toBe(registered);
    expect(buildAppLink(view, ORIGIN, route.id, { tab: "summary" }).path).toContain("summary");
    tabs[0] = "detail";
    expect(buildAppLink(view, ORIGIN, route.id, { tab: "detail" }).path).toContain("detail");
    expect(buildAppLink(resolveCapabilityView(registered), ORIGIN, route.id, { tab: "summary" }).path).toContain("summary");
  });

  const ids = (options: Parameters<typeof resolveCapabilityView>[1]) => {
    const view = resolveCapabilityView(registry(), options);
    return { screens: view.screens.map(({ id }) => id), actions: view.actions.map(({ id }) => id) };
  };

  it("filters commerce, channels, shared rooms, and actions whose screen is gone", () => {
    expect(ids({}).screens).toEqual(["vault", "report", "chart", "offers", "privacy"]);
    expect(ids({ commerceFree: true }).screens).not.toContain("offers");
    expect(ids({ commerceFree: true }).actions).not.toContain("buy_plan");
    expect(ids({ channel: "atum_panel" }).screens).not.toContain("chart");
    expect(ids({ shared: true })).toEqual({ screens: ids({}).screens, actions: [] });
    const onlyOnWeb = define({
      routes: [screen({ channels: ["web"] })],
      actions: [action({ screen: "home" }), handoff({ id: "go_home" })],
    });
    expect(resolveCapabilityView(onlyOnWeb, { channel: "zalo" }).actions).toEqual([]);
  });

  it("rejects an unknown channel or locale from JavaScript callers", () => {
    expect(() => ids({ channel: "fax" as never })).toThrow(TypeError);
    expect(() => ids({ locale: "fr" as never })).toThrow(TypeError);
  });
});

describe("buildAppLink", () => {
  const view = resolveCapabilityView(registry());

  it("builds canonical links from checked values only", () => {
    expect(buildAppLink(view, ORIGIN, "vault")).toEqual({
      screenId: "vault", label: "Kho hồ sơ", path: "/kho-ho-so", url: `${ORIGIN}/kho-ho-so`, atumRouteId: "vault", commerce: false,
    });
    expect(buildAppLink(view, ORIGIN, "report", { report: REPORT_ID, tab: "detail" }).url).toBe(`${ORIGIN}/bao-cao/${REPORT_ID}?tab=detail`);
    expect(buildAppLink(view, ORIGIN, "chart", { symbol: "FPT" }).path).toBe("/thi-truong#stock=FPT");
    expect(buildAppLink(view, ORIGIN, "offers").commerce).toBe(true);
  });

  it.each<[string, string, string, Record<string, string>]>([
    ["a hidden or unknown screen", ORIGIN, "nowhere", {}],
    ["an http origin", "http://app.example.test", "vault", {}],
    ["an origin with a path", `${ORIGIN}/x`, "vault", {}],
    ["an origin with a trailing slash", `${ORIGIN}/`, "vault", {}],
    ["an origin with credentials", "https://a:b@app.example.test", "vault", {}],
    ["a missing param", ORIGIN, "report", {}],
    ["a param that fails its pattern", ORIGIN, "report", { report: "../admin" }],
    ["an extra param", ORIGIN, "vault", { next: "x" }],
    ["a query value outside its list", ORIGIN, "report", { report: REPORT_ID, tab: "admin" }],
    ["a ticker with a suffix", ORIGIN, "chart", { symbol: "FPT&token=1" }],
  ])("rejects %s", (_name, origin, id, params) => {
    expect(() => buildAppLink(view, origin, id, params)).toThrow(TypeError);
  });

  it("does not let a loose app pattern admit path structure, partial matches or stale state", () => {
    const loose = resolveCapabilityView(define({
      routes: [screen({ path: "/a/:id", params: { id: /.+/g } }), screen({ id: "partial", path: "/b/:id", params: { id: /[a-z]+/ } })],
    }));
    for (const id of ["..", ".", "a/b", "a\\b", "%2e%2e", "a?b", "a#b", "a b", "a\u200bb"]) {
      expect(() => buildAppLink(loose, ORIGIN, "home", { id }), id).toThrow(TypeError);
    }
    expect(() => buildAppLink(loose, ORIGIN, "partial", { id: "abc1" })).toThrow(TypeError);
    for (let round = 0; round < 3; round += 1) {
      expect(buildAppLink(loose, ORIGIN, "home", { id: "ok" }).path).toBe("/a/ok");
    }
  });
});
