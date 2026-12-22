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
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

/** A screen is a v0.2 route plus optional, additive fields. */
export interface AppScreenDefinition extends AppRouteDefinition {
  /** Every `:name` in `path` or `fragment` must be declared here. All are required in a link. */
  readonly params?: Readonly<Record<string, "uuid" | "slug" | "ticker" | RegExp>>;
  /** Plain, optional query keys the bot may set, each with its allowed values. */
  readonly query?: Readonly<Record<string, readonly string[] | RegExp>>;
  /** Hash template, e.g. "stock=:symbol" or "atum-memory". */
  readonly fragment?: string;
  /** Atum panel `route_id` for this screen (must match the app's panel.json). */
  readonly atumRouteId?: string;
  /** Channels where this screen may be suggested. Default: all. */
  readonly channels?: readonly AppChannel[];
  /** Ordered manual steps, so the bot can explain how to do it by hand. */
  readonly howTo?: readonly string[];
  /** Per-locale overrides of the text fields. */
  readonly localized?: Partial<
    Record<
      AppLocale,
      Partial<Pick<AppRouteDefinition, "label" | "description" | "whenToSuggest">> & {
        readonly howTo?: readonly string[];
      }
    >
  >;
  /** Host walkthrough id returned with a navigation receipt. */
  readonly guideId?: string;
}

export type ActionPolicy = "execute_now" | "confirm_first" | "handoff_only";

export type ActionEffect =
  | "read"
  | "create"
  | "update"
  | "opt_out"
  | "delete"
  | "spend"
  | "external_send"
  | "opt_in"
  | "identity"
  | "payment";

export interface ActionExecutionContext<THost> {
  /** Built by the server after its own authentication. Never from model output. */
  readonly scope: OrdinaryPrivateScope;
  readonly channel: AppChannel;
  readonly locale: AppLocale;
  readonly commerceFree: boolean;
  /** Stable for one logical execution. Handlers pass it to their own writes. */
  readonly idempotencyKey: string;
  readonly signal: AbortSignal | undefined;
  /** App services: repositories, database clients, loggers. */
  readonly host: THost;
}

export type ActionOutcome =
  | {
      readonly status: "ok";
      readonly summary: Localized;
      readonly data?: JsonObject;
      readonly screen?: {
        readonly id: string;
        readonly params?: Readonly<Record<string, string>>;
      };
    }
  | {
      readonly status: "needs_input";
      readonly message: Localized;
      readonly missing: readonly string[];
    }
  | { readonly status: "refused"; readonly reason: Localized; readonly handoffScreen?: string }
  /** A proven no-write failure. Throw, or return `uncertain`, when a write may have happened. */
  | { readonly status: "failed"; readonly retryable: boolean }
  | { readonly status: "uncertain" };

export interface ActionConfirmationSummary {
  readonly title: Localized;
  /** Server-computed lines: what will change, for whom, and any cost. */
  readonly lines: readonly Localized[];
  /** Server-computed cost text. Never derived from model input. */
  readonly cost?: Localized;
}

interface ActionBase {
  /** Also the tool name. /^[a-z][a-z0-9_]{1,47}$/ */
  readonly id: string;
  readonly label: Localized;
  /** Model-facing: what it does. */
  readonly description: string;
  /** Model-facing: when to call it. */
  readonly whenToUse: string;
  readonly effect: ActionEffect;
  readonly input: ActionInputSchema;
  /** Closed scalar allowlist for public result data. Omit to expose only summary and link. */
  readonly publicData?: ActionInputSchema;
  /** Shows a price or leads to a purchase. Stripped when commerceFree. Required for "spend". */
  readonly commerce?: boolean;
  readonly channels?: readonly AppChannel[];
  /** Screen linked from the receipt. */
  readonly screen?: string;
  readonly howTo?: readonly string[];
  /** Sentences that assert this action is done. Checked against receipts by the guard. */
  readonly claimPatterns?: readonly RegExp[];
}

export interface ExecuteNowAction<THost> extends ActionBase {
  readonly policy: "execute_now";
  readonly effect: "read" | "create" | "update" | "opt_out";
  readonly handler: (
    input: JsonObject,
    context: ActionExecutionContext<THost>,
  ) => MaybePromise<ActionOutcome>;
}

export interface ConfirmFirstAction<THost> extends ActionBase {
  readonly policy: "confirm_first";
  readonly effect: Exclude<ActionEffect, "opt_in" | "identity" | "payment">;
  readonly claimPatterns: readonly RegExp[];
  /** Read-only. One authorized snapshot gives both the displayed change and the write precondition. */
  readonly prepare: (
    input: JsonObject,
    context: ActionExecutionContext<THost>,
  ) => MaybePromise<{
    readonly summary: ActionConfirmationSummary;
    readonly fingerprint: string;
  }>;
  /** Default 600, maximum 3600. */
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
    /** Why the user must do this themselves. Shown to the user. */
    readonly reason: Localized;
    /** Maps validated input to the screen's declared params and query keys only. */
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
  /** Tool name of the built-in navigation action. Default "open_app_screen". */
  readonly navigateToolName?: string;
}

export interface CapabilityViewOptions {
  readonly commerceFree?: boolean;
  /** Default "web". */
  readonly channel?: AppChannel;
  /** Default "vi". */
  readonly locale?: AppLocale;
  /** Shared room or group: screens only, no actions. */
  readonly shared?: boolean;
}

export interface CapabilityView<THost = unknown> {
  readonly appName: string;
  readonly supportPolicy?: string;
  readonly options: Required<CapabilityViewOptions>;
  readonly navigateToolName: string;
  /** Text fields are already in `options.locale`. */
  readonly screens: readonly AppScreenDefinition[];
  readonly actions: readonly AppActionDefinition<THost>[];
}

export interface VerifiedAppLink {
  readonly screenId: string;
  readonly label: string;
  /** Same-origin path with any allowlisted query and fragment. */
  readonly path: string;
  /** `origin + path`. */
  readonly url: string;
  readonly atumRouteId?: string;
  readonly commerce: boolean;
}

export const DEFAULT_NAVIGATE_TOOL_NAME = "open_app_screen";
const DEFAULT_TTL_SECONDS = 600;
const MAX_TTL_SECONDS = 3600;
const MAX_PARAM_LENGTH = 200;

const CHANNELS: ReadonlySet<string> = new Set<AppChannel>([
  "web",
  "atum_bot",
  "atum_panel",
  "telegram",
  "zalo",
]);
const POLICY_RANK: Readonly<Record<ActionPolicy, number>> = {
  execute_now: 0,
  confirm_first: 1,
  handoff_only: 2,
};
/** The least strict tier each effect may use. */
const EFFECT_FLOOR: Readonly<Record<ActionEffect, ActionPolicy>> = {
  read: "execute_now",
  create: "execute_now",
  update: "execute_now",
  opt_out: "execute_now",
  delete: "confirm_first",
  spend: "confirm_first",
  external_send: "confirm_first",
  opt_in: "handoff_only",
  identity: "handoff_only",
  payment: "handoff_only",
};
const ACTION_ID = /^[a-z][a-z0-9_]{1,47}$/;
const SCREEN_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ATUM_ROUTE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const QUERY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const STATIC_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const FRAGMENT_TEMPLATE = /^[A-Za-z0-9._~=&:-]+$/;
const FRAGMENT_PARAM = /:([A-Za-z][A-Za-z0-9_]*)/g;
const LINK_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  "t",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "token_hash",
  "code",
  "otp",
  "magic",
  "session",
  "sig",
  "signature",
  "key",
  "secret",
  "password",
  "auth",
]);
const PARAM_PATTERNS: Readonly<Record<"uuid" | "slug" | "ticker", RegExp>> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  ticker: /^[A-Z][A-Z0-9]{0,9}(?:\.[A-Z]{1,4})?$/,
};

function fail(where: string, problem: string): never {
  throw new TypeError(`defineAppCapabilities: ${where} ${problem}`);
}

function requireText(value: unknown, where: string): void {
  if (typeof value !== "string" || value.trim() === "") fail(where, "must be a non-empty string");
}

function copyLocalized(value: unknown, where: string): Localized {
  if (typeof value === "string") {
    requireText(value, where);
    return value;
  }
  if (!isPlainObject(value)) fail(where, "must be a string or { vi, en }");
  requireText(value.vi, `${where}.vi`);
  requireText(value.en, `${where}.en`);
  return Object.freeze({ vi: value.vi as string, en: value.en as string });
}

function copyTextList(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value)) fail(where, "must be a list");
  value.forEach((entry, index) => requireText(entry, `${where}[${index}]`));
  return Object.freeze([...(value as string[])]);
}

function copyChannels(value: unknown, where: string): readonly AppChannel[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== "string" || !CHANNELS.has(entry))
  ) {
    fail(where, "must be a non-empty list of known channels");
  }
  return Object.freeze([...(value as AppChannel[])]);
}

/** A private copy, so a caller's shared `lastIndex` never reaches this package. */
function copyRegExp(value: RegExp): RegExp {
  return new RegExp(value.source, value.flags);
}

function checkLinkName(name: string, where: string): void {
  if (isReservedKey(name) || name === "screen") fail(where, `uses the reserved name "${name}"`);
  if (LINK_CREDENTIAL_NAMES.has(name.toLowerCase())) {
    fail(where, `uses the credential-like name "${name}"`);
  }
  if (forbiddenInputNameReason(name)) {
    fail(where, `uses the server-owned name "${name}"; pick a neutral placeholder`);
  }
}

function fragmentParams(fragment: string | undefined): readonly string[] {
  return fragment === undefined
    ? []
    : [...fragment.matchAll(new RegExp(FRAGMENT_PARAM.source, "g"))].map(
        (match) => match[1] as string,
      );
}

function pathParams(path: string): readonly string[] {
  return path
    .split("/")
    .filter((segment) => segment.startsWith(":"))
    .map((segment) => segment.slice(1));
}

function copyScreen(raw: AppScreenDefinition, index: number): AppScreenDefinition {
  if (!isPlainObject(raw)) fail(`routes[${index}]`, "must be an object");
  const where = `screen "${String(raw.id)}"`;
  if (typeof raw.id !== "string" || !SCREEN_ID.test(raw.id) || isReservedKey(raw.id)) {
    fail(where, "has an invalid or reserved id");
  }
  requireText(raw.label, `${where} label`);
  requireText(raw.description, `${where} description`);
  requireText(raw.whenToSuggest, `${where} whenToSuggest`);
  if (raw.commerceOnly !== undefined && typeof raw.commerceOnly !== "boolean") {
    fail(where, "commerceOnly must be a boolean");
  }
  if (typeof raw.path !== "string" || !raw.path.startsWith("/")) {
    fail(where, "path must start with /");
  }
  if (findCredentialLeak(raw.path)) fail(where, "path may not contain a login or credential");
  if (raw.path !== "/") {
    for (const segment of raw.path.slice(1).split("/")) {
      const valid = segment.startsWith(":")
        ? PARAM_NAME.test(segment.slice(1))
        : STATIC_SEGMENT.test(segment) && segment !== "." && segment !== "..";
      if (!valid) fail(where, `path has an invalid segment "${segment}"`);
    }
  }
  if (raw.fragment !== undefined) {
    if (typeof raw.fragment !== "string" || !FRAGMENT_TEMPLATE.test(raw.fragment)) {
      fail(where, "fragment is not a plain template");
    }
    for (const pair of raw.fragment.split("&")) {
      const equals = pair.indexOf("=");
      if (equals > 0) checkLinkName(pair.slice(0, equals), `${where} fragment`);
    }
  }
  const params = raw.params ?? {};
  if (!isPlainObject(params)) fail(where, "params must be an object");
  const used = new Set([...pathParams(raw.path), ...fragmentParams(raw.fragment)]);
  for (const name of used) {
    if (!Object.hasOwn(params, name)) fail(where, `uses undeclared param ":${name}"`);
  }
  for (const [name, pattern] of Object.entries(params)) {
    if (!PARAM_NAME.test(name)) fail(where, `has an invalid param name "${name}"`);
    checkLinkName(name, `${where} params`);
    if (!used.has(name)) fail(where, `declares unused param "${name}"`);
    if (
      !(pattern instanceof RegExp) &&
      !(typeof pattern === "string" && Object.hasOwn(PARAM_PATTERNS, pattern))
    ) {
      fail(where, `param "${name}" has an unknown pattern`);
    }
  }
  const query = raw.query ?? {};
  if (!isPlainObject(query)) fail(where, "query must be an object");
  const queryCopy: Record<string, readonly string[] | RegExp> = {};
  for (const [name, allowed] of Object.entries(query)) {
    if (!QUERY_NAME.test(name) || Object.hasOwn(params, name)) {
      fail(where, `has an invalid or duplicate query key "${name}"`);
    }
    checkLinkName(name, `${where} query`);
    if (allowed instanceof RegExp) queryCopy[name] = copyRegExp(allowed);
    else queryCopy[name] = copyTextList(allowed, `${where} query.${name}`);
    if (!(allowed instanceof RegExp) && (allowed as readonly string[]).length === 0) {
      fail(where, `query.${name} allows no value`);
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
      if ((locale !== "vi" && locale !== "en") || !isPlainObject(text)) {
        fail(where, `localized has an unknown locale "${locale}"`);
      }
      if (Object.keys(text).some((key) => !["label", "description", "whenToSuggest", "howTo"].includes(key))) {
        fail(where, "localized overrides may contain only text fields");
      }
      for (const key of ["label", "description", "whenToSuggest"] as const) {
        if (text[key] !== undefined) requireText(text[key], `${where} localized.${locale}.${key}`);
      }
      copy[locale] = Object.freeze({
        ...text,
        ...(text.howTo === undefined
          ? {}
          : { howTo: copyTextList(text.howTo, `${where} localized.${locale}.howTo`) }),
      });
    }
    localized = Object.freeze(copy) as AppScreenDefinition["localized"];
  }
  return Object.freeze({
    ...raw,
    ...(raw.params === undefined
      ? {}
      : {
          params: Object.freeze(
            Object.fromEntries(
              Object.entries(raw.params).map(([name, pattern]) => [
                name,
                pattern instanceof RegExp ? copyRegExp(pattern) : pattern,
              ]),
            ),
          ),
        }),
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
  // Widened on purpose: JavaScript callers are not bound by the types.
  const action = raw as unknown as Record<string, unknown>;
  const where = `action "${String(action.id)}"`;
  if (typeof action.id !== "string" || !ACTION_ID.test(action.id) || isReservedKey(action.id)) {
    fail(where, "has an invalid or reserved id");
  }
  const label = copyLocalized(action.label, `${where} label`);
  requireText(action.description, `${where} description`);
  requireText(action.whenToUse, `${where} whenToUse`);
  const effect = action.effect;
  if (typeof effect !== "string" || !Object.hasOwn(EFFECT_FLOOR, effect)) {
    fail(where, "has an unknown effect");
  }
  const policy = action.policy;
  if (typeof policy !== "string" || !Object.hasOwn(POLICY_RANK, policy)) {
    fail(where, "has an unknown policy");
  }
  const floor = EFFECT_FLOOR[effect as ActionEffect];
  if (POLICY_RANK[policy as ActionPolicy] < POLICY_RANK[floor]) {
    fail(where, `has effect "${effect}", which needs policy "${floor}" or stricter`);
  }
  if (action.commerce !== undefined && typeof action.commerce !== "boolean") {
    fail(where, "commerce must be a boolean");
  }
  if (effect === "payment" && action.commerce !== true) {
    fail(where, 'has effect "payment" and must set commerce: true');
  }
  if (effect === "spend" && action.commerce === undefined) {
    fail(where, 'has effect "spend" and must set commerce explicitly');
  }

  const checkScreen = (id: unknown, field: string) => {
    const screen = typeof id === "string" ? screens.get(id) : undefined;
    if (!screen) fail(where, `${field} names an unknown screen`);
    if (screen.commerceOnly && action.commerce !== true) {
      fail(where, `${field} links a commerceOnly screen, so commerce must be true`);
    }
  };
  if (action.screen !== undefined) checkScreen(action.screen, "screen");

  let claimPatterns: readonly RegExp[] | undefined;
  if (action.claimPatterns !== undefined) {
    if (
      !Array.isArray(action.claimPatterns) ||
      action.claimPatterns.some((pattern) => !(pattern instanceof RegExp))
    ) {
      fail(where, "claimPatterns must be a list of regular expressions");
    }
    claimPatterns = Object.freeze((action.claimPatterns as RegExp[]).map(copyRegExp));
  }
  if ((effect !== "read" || policy !== "execute_now") && !claimPatterns?.length) {
    fail(where, "needs claimPatterns: every write, proposal and handoff must be checkable");
  }

  let handoff: HandoffOnlyAction["handoff"] | undefined;
  if (policy === "handoff_only") {
    if (action.handler !== undefined || action.prepare !== undefined) {
      fail(where, "is handoff_only and must not have a handler");
    }
    if (!isPlainObject(action.handoff)) fail(where, "is handoff_only and needs handoff");
    checkScreen(action.handoff.screen, "handoff.screen");
    if (action.handoff.params !== undefined && typeof action.handoff.params !== "function") {
      fail(where, "handoff.params must be a function");
    }
    handoff = Object.freeze({
      ...action.handoff,
      reason: copyLocalized(action.handoff.reason, `${where} handoff.reason`),
    }) as HandoffOnlyAction["handoff"];
  } else {
    if (typeof action.handler !== "function") fail(where, "needs a handler");
    if (action.handoff !== undefined) fail(where, "has handoff but is not handoff_only");
    if (policy === "confirm_first") {
      if (typeof action.prepare !== "function") fail(where, "is confirm_first and needs prepare");
      const ttl = action.ttlSeconds;
      if (
        ttl !== undefined &&
        !(typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_TTL_SECONDS)
      ) {
        fail(where, `ttlSeconds must be between 1 and ${MAX_TTL_SECONDS}`);
      }
    } else if (action.prepare !== undefined) {
      fail(where, "has prepare but is not confirm_first");
    }
  }
  return Object.freeze({
    ...raw,
    label,
    input: defineActionInputSchema(action.input, `${where} input`),
    ...(action.publicData === undefined ? {} : {
      publicData: defineActionInputSchema(action.publicData, `${where} publicData`),
    }),
    ...(action.channels === undefined
      ? {}
      : { channels: copyChannels(action.channels, `${where} channels`) }),
    ...(action.howTo === undefined ? {} : { howTo: copyTextList(action.howTo, `${where} howTo`) }),
    ...(claimPatterns === undefined ? {} : { claimPatterns }),
    ...(handoff === undefined ? {} : { handoff }),
  }) as AppActionDefinition<THost>;
}

/**
 * The single registry of what an app has and what its assistant may do.
 * Copies, checks and freezes the data; throws on the first unsafe definition.
 */
export function defineAppCapabilities<THost>(
  capabilities: AppCapabilities<THost>,
): AppCapabilities<THost> {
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
  const actions = (capabilities.actions as readonly AppActionDefinition<THost>[]).map((raw, index) => {
    const action = copyAction(raw, index, screens);
    if (actionIds.has(action.id)) fail(`action "${action.id}"`, "reuses a tool name");
    actionIds.add(action.id);
    return action;
  });
  // Copy that can enter a prompt or a handoff must be public too.
  if (findCredentialLeak([capabilities.appName, capabilities.supportPolicy, routes,
    actions.map(({ label, description, whenToUse, howTo, input, ...action }) => [
      label, description, whenToUse, howTo, input,
      action.policy === "handoff_only" ? action.handoff.reason : undefined,
    ]),
  ])) fail("registry", "contains credentials in public content");
  return Object.freeze({
    ...capabilities,
    routes: Object.freeze(routes),
    actions: Object.freeze(actions),
  });
}

/**
 * The only filter. Prompt, tools, dispatch, links and chips all read the view,
 * so nothing hidden here can reappear in one of them.
 */
export function resolveCapabilityView<THost>(
  capabilities: AppCapabilities<THost>,
  options: CapabilityViewOptions = {},
): CapabilityView<THost> {
  const resolved: Required<CapabilityViewOptions> = Object.freeze({
    commerceFree: options.commerceFree ?? false,
    channel: options.channel ?? "web",
    locale: options.locale ?? "vi",
    shared: options.shared ?? false,
  });
  if (typeof resolved.commerceFree !== "boolean" || typeof resolved.shared !== "boolean") {
    throw new TypeError("commerceFree and shared must be booleans");
  }
  if (!CHANNELS.has(resolved.channel)) throw new TypeError("Unknown capability channel");
  if (resolved.locale !== "vi" && resolved.locale !== "en") {
    throw new TypeError("Unknown capability locale");
  }
  const onChannel = (entry: { readonly channels?: readonly AppChannel[] }) =>
    entry.channels === undefined || entry.channels.includes(resolved.channel);

  const screens = capabilities.routes
    .filter((screen) => !(resolved.commerceFree && screen.commerceOnly) && onChannel(screen))
    .map((screen) => {
      const text = screen.localized?.[resolved.locale];
      return text ? Object.freeze({ ...screen, ...text }) : screen;
    });
  const visible = new Set(screens.map((screen) => screen.id));
  const actions = resolved.shared
    ? []
    : capabilities.actions.filter(
        (action) =>
          !(resolved.commerceFree && action.commerce) &&
          onChannel(action) &&
          (action.screen === undefined || visible.has(action.screen)) &&
          (action.policy !== "handoff_only" || visible.has(action.handoff.screen)),
      );
  return Object.freeze({
    appName: capabilities.appName,
    ...(capabilities.supportPolicy === undefined
      ? {}
      : { supportPolicy: capabilities.supportPolicy }),
    options: resolved,
    navigateToolName: capabilities.navigateToolName ?? DEFAULT_NAVIGATE_TOOL_NAME,
    screens: Object.freeze(screens),
    actions: Object.freeze(actions),
  });
}

export function localize(text: Localized, locale: AppLocale): string {
  return typeof text === "string" ? text : text[locale];
}

/** Whole-value match on a fresh expression, so no `lastIndex` survives a call. */
function matchesWhole(pattern: RegExp, value: string): boolean {
  const match = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).exec(value);
  if (match !== null && match.index === 0 && match[0].length === value.length) return true;
  return new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace(/[gym]/g, "")).test(value);
}

/** Only safe in a path segment or hash value: nothing that a server could decode into structure. */
function isPlainLinkValue(value: string): boolean {
  return value !== "." && value !== ".." && !/[/\\%?#&=\s\p{Cc}\p{Cf}]/u.test(value);
}

export class AppLinkError extends TypeError {
  override readonly name = "AppLinkError";
  constructor(readonly field: string, readonly code: string) {
    super(`App link rejected: ${field}:${code}`);
  }
}

/** Params a link to this screen must have. */
export function requiredScreenParams(screen: AppScreenDefinition): readonly string[] {
  return [...new Set([...pathParams(screen.path), ...fragmentParams(screen.fragment)])];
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
  const screen = view.screens.find((candidate) => candidate.id === screenId);
  if (!screen) throw new AppLinkError("screen", "not_available");
  if (!isPlainObject(params)) throw new AppLinkError("params", "type");

  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(params)) {
    const pattern =
      screen.params && Object.hasOwn(screen.params, name) ? screen.params[name] : undefined;
    const allowed =
      screen.query && Object.hasOwn(screen.query, name) ? screen.query[name] : undefined;
    if (pattern === undefined && allowed === undefined) {
      throw new AppLinkError("params", "unexpected_field");
    }
    if (typeof value !== "string" || value === "" || value.length > MAX_PARAM_LENGTH) {
      throw new AppLinkError(name, "type");
    }
    const accepted =
      pattern !== undefined
        ? isPlainLinkValue(value) &&
          matchesWhole(pattern instanceof RegExp ? pattern : PARAM_PATTERNS[pattern], value)
        : allowed instanceof RegExp
          ? !/[\p{Cc}\p{Cf}]/u.test(value) && matchesWhole(allowed, value)
          : (allowed as readonly string[]).includes(value);
    if (!accepted || findCredentialLeak(value) !== null) throw new AppLinkError(name, "pattern");
    values.set(name, value);
  }
  for (const name of requiredScreenParams(screen)) {
    if (!values.has(name)) throw new AppLinkError(name, "required");
  }

  const pathname = screen.path
    .split("/")
    .map((segment) =>
      segment.startsWith(":") ? encodeURIComponent(values.get(segment.slice(1)) as string) : segment,
    )
    .join("/");
  // Registry order, so the same link always has the same bytes.
  const query = new URLSearchParams();
  for (const name of Object.keys(screen.query ?? {})) {
    const value = values.get(name);
    if (value !== undefined) query.set(name, value);
  }
  const fragment = screen.fragment?.replace(new RegExp(FRAGMENT_PARAM.source, "g"), (_, name: string) =>
    encodeURIComponent(values.get(name) as string),
  );
  const search = query.toString();
  const path = `${pathname}${search ? `?${search}` : ""}${fragment ? `#${fragment}` : ""}`;
  const url = new URL(path, canonical);
  if (findCredentialLeak(url.href) || findCredentialLeak(screen.label)) {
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
