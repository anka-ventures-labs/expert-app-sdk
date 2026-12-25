import type { AppNavigationMap, AppRouteDefinition } from "./app-navigation.js";
import {
  defineActionInputSchema,
  forbiddenInputNameReason,
  isPlainObject,
  isReservedKey,
  type ActionInputSchema,
} from "./action-schema.js";
import { exactHttpsOrigin } from "./proxy.js";
import { findCredentialLeak } from "./credential-scan.js";
import type { MaybePromise, OrdinaryPrivateScope } from "./types.js";

export type { ActionInputProperty, ActionInputSchema } from "./action-schema.js";

export type AppLocale = "vi" | "en";
export type AppChannel = "web" | "atum_bot" | "atum_panel" | "telegram" | "zalo";
export type Localized = string | { readonly vi: string; readonly en: string };
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

/** A screen is a v0.2 route plus optional, additive fields. */
export interface AppScreenDefinition extends AppRouteDefinition {
  readonly params?: Readonly<Record<string, "uuid" | "slug" | "ticker" | RegExp>>;
  readonly query?: Readonly<Record<string, readonly string[] | RegExp>>;
  readonly fragment?: string;
  readonly atumRouteId?: string;
  readonly channels?: readonly AppChannel[];
  readonly howTo?: readonly string[];
  readonly localized?: Partial<
    Record<AppLocale, Partial<Pick<AppRouteDefinition, "label" | "description" | "whenToSuggest">> & { readonly howTo?: readonly string[] }>
  >;
  readonly guideId?: string;
}

export type ActionPolicy = "execute_now" | "confirm_first" | "handoff_only";
export type ActionEffect =
  | "read" | "create" | "update" | "opt_out" | "delete" | "spend" | "external_send" | "opt_in" | "identity" | "payment";

export interface ActionExecutionContext<THost> {
  readonly scope: OrdinaryPrivateScope;
  readonly channel: AppChannel;
  readonly locale: AppLocale;
  readonly commerceFree: boolean;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal | undefined;
  readonly host: THost;
}

export type ActionOutcome =
  | { readonly status: "ok"; readonly summary: Localized; readonly data?: JsonObject; readonly screen?: { readonly id: string; readonly params?: Readonly<Record<string, string>> } }
  | { readonly status: "needs_input"; readonly message: Localized; readonly missing: readonly string[] }
  | { readonly status: "refused"; readonly reason: Localized; readonly handoffScreen?: string }
  | { readonly status: "failed"; readonly retryable: boolean }
  | { readonly status: "uncertain" };

export interface ActionConfirmationSummary {
  readonly title: Localized;
  readonly lines: readonly Localized[];
  readonly cost?: Localized;
}

interface ActionBase {
  readonly id: string;
  readonly label: Localized;
  readonly description: string;
  readonly whenToUse: string;
  readonly effect: ActionEffect;
  readonly input: ActionInputSchema;
  readonly publicData?: ActionInputSchema;
  readonly commerce?: boolean;
  readonly channels?: readonly AppChannel[];
  readonly screen?: string;
  readonly howTo?: readonly string[];
  readonly claimPatterns?: readonly RegExp[];
}

export interface ExecuteNowAction<THost> extends ActionBase {
  readonly policy: "execute_now";
  readonly effect: "read" | "create" | "update" | "opt_out";
  readonly handler: (input: JsonObject, context: ActionExecutionContext<THost>) => MaybePromise<ActionOutcome>;
}

export interface ConfirmFirstAction<THost> extends ActionBase {
  readonly policy: "confirm_first";
  readonly effect: Exclude<ActionEffect, "opt_in" | "identity" | "payment">;
  readonly claimPatterns: readonly RegExp[];
  readonly prepare: (
    input: JsonObject,
    context: ActionExecutionContext<THost>,
  ) => MaybePromise<{ readonly summary: ActionConfirmationSummary; readonly fingerprint: string }>;
  readonly ttlSeconds?: number;
  readonly handler: (
    input: JsonObject,
    context: ActionExecutionContext<THost> & { readonly expectedFingerprint: string },
  ) => MaybePromise<ActionOutcome>;
}

export interface HandoffOnlyAction extends ActionBase {
  readonly policy: "handoff_only";
  readonly claimPatterns: readonly RegExp[];
  readonly handoff: {
    readonly screen: string;
    readonly reason: Localized;
    readonly params?: (input: JsonObject) => Readonly<Record<string, string>>;
  };
  readonly handler?: never;
  readonly prepare?: never;
}

export type AppActionDefinition<THost = unknown> =
  | ExecuteNowAction<THost>
  | ConfirmFirstAction<THost>
  | HandoffOnlyAction;

export interface AppCapabilities<THost = unknown> extends AppNavigationMap {
  readonly routes: readonly AppScreenDefinition[];
  readonly actions: readonly AppActionDefinition<THost>[];
  readonly navigateToolName?: string;
}

export interface CapabilityViewOptions {
  readonly commerceFree?: boolean;
  readonly channel?: AppChannel;
  readonly locale?: AppLocale;
  readonly shared?: boolean;
}

export interface CapabilityView<THost = unknown> {
  readonly appName: string;
  readonly supportPolicy?: string;
  readonly options: Required<CapabilityViewOptions>;
  readonly navigateToolName: string;
  readonly screens: readonly AppScreenDefinition[];
  readonly actions: readonly AppActionDefinition<THost>[];
}

export interface VerifiedAppLink {
  readonly screenId: string;
  readonly label: string;
  readonly path: string;
  readonly url: string;
  readonly atumRouteId?: string;
  readonly commerce: boolean;
}

export const DEFAULT_NAVIGATE_TOOL_NAME = "open_app_screen";
const DEFAULT_TTL_SECONDS = 600;
const MAX_TTL_SECONDS = 3600;
const MAX_PARAM_LENGTH = 200;

const CHANNELS: ReadonlySet<string> = new Set<AppChannel>(["web", "atum_bot", "atum_panel", "telegram", "zalo"]);
const POLICY_RANK: Readonly<Record<ActionPolicy, number>> = { execute_now: 0, confirm_first: 1, handoff_only: 2 };
const EFFECT_FLOOR: Readonly<Record<ActionEffect, ActionPolicy>> = {
  read: "execute_now", create: "execute_now", update: "execute_now", opt_out: "execute_now",
  delete: "confirm_first", spend: "confirm_first", external_send: "confirm_first",
  opt_in: "handoff_only", identity: "handoff_only", payment: "handoff_only",
};
const ACTION_ID = /^[a-z][a-z0-9_]{1,47}$/;
const SCREEN_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ATUM_ROUTE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const QUERY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const STATIC_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const FRAGMENT_TEMPLATE = /^[A-Za-z0-9._~=&:-]+$/;
const FRAGMENT_PARAM = /:([A-Za-z][A-Za-z0-9_]*)/g;
const DISALLOWED_LINK_CHARS = /[/\\%?#&=\s\p{Cc}\p{Cf}]/u;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;
const LOCALIZED_KEYS: ReadonlySet<string> = new Set(["label", "description", "whenToSuggest", "howTo"]);
const LINK_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  "t", "token", "access_token", "refresh_token", "id_token", "token_hash", "code", "otp",
  "magic", "session", "sig", "signature", "key", "secret", "password", "auth",
]);
const PARAM_PATTERNS: Readonly<Record<"uuid" | "slug" | "ticker", RegExp>> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  ticker: /^[A-Z][A-Z0-9]{0,9}(?:\.[A-Z]{1,4})?$/,
};

interface CompiledScreen {
  readonly requiredParams: readonly string[];
  readonly pathParts: readonly string[];
  readonly paramCheck: ReadonlyMap<string, (value: string) => boolean>;
  readonly queryCheck: ReadonlyMap<string, (value: string) => boolean>;
  readonly queryKeys: readonly string[];
  readonly labelSafe: boolean;
}
interface CompiledView<THost> {
  readonly screenById: ReadonlyMap<string, AppScreenDefinition>;
  readonly actionById: ReadonlyMap<string, AppActionDefinition<THost>>;
}

const COMPILED_CAPS = new WeakMap<object, Map<string, CapabilityView<unknown>>>();
const COMPILED_SCREENS = new WeakMap<object, CompiledScreen>();
const COMPILED_VIEWS = new WeakMap<object, CompiledView<unknown>>();

function fail(where: string, problem: string): never {
  throw new TypeError(`defineAppCapabilities: ${where} ${problem}`);
}

function requireText(value: unknown, where: string): void {
  if (typeof value !== "string" || value.trim() === "") fail(where, "must be a non-empty string");
}

function copyLocalized(value: unknown, where: string): Localized {
  if (typeof value === "string") { requireText(value, where); return value; }
  if (!isPlainObject(value)) fail(where, "must be a string or { vi, en }");
  requireText(value.vi, `${where}.vi`);
  requireText(value.en, `${where}.en`);
  return Object.freeze({ vi: value.vi as string, en: value.en as string });
}

function copyTextList(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value)) fail(where, "must be a list");
  for (let i = 0; i < value.length; i += 1) requireText(value[i], `${where}[${i}]`);
  return Object.freeze([...(value as string[])]);
}

function copyChannels(value: unknown, where: string): readonly AppChannel[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((e) => typeof e !== "string" || !CHANNELS.has(e))) {
    fail(where, "must be a non-empty list of known channels");
  }
  return Object.freeze([...(value as AppChannel[])]);
}

const copyRegExp = (value: RegExp) => new RegExp(value.source, value.flags);

function compileWholeMatcher(pattern: RegExp): (value: string) => boolean {
  const raw = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  const anchored = new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace(/[gym]/g, ""));
  return (value) => {
    const m = raw.exec(value);
    return (m !== null && m.index === 0 && m[0].length === value.length) || anchored.test(value);
  };
}

const isPlainLinkValue = (v: string) => v !== "." && v !== ".." && !DISALLOWED_LINK_CHARS.test(v);

function fragmentParamNames(fragment: string | undefined): string[] {
  if (fragment === undefined) return [];
  const names: string[] = [];
  FRAGMENT_PARAM.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = FRAGMENT_PARAM.exec(fragment)) !== null; ) names.push(m[1]!);
  return names;
}

function compileScreen(screen: AppScreenDefinition, labelSafe: boolean): CompiledScreen {
  const pathParts = screen.path.split("/");
  const required = new Set<string>();
  for (const seg of pathParts) if (seg.startsWith(":")) required.add(seg.slice(1));
  for (const name of fragmentParamNames(screen.fragment)) required.add(name);

  const paramCheck = new Map<string, (value: string) => boolean>();
  for (const [name, pattern] of Object.entries(screen.params ?? {})) {
    const test = pattern instanceof RegExp ? compileWholeMatcher(pattern) : (v: string) => PARAM_PATTERNS[pattern].test(v);
    paramCheck.set(name, (value) => isPlainLinkValue(value) && test(value));
  }
  const queryCheck = new Map<string, (value: string) => boolean>();
  const queryKeys: string[] = [];
  for (const [name, allowed] of Object.entries(screen.query ?? {})) {
    queryKeys.push(name);
    if (allowed instanceof RegExp) {
      const test = compileWholeMatcher(allowed);
      queryCheck.set(name, (value) => !CONTROL_OR_FORMAT.test(value) && test(value));
    } else {
      const set = new Set(allowed);
      queryCheck.set(name, (value) => set.has(value));
    }
  }
  return { requiredParams: Object.freeze([...required]), pathParts, paramCheck, queryCheck, queryKeys, labelSafe };
}

function getCompiledScreen(screen: AppScreenDefinition): CompiledScreen {
  const cached = COMPILED_SCREENS.get(screen);
  if (cached) return cached;
  const compiled = compileScreen(screen, false);
  if (
    Object.isFrozen(screen) &&
    (!screen.params || Object.isFrozen(screen.params)) &&
    (!screen.query || Object.isFrozen(screen.query))
  ) {
    COMPILED_SCREENS.set(screen, compiled);
  }
  return compiled;
}

function getCompiledView<THost>(view: CapabilityView<THost>): CompiledView<THost> {
  const cached = COMPILED_VIEWS.get(view);
  if (cached) return cached as CompiledView<THost>;
  const compiled: CompiledView<THost> = {
    screenById: new Map(view.screens.map((s) => [s.id, s])),
    actionById: new Map(view.actions.map((a) => [a.id, a])),
  };
  if (Object.isFrozen(view) && Object.isFrozen(view.screens) && Object.isFrozen(view.actions)) {
    COMPILED_VIEWS.set(view, compiled as CompiledView<unknown>);
  }
  return compiled;
}

export const lookupViewScreen = <THost>(view: CapabilityView<THost>, screenId: string) =>
  getCompiledView(view).screenById.get(screenId);

export const lookupViewAction = <THost>(view: CapabilityView<THost>, actionId: string) =>
  getCompiledView(view).actionById.get(actionId);

function checkLinkName(name: string, where: string): void {
  if (isReservedKey(name) || name === "screen") fail(where, `uses the reserved name "${name}"`);
  if (LINK_CREDENTIAL_NAMES.has(name.toLowerCase())) fail(where, `uses the credential-like name "${name}"`);
  if (forbiddenInputNameReason(name)) fail(where, `uses the server-owned name "${name}"; pick a neutral placeholder`);
}

function copyScreen(raw: AppScreenDefinition, index: number): AppScreenDefinition {
  if (!isPlainObject(raw)) fail(`routes[${index}]`, "must be an object");
  const where = `screen "${String(raw.id)}"`;
  if (typeof raw.id !== "string" || !SCREEN_ID.test(raw.id) || isReservedKey(raw.id)) fail(where, "has an invalid or reserved id");
  requireText(raw.label, `${where} label`);
  requireText(raw.description, `${where} description`);
  requireText(raw.whenToSuggest, `${where} whenToSuggest`);
  if (raw.commerceOnly !== undefined && typeof raw.commerceOnly !== "boolean") fail(where, "commerceOnly must be a boolean");
  if (typeof raw.path !== "string" || !raw.path.startsWith("/")) fail(where, "path must start with /");
  if (findCredentialLeak(raw.path)) fail(where, "path may not contain a login or credential");

  const used = new Set<string>();
  if (raw.path !== "/") {
    for (const seg of raw.path.slice(1).split("/")) {
      if (seg.startsWith(":")) {
        const name = seg.slice(1);
        if (!PARAM_NAME.test(name)) fail(where, `path has an invalid segment "${seg}"`);
        used.add(name);
      } else if (!STATIC_SEGMENT.test(seg) || seg === "." || seg === "..") {
        fail(where, `path has an invalid segment "${seg}"`);
      }
    }
  }
  if (raw.fragment !== undefined) {
    if (typeof raw.fragment !== "string" || !FRAGMENT_TEMPLATE.test(raw.fragment)) fail(where, "fragment is not a plain template");
    for (const pair of raw.fragment.split("&")) {
      const eq = pair.indexOf("=");
      if (eq > 0) checkLinkName(pair.slice(0, eq), `${where} fragment`);
    }
    for (const name of fragmentParamNames(raw.fragment)) used.add(name);
  }
  const params = raw.params ?? {};
  if (!isPlainObject(params)) fail(where, "params must be an object");
  for (const name of used) if (!Object.hasOwn(params, name)) fail(where, `uses undeclared param ":${name}"`);
  const paramsCopy: Record<string, "uuid" | "slug" | "ticker" | RegExp> = {};
  for (const [name, pattern] of Object.entries(params)) {
    if (!PARAM_NAME.test(name)) fail(where, `has an invalid param name "${name}"`);
    checkLinkName(name, `${where} params`);
    if (!used.has(name)) fail(where, `declares unused param "${name}"`);
    if (pattern instanceof RegExp) paramsCopy[name] = copyRegExp(pattern);
    else if (typeof pattern === "string" && Object.hasOwn(PARAM_PATTERNS, pattern)) paramsCopy[name] = pattern as "uuid" | "slug" | "ticker";
    else fail(where, `param "${name}" has an unknown pattern`);
  }
  const query = raw.query ?? {};
  if (!isPlainObject(query)) fail(where, "query must be an object");
  const queryCopy: Record<string, readonly string[] | RegExp> = {};
  for (const [name, allowed] of Object.entries(query)) {
    if (!QUERY_NAME.test(name) || Object.hasOwn(params, name)) fail(where, `has an invalid or duplicate query key "${name}"`);
    checkLinkName(name, `${where} query`);
    if (allowed instanceof RegExp) queryCopy[name] = copyRegExp(allowed);
    else {
      const list = copyTextList(allowed, `${where} query.${name}`);
      if (list.length === 0) fail(where, `query.${name} allows no value`);
      queryCopy[name] = list;
    }
  }
  if (raw.atumRouteId !== undefined && !(typeof raw.atumRouteId === "string" && ATUM_ROUTE_ID.test(raw.atumRouteId))) {
    fail(where, "has an invalid atumRouteId");
  }
  if (raw.guideId !== undefined) requireText(raw.guideId, `${where} guideId`);

  let localized: AppScreenDefinition["localized"];
  if (raw.localized !== undefined) {
    if (!isPlainObject(raw.localized)) fail(where, "localized must be an object");
    const copy: Record<string, unknown> = {};
    for (const [locale, text] of Object.entries(raw.localized)) {
      if ((locale !== "vi" && locale !== "en") || !isPlainObject(text)) fail(where, `localized has an unknown locale "${locale}"`);
      if (Object.keys(text).some((k) => !LOCALIZED_KEYS.has(k))) fail(where, "localized overrides may contain only text fields");
      for (const k of ["label", "description", "whenToSuggest"] as const) {
        if (text[k] !== undefined) requireText(text[k], `${where} localized.${locale}.${k}`);
      }
      copy[locale] = Object.freeze({
        ...text,
        ...(text.howTo === undefined ? {} : { howTo: copyTextList(text.howTo, `${where} localized.${locale}.howTo`) }),
      });
    }
    localized = Object.freeze(copy) as AppScreenDefinition["localized"];
  }
  return Object.freeze({
    ...raw,
    ...(raw.params === undefined ? {} : { params: Object.freeze(paramsCopy) }),
    ...(raw.query === undefined ? {} : { query: Object.freeze(queryCopy) }),
    ...(raw.channels === undefined ? {} : { channels: copyChannels(raw.channels, `${where} channels`) }),
    ...(raw.howTo === undefined ? {} : { howTo: copyTextList(raw.howTo, `${where} howTo`) }),
    ...(localized === undefined ? {} : { localized }),
  });
}

function copyAction<THost>(
  raw: AppActionDefinition<THost>,
  index: number,
  screens: ReadonlyMap<string, AppScreenDefinition>,
): AppActionDefinition<THost> {
  if (!isPlainObject(raw)) fail(`actions[${index}]`, "must be an object");
  const action = raw as unknown as Record<string, unknown>;
  const where = `action "${String(action.id)}"`;
  if (typeof action.id !== "string" || !ACTION_ID.test(action.id) || isReservedKey(action.id)) fail(where, "has an invalid or reserved id");
  const label = copyLocalized(action.label, `${where} label`);
  requireText(action.description, `${where} description`);
  requireText(action.whenToUse, `${where} whenToUse`);
  const { effect, policy } = action;
  if (typeof effect !== "string" || !Object.hasOwn(EFFECT_FLOOR, effect)) fail(where, "has an unknown effect");
  if (typeof policy !== "string" || !Object.hasOwn(POLICY_RANK, policy)) fail(where, "has an unknown policy");
  const floor = EFFECT_FLOOR[effect as ActionEffect];
  if (POLICY_RANK[policy as ActionPolicy] < POLICY_RANK[floor]) {
    fail(where, `has effect "${effect}", which needs policy "${floor}" or stricter`);
  }
  if (action.commerce !== undefined && typeof action.commerce !== "boolean") fail(where, "commerce must be a boolean");
  if (effect === "payment" && action.commerce !== true) fail(where, 'has effect "payment" and must set commerce: true');
  if (effect === "spend" && action.commerce === undefined) fail(where, 'has effect "spend" and must set commerce explicitly');

  const checkScreen = (id: unknown, field: string) => {
    const screen = typeof id === "string" ? screens.get(id) : undefined;
    if (!screen) fail(where, `${field} names an unknown screen`);
    if (screen.commerceOnly && action.commerce !== true) fail(where, `${field} links a commerceOnly screen, so commerce must be true`);
  };
  if (action.screen !== undefined) checkScreen(action.screen, "screen");

  let claimPatterns: readonly RegExp[] | undefined;
  if (action.claimPatterns !== undefined) {
    if (!Array.isArray(action.claimPatterns) || action.claimPatterns.some((p) => !(p instanceof RegExp))) {
      fail(where, "claimPatterns must be a list of regular expressions");
    }
    claimPatterns = Object.freeze((action.claimPatterns as RegExp[]).map(copyRegExp));
  }
  if ((effect !== "read" || policy !== "execute_now") && !claimPatterns?.length) {
    fail(where, "needs claimPatterns: every write, proposal and handoff must be checkable");
  }

  let handoff: HandoffOnlyAction["handoff"] | undefined;
  if (policy === "handoff_only") {
    if (action.handler !== undefined || action.prepare !== undefined) fail(where, "is handoff_only and must not have a handler");
    if (!isPlainObject(action.handoff)) fail(where, "is handoff_only and needs handoff");
    checkScreen(action.handoff.screen, "handoff.screen");
    if (action.handoff.params !== undefined && typeof action.handoff.params !== "function") fail(where, "handoff.params must be a function");
    handoff = Object.freeze({ ...action.handoff, reason: copyLocalized(action.handoff.reason, `${where} handoff.reason`) }) as HandoffOnlyAction["handoff"];
  } else {
    if (typeof action.handler !== "function") fail(where, "needs a handler");
    if (action.handoff !== undefined) fail(where, "has handoff but is not handoff_only");
    if (policy === "confirm_first") {
      if (typeof action.prepare !== "function") fail(where, "is confirm_first and needs prepare");
      const ttl = action.ttlSeconds;
      if (ttl !== undefined && !(typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_TTL_SECONDS)) {
        fail(where, `ttlSeconds must be between 1 and ${MAX_TTL_SECONDS}`);
      }
    } else if (action.prepare !== undefined) fail(where, "has prepare but is not confirm_first");
  }
  return Object.freeze({
    ...raw,
    label,
    input: defineActionInputSchema(action.input, `${where} input`),
    ...(action.publicData === undefined ? {} : { publicData: defineActionInputSchema(action.publicData, `${where} publicData`) }),
    ...(action.channels === undefined ? {} : { channels: copyChannels(action.channels, `${where} channels`) }),
    ...(action.howTo === undefined ? {} : { howTo: copyTextList(action.howTo, `${where} howTo`) }),
    ...(claimPatterns === undefined ? {} : { claimPatterns }),
    ...(handoff === undefined ? {} : { handoff }),
  }) as AppActionDefinition<THost>;
}

/**
 * The single registry of what an app has and what its assistant may do.
 * Copies, checks and freezes the data; throws on the first unsafe definition.
 */
export function defineAppCapabilities<THost>(capabilities: AppCapabilities<THost>): AppCapabilities<THost> {
  if (typeof capabilities === "object" && capabilities !== null && COMPILED_CAPS.has(capabilities)) return capabilities;
  if (!isPlainObject(capabilities)) fail("registry", "must be an object");
  requireText(capabilities.appName, "appName");
  if (capabilities.supportPolicy !== undefined) requireText(capabilities.supportPolicy, "supportPolicy");
  const navigateToolName: unknown = capabilities.navigateToolName ?? DEFAULT_NAVIGATE_TOOL_NAME;
  if (typeof navigateToolName !== "string" || !ACTION_ID.test(navigateToolName) || isReservedKey(navigateToolName)) {
    fail("navigateToolName", "is invalid");
  }
  if (!Array.isArray(capabilities.routes)) fail("routes", "must be a list");
  if (!Array.isArray(capabilities.actions)) fail("actions", "must be a list");

  const routes = (capabilities.routes as readonly AppScreenDefinition[]).map(copyScreen);
  const screens = new Map<string, AppScreenDefinition>();
  for (const screen of routes) {
    if (screens.has(screen.id)) fail(`screen "${screen.id}"`, "is declared twice");
    screens.set(screen.id, screen);
  }
  const actionIds = new Set<string>([navigateToolName]);
  const actions = (capabilities.actions as readonly AppActionDefinition<THost>[]).map((raw, i) => {
    const action = copyAction(raw, i, screens);
    if (actionIds.has(action.id)) fail(`action "${action.id}"`, "reuses a tool name");
    actionIds.add(action.id);
    return action;
  });
  if (
    findCredentialLeak([
      capabilities.appName,
      capabilities.supportPolicy,
      routes,
      actions.map(({ label, description, whenToUse, howTo, input, ...a }) => [
        label, description, whenToUse, howTo, input, a.policy === "handoff_only" ? a.handoff.reason : undefined,
      ]),
    ])
  ) {
    fail("registry", "contains credentials in public content");
  }
  for (const screen of routes) COMPILED_SCREENS.set(screen, compileScreen(screen, true));
  const frozen = Object.freeze({ ...capabilities, routes: Object.freeze(routes), actions: Object.freeze(actions) });
  COMPILED_CAPS.set(frozen, new Map());
  return frozen;
}

/**
 * The only filter. Prompt, tools, dispatch, links and chips all read the view,
 * so nothing hidden here can reappear in one of them.
 */
export function resolveCapabilityView<THost>(
  capabilities: AppCapabilities<THost>,
  options: CapabilityViewOptions = {},
): CapabilityView<THost> {
  const commerceFree = options.commerceFree ?? false;
  const channel = options.channel ?? "web";
  const locale = options.locale ?? "vi";
  const shared = options.shared ?? false;
  if (typeof commerceFree !== "boolean" || typeof shared !== "boolean") throw new TypeError("commerceFree and shared must be booleans");
  if (!CHANNELS.has(channel)) throw new TypeError("Unknown capability channel");
  if (locale !== "vi" && locale !== "en") throw new TypeError("Unknown capability locale");

  const cache = COMPILED_CAPS.get(capabilities);
  const cacheKey = `${commerceFree ? 1 : 0}${shared ? 1 : 0}:${channel}:${locale}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached as CapabilityView<THost>;

  const screens: AppScreenDefinition[] = [];
  const screenById = new Map<string, AppScreenDefinition>();
  for (const screen of capabilities.routes) {
    if ((commerceFree && screen.commerceOnly) || (screen.channels && !screen.channels.includes(channel))) continue;
    const text = screen.localized?.[locale];
    let out = screen;
    if (text) {
      out = Object.freeze({ ...screen, ...text });
      const base = COMPILED_SCREENS.get(screen);
      if (base) COMPILED_SCREENS.set(out, base);
    }
    screens.push(out);
    screenById.set(out.id, out);
  }
  const actions: AppActionDefinition<THost>[] = [];
  const actionById = new Map<string, AppActionDefinition<THost>>();
  if (!shared) {
    for (const action of capabilities.actions) {
      if (
        (commerceFree && action.commerce) ||
        (action.channels && !action.channels.includes(channel)) ||
        (action.screen !== undefined && !screenById.has(action.screen)) ||
        (action.policy === "handoff_only" && !screenById.has(action.handoff.screen))
      ) continue;
      actions.push(action);
      actionById.set(action.id, action);
    }
  }
  const view: CapabilityView<THost> = Object.freeze({
    appName: capabilities.appName,
    ...(capabilities.supportPolicy === undefined ? {} : { supportPolicy: capabilities.supportPolicy }),
    options: Object.freeze({ commerceFree, channel, locale, shared }),
    navigateToolName: capabilities.navigateToolName ?? DEFAULT_NAVIGATE_TOOL_NAME,
    screens: Object.freeze(screens),
    actions: Object.freeze(actions),
  });
  COMPILED_VIEWS.set(view, { screenById, actionById } as CompiledView<unknown>);
  cache?.set(cacheKey, view as CapabilityView<unknown>);
  return view;
}

export function localize(text: Localized, locale: AppLocale): string {
  return typeof text === "string" ? text : text[locale];
}

export class AppLinkError extends TypeError {
  override readonly name = "AppLinkError";
  constructor(readonly field: string, readonly code: string) {
    super(`App link rejected: ${field}:${code}`);
  }
}

/** Params a link to this screen must have. */
export function requiredScreenParams(screen: AppScreenDefinition): readonly string[] {
  return getCompiledScreen(screen).requiredParams;
}

/**
 * Build the only kind of URL this package will show a user: a visible screen of
 * this app, on the app's own canonical origin, with every value checked.
 */
export function buildAppLink<THost>(
  view: CapabilityView<THost>,
  origin: string,
  screenId: string,
  params: Readonly<Record<string, string>> = {},
): VerifiedAppLink {
  const canonical = exactHttpsOrigin(origin);
  if (canonical === null || canonical !== origin) throw new AppLinkError("origin", "not_canonical");
  const screen = getCompiledView(view).screenById.get(screenId);
  if (!screen) throw new AppLinkError("screen", "not_available");
  if (!isPlainObject(params)) throw new AppLinkError("params", "type");

  const compiled = getCompiledScreen(screen);
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(params)) {
    const check = compiled.paramCheck.get(name) ?? compiled.queryCheck.get(name);
    if (!check) throw new AppLinkError("params", "unexpected_field");
    if (typeof value !== "string" || value === "" || value.length > MAX_PARAM_LENGTH) throw new AppLinkError(name, "type");
    if (!check(value) || findCredentialLeak(value) !== null) throw new AppLinkError(name, "pattern");
    values.set(name, value);
  }
  for (const name of compiled.requiredParams) if (!values.has(name)) throw new AppLinkError(name, "required");

  const pathname = compiled.pathParts
    .map((seg) => (seg.startsWith(":") ? encodeURIComponent(values.get(seg.slice(1))!) : seg))
    .join("/");
  let search = "";
  if (compiled.queryKeys.length > 0 && values.size > 0) {
    const query = new URLSearchParams();
    for (const name of compiled.queryKeys) {
      const value = values.get(name);
      if (value !== undefined) query.set(name, value);
    }
    search = query.toString();
  }
  const fragment = screen.fragment?.replace(FRAGMENT_PARAM, (_, name: string) => encodeURIComponent(values.get(name)!));
  const path = `${pathname}${search ? `?${search}` : ""}${fragment ? `#${fragment}` : ""}`;
  const url = new URL(path, canonical);
  if (findCredentialLeak(url.href) || (!compiled.labelSafe && findCredentialLeak(screen.label))) {
    throw new AppLinkError("url", "credential");
  }
  if (url.origin !== canonical || url.pathname !== pathname || url.href !== `${canonical}${path}`) {
    throw new AppLinkError("url", "not_same_origin");
  }
  return Object.freeze({
    screenId: screen.id,
    label: screen.label,
    path,
    url: url.href,
    ...(screen.atumRouteId === undefined ? {} : { atumRouteId: screen.atumRouteId }),
    commerce: screen.commerceOnly === true,
  });
}

export function confirmationTtlSeconds(action: { readonly ttlSeconds?: number }): number {
  return action.ttlSeconds ?? DEFAULT_TTL_SECONDS;
}
