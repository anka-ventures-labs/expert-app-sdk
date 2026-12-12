import {
  AppLaunchV2WireSchema,
  BotApiIdempotencyKeySchema,
  classifyBotApiRejection,
} from "@atum-platform/app-protocol";
import type {
  BotApiMethodRequestSchemas,
  BotApiMethodResponseSchemas,
  BotApiRejectionReason,
  BotApiSupportedMethod,
} from "@atum-platform/app-protocol";

/** App-authored Bot API presentation. All identifiers and copy come from the host. */
export interface AtumRouteTarget {
  route_id: string;
  start_param?: string;
}

type Link = { url: string; atum_route?: AtumRouteTarget; atum_reply?: never };
type Reply = { atum_reply: { text?: string }; url?: never; atum_route?: never };
export type AtumButton = { text: string } & (Link | Reply);

export interface AtumCard {
  id?: string;
  title: string;
  eyebrow?: string;
  subtitle?: string;
  footer?: string;
  fields?: readonly { label: string; value: string }[];
  badge?: { text: string; tone?: "neutral" | "positive" | "warning" | "critical" };
  action?: Link;
  buttons?: readonly AtumButton[];
}

export interface AtumBotMessage {
  text: string;
  parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
  reply_markup?: { inline_keyboard: readonly (readonly AtumButton[])[] };
  atum?: { cards?: readonly AtumCard[]; layout?: "stack" | "carousel"; push_preview?: string };
  disable_notification?: boolean;
  link_preview_options?: { is_disabled?: boolean; url?: string };
}

export interface AtumBotPhoto {
  photo: string;
  caption?: string;
  parse_mode?: AtumBotMessage["parse_mode"];
  reply_markup?: AtumBotMessage["reply_markup"];
  atum?: { push_preview?: string };
  disable_notification?: boolean;
}

export type AtumChatChip = {
  id: string;
  text: string;
  lang?: string;
  icon?: string;
  tone?: "neutral" | "accent" | "subtle";
  expires_at?: number;
  dismissible?: boolean;
} & ((Link & { route_id?: never }) | (Reply & { route_id?: string }));

export interface AtumChipSnapshot {
  expected_revision: number;
  expected_binding_revision: number;
  chips: readonly AtumChatChip[];
}

// --- Wire types derived from the published contract schemas ----------------

type SchemaInput<T> = T extends { _zod: { input: unknown } } ? T["_zod"]["input"] : never;
type SchemaOutput<T> = T extends { _zod: { output: unknown } } ? T["_zod"]["output"] : never;
type DeepReadonly<T> = T extends (...args: never[]) => unknown ? T
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

/** The 14 Bot API methods of `@atum-platform/app-protocol`. */
export type AtumBotMethod = BotApiSupportedMethod;
/** Methods that deliver a message and therefore require an idempotency key. */
export type AtumBotSendMethod = "sendMessage" | "sendPhoto";
/** Request body of a method, from the contract's request schema. */
export type AtumBotRequest<M extends AtumBotMethod> =
  DeepReadonly<SchemaInput<(typeof BotApiMethodRequestSchemas)[M]>>;
/** `result` of a successful reply, from the contract's response schema. */
export type AtumBotResult<M extends AtumBotMethod> =
  SchemaOutput<(typeof BotApiMethodResponseSchemas)[M]> extends { result: infer R } ? R : never;

// --- Outcomes ----------------------------------------------------------------

/** A reason from the contract's rejection table, or `unspecified` for an unlisted description. */
export type AtumBotRejectionReason = BotApiRejectionReason | "unspecified";
/** Why an outcome is unknown. The request may have taken effect. */
export type AtumBotUnknownCause = "transport" | "timeout" | "unconfirmed_response" | "idempotency_conflict";

/** Atum definitely refused this attempt. It says nothing about any earlier attempt. */
export interface AtumBotRejected {
  status: "rejected";
  /** The HTTP status, equal to the envelope's `error_code`. */
  code: number;
  reason: AtumBotRejectionReason;
  /** The parameter of a parameterised description, such as `atum_route`. */
  detail?: string;
  httpStatus: number;
  errorCode: number;
  description: string;
  retryAfterSeconds?: number;
  currentRevision?: number;
  currentBindingRevision?: number;
}

/** The request may or may not have taken effect. The client never retries it. */
export interface AtumBotUnknown {
  status: "unknown";
  cause: AtumBotUnknownCause;
  /** Set when the description is in the table but does not prove a refusal. */
  reason?: BotApiRejectionReason;
  /** Absent when no response arrived. */
  httpStatus?: number;
  errorCode?: number;
  description?: string;
  retryAfterSeconds?: number;
}

export type AtumBotFailure = AtumBotRejected | AtumBotUnknown;
export type AtumBotOutcome<T> = { status: "accepted"; value: T } | AtumBotFailure;

export interface AtumBotCallOptions {
  /** Abort and report `unknown` (cause `timeout`) after this many milliseconds. */
  timeoutMs?: number;
}

export interface AtumBotSendOptions extends AtumBotCallOptions {
  idempotencyKey: string;
}

export interface AtumBotClientOptions {
  token: string;
  fetch?: typeof fetch;
  /** HTTPS origin, optionally with a path prefix. Defaults to Atum's public Bot API. */
  baseUrl?: string;
  /** Default timeout for each request, in milliseconds. Defaults to 5000. */
  timeoutMs?: number;
}

export const ATUM_BOT_API_DEFAULT_BASE_URL = "https://api.atumplatform.com";
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 120_000;
const SEND_METHODS: ReadonlySet<string> = new Set<AtumBotSendMethod>(["sendMessage", "sendPhoto"]);
const CHAT_METHODS: ReadonlySet<string> = new Set(["sendMessage", "sendPhoto", "sendChatAction", "setChatChips"]);

type Result<T> = AtumBotOutcome<T>;
type Envelope = Record<string, unknown>;
type HttpReply = { kind: "transport" | "timeout" } | { kind: "response"; http: number; data: Envelope };
type Confirm<T> = (result: unknown, body: Envelope) => T | undefined;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function privateChat(chatId: unknown): asserts chatId is number {
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId) || chatId <= 0 || chatId >= 2 ** 52) {
    throw new RangeError("Expected a private Bot API chat ID");
  }
}

function idempotency(key: unknown): asserts key is string {
  if (!BotApiIdempotencyKeySchema.safeParse(key).success) {
    throw new TypeError("Invalid Bot API idempotency key");
  }
}

function chipSnapshot(body: Envelope) {
  const { chips, expected_revision, expected_binding_revision } = body;
  if (!revision(expected_revision) || !revision(expected_binding_revision)) {
    throw new TypeError("Expected both chip and binding revisions");
  }
  if (!Array.isArray(chips) || chips.length > 4
    || new Set(chips.map(chip => record(chip).id)).size !== chips.length) {
    throw new TypeError("Expected up to four uniquely identified chips");
  }
}

function timeout(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`Expected a timeout between 1 and ${MAX_TIMEOUT_MS} milliseconds`);
  }
  return value;
}

function endpoint(baseUrl: string, token: string) {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError("Invalid Bot API base URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))
    || url.username || url.password || url.search || url.hash) {
    throw new TypeError("The Bot API base URL must be HTTPS, without credentials, query or fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/u, "") + "/bot" + token + "/";
}

function timedOut(error: unknown) {
  return record(error).name === "TimeoutError" || (error instanceof Error && error.name === "TimeoutError");
}

const MEDIA_PATH = /^media\/[A-Za-z0-9/_.-]{1,384}$/u;
function safeMediaPath(path: unknown): path is string {
  return typeof path === "string" && MEDIA_PATH.test(path)
    && path.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..");
}

function retryAfter(data: Envelope) {
  const retry = record(data.parameters).retry_after;
  return revision(retry) && retry > 0 && retry <= 86400 ? retry : undefined;
}

/** Classify anything but a confirmed success. Never treats an ambiguous reply as a refusal. */
function failure(reply: HttpReply): AtumBotFailure {
  if (reply.kind !== "response") return { status: "unknown", cause: reply.kind };
  const { http, data } = reply;
  const errorCode = typeof data.error_code === "number" ? data.error_code : undefined;
  const description = typeof data.description === "string" ? data.description : undefined;
  const retryAfterSeconds = retryAfter(data);
  const raw = {
    httpStatus: http,
    ...(errorCode !== undefined && { errorCode }),
    ...(description !== undefined && { description }),
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  };
  if (http >= 400 && http < 500 && http !== 408 && http !== 425
    && data.ok === false && errorCode === http && description !== undefined) {
    const match = classifyBotApiRejection(http, description);
    if (match && !match.definite) {
      return { status: "unknown", reason: match.reason, ...raw,
        cause: match.reason === "idempotency_conflict" ? "idempotency_conflict" : "unconfirmed_response" };
    }
    // An unlisted conflict may follow an earlier accepted attempt.
    if (!match && http === 409) return { status: "unknown", cause: "unconfirmed_response", ...raw };
    const params = record(data.parameters);
    return {
      status: "rejected", code: http, reason: match?.reason ?? "unspecified",
      ...(match?.detail !== undefined && { detail: match.detail }),
      httpStatus: http, errorCode: http, description,
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
      ...(revision(params.current_revision) && { currentRevision: params.current_revision }),
      ...(revision(params.current_binding_revision) && { currentBindingRevision: params.current_binding_revision }),
    };
  }
  return { status: "unknown", cause: "unconfirmed_response", ...raw };
}

// Each confirmation checks the fields that decide the outcome and returns the
// result as received. A reply that fails its check is an unknown outcome.
const isBoolean: Confirm<boolean> = result => typeof result === "boolean" ? result : undefined;

function receipt(result: unknown, body: Envelope) {
  const message = record(result);
  const chat = record(message.chat);
  return chat.id === body.chat_id && chat.type === "private" && revision(message.message_id)
    && message.message_id > 0 && record(message.from).is_bot === true ? message : undefined;
}

const confirmations: { [M in AtumBotMethod]: Confirm<unknown> } = {
  getMe: result => {
    const user = record(result);
    return user.is_bot === true && revision(user.id) && user.id > 0 && typeof user.first_name === "string"
      ? user : undefined;
  },
  getCapabilities: result => {
    const { spec_level, features } = record(result);
    return typeof spec_level === "string" && spec_level.startsWith("atum.bot-api/")
      && Array.isArray(features) && features.every(feature => typeof feature === "string") ? result : undefined;
  },
  setWebhook: isBoolean,
  deleteWebhook: isBoolean,
  getWebhookInfo: result => {
    const info = record(result);
    return typeof info.url === "string" && revision(info.pending_update_count)
      && Array.isArray(info.allowed_updates) ? info : undefined;
  },
  sendMessage: receipt,
  sendPhoto: receipt,
  getFile: (result, body) => {
    const file = record(result);
    return file.file_id === body.file_id && typeof file.file_unique_id === "string"
      && safeMediaPath(file.file_path) ? file : undefined;
  },
  sendChatAction: isBoolean,
  setChatChips: result => {
    const chips = record(result);
    return revision(chips.revision) && typeof chips.unchanged === "boolean" ? chips : undefined;
  },
  redeemLaunch: result => {
    const launch = record(result);
    if (launch.outcome === "invalid") return launch;
    return launch.outcome === "redeemed" && typeof launch.replay === "boolean"
      && AppLaunchV2WireSchema.safeParse(launch.wire).success ? launch : undefined;
  },
  getLinkAttempt: (result, body) => {
    if (result === null) return null;
    const attempt = record(result);
    return typeof attempt.attempt_id === "string" && typeof attempt.app_version_id === "string"
      && attempt.user_id === body.user_id && revision(attempt.expected_revision) ? attempt : undefined;
  },
  completeLink: (result, body) => {
    const link = record(result);
    const echoed = ["profile", "attempt_id", "app_version_id", "user_id", "expected_revision", "state"]
      .every(field => link[field] === body[field]);
    return echoed && typeof link.bot_id === "string" && revision(link.binding_revision) ? link : undefined;
  },
  authorizeLaunch: isBoolean,
};

type CallArgs<M extends AtumBotMethod> = M extends AtumBotSendMethod
  ? [options: AtumBotSendOptions] : [options?: AtumBotCallOptions];

export function readAtumStartParam(hash: string): string | null {
  const prefix = "#atum_start_param=";
  if (!hash.startsWith(prefix)) return null;
  const value = hash.slice(prefix.length);
  return value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9_-]/u.test(value) ? value : null;
}

/** Decode a dismissal after the host authenticates the webhook. */
export function readAtumChipDismiss(update: unknown) {
  const { update_id, chip_dismiss, message } = record(update);
  const { chat, from, date, chip_id, instance_id, revision: chipRevision } = record(chip_dismiss);
  const person = record(from);
  const room = record(chat);
  if (message !== undefined || !revision(update_id) || update_id === 0
    || !revision(room.id) || room.id === 0 || room.id >= 2 ** 52 || room.type !== "private"
    || person.is_bot !== false || person.id !== room.id || !revision(date)
    || !revision(chipRevision) || chipRevision === 0
    || typeof chip_id !== "string" || !/^[A-Za-z0-9_:.~-]{1,64}$/u.test(chip_id)
    || typeof instance_id !== "string" || !/^chip_[A-Za-z0-9_-]{16,96}$/u.test(instance_id)) return null;
  return { updateId: update_id, chatId: room.id, chipId: chip_id, instanceId: instance_id, revision: chipRevision };
}

/**
 * Server-side Bot API client. Each operation makes at most one HTTP request.
 * It never retries or falls back: the host decides what follows each outcome.
 */
export function createAtumBotClient(options: AtumBotClientOptions) {
  if (!options.token || /[^A-Za-z0-9_-]/u.test(options.token)) throw new TypeError("Invalid bot token");
  const base = endpoint(options.baseUrl ?? ATUM_BOT_API_DEFAULT_BASE_URL, options.token);
  const transport = options.fetch ?? fetch;
  const defaultTimeout = timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  async function post(method: string, body: object, key?: string, timeoutMs?: number): Promise<HttpReply> {
    const encoded = JSON.stringify(body);
    const signal = AbortSignal.timeout(timeoutMs === undefined ? defaultTimeout : timeout(timeoutMs));
    let response: Response;
    try {
      response = await transport(base + method, {
        method: "POST", redirect: "error", cache: "no-store", signal,
        headers: { "Content-Type": "application/json", ...(key && { "X-Atum-Idempotency-Key": key }) },
        body: encoded,
      });
    } catch (error) {
      return { kind: timedOut(error) || signal.aborted ? "timeout" : "transport" };
    }
    try {
      return { kind: "response", http: response.status, data: record(await response.json()) };
    } catch (error) {
      return timedOut(error) || signal.aborted ? { kind: "timeout" } : { kind: "response", http: response.status, data: {} };
    }
  }

  async function invoke<T>(method: AtumBotMethod, body: Envelope, confirm: Confirm<T>, key?: string, timeoutMs?: number):
    Promise<Result<T>> {
    const reply = await post(method, body, key, timeoutMs);
    if (reply.kind === "response" && reply.http === 200 && reply.data.ok === true) {
      const value = confirm(reply.data.result, body);
      if (value !== undefined) return { status: "accepted", value };
    }
    return failure(reply);
  }

  /** Any of the 14 methods, with the contract's request and result types. */
  async function call<M extends AtumBotMethod>(method: M, params: AtumBotRequest<M>, ...[callOptions]: CallArgs<M>):
    Promise<Result<AtumBotResult<M>>> {
    const confirm = confirmations[method] as Confirm<AtumBotResult<M>> | undefined;
    if (!confirm) throw new TypeError("Unsupported Bot API method");
    const body = record(params);
    if (CHAT_METHODS.has(method)) privateChat(body.chat_id);
    if (method === "setChatChips") chipSnapshot(body);
    const key = (callOptions as Partial<AtumBotSendOptions> | undefined)?.idempotencyKey;
    if (SEND_METHODS.has(method)) idempotency(key);
    else if (key !== undefined) throw new TypeError(`${method} does not take an idempotency key`);
    return invoke(method, body, confirm, key, callOptions?.timeoutMs);
  }

  async function getCapabilities(callOptions?: AtumBotCallOptions): Promise<Result<readonly string[]>> {
    const outcome = await call("getCapabilities", {}, callOptions);
    return outcome.status === "accepted" ? { status: "accepted", value: outcome.value.features } : outcome;
  }

  async function deliver(method: AtumBotSendMethod, chatId: number, payload: AtumBotMessage | AtumBotPhoto,
    idempotencyKey: string, timeoutMs?: number): Promise<Result<{ messageId: number }>> {
    privateChat(chatId);
    idempotency(idempotencyKey);
    // Keep the 0.1 body order so a replay across versions sends identical bytes.
    const outcome = await invoke(method, { ...payload, chat_id: chatId }, receipt, idempotencyKey, timeoutMs);
    return outcome.status === "accepted"
      ? { status: "accepted", value: { messageId: outcome.value.message_id as number } } : outcome;
  }

  function sendMessage(chatId: number, message: AtumBotMessage, idempotencyKey: string, callOptions?: AtumBotCallOptions) {
    return deliver("sendMessage", chatId, message, idempotencyKey, callOptions?.timeoutMs);
  }

  function sendPhoto(chatId: number, photo: AtumBotPhoto, idempotencyKey: string, callOptions?: AtumBotCallOptions) {
    return deliver("sendPhoto", chatId, photo, idempotencyKey, callOptions?.timeoutMs);
  }

  async function setChatChips(chatId: number, snapshot: AtumChipSnapshot, callOptions?: AtumBotCallOptions): Promise<
    Result<{ revision: number; unchanged: boolean }> |
    { status: "conflict"; currentRevision?: number; currentBindingRevision?: number; reason?: AtumBotRejectionReason }
  > {
    privateChat(chatId);
    const { chips, expected_revision, expected_binding_revision } = snapshot;
    const body = { chat_id: chatId, chips, expected_revision, expected_binding_revision };
    chipSnapshot(body);
    const reply = await post("setChatChips", body, undefined, callOptions?.timeoutMs);
    if (reply.kind === "response" && reply.http === 409 && reply.data.ok === false && reply.data.error_code === 409) {
      const params = record(reply.data.parameters);
      const match = typeof reply.data.description === "string"
        ? classifyBotApiRejection(409, reply.data.description) : undefined;
      return { status: "conflict",
        ...(revision(params.current_revision) && { currentRevision: params.current_revision }),
        ...(revision(params.current_binding_revision) && { currentBindingRevision: params.current_binding_revision }),
        ...(match && { reason: match.reason }) };
    }
    const confirmed = reply.kind === "response" && reply.http === 200 && reply.data.ok === true
      ? confirmations.setChatChips(reply.data.result, body) as { revision: number; unchanged: boolean } | undefined
      : undefined;
    return confirmed
      ? { status: "accepted", value: { revision: confirmed.revision, unchanged: confirmed.unchanged } }
      : failure(reply);
  }

  /** Start after claiming the turn. Await stop before the final authorization check and send. */
  function startTyping(chatId: number) {
    privateChat(chatId);
    let pending: Promise<void> | undefined;
    function renew() {
      if (!pending) {
        pending = post("sendChatAction", { chat_id: chatId, action: "typing" }).then(() => { pending = undefined; });
      }
    }
    renew();
    const timer = setInterval(renew, 4000);
    return { async stop() { clearInterval(timer); await pending; } };
  }

  return {
    call,
    getMe: (callOptions?: AtumBotCallOptions) => call("getMe", {}, callOptions),
    getCapabilities,
    setWebhook: (params: AtumBotRequest<"setWebhook">, callOptions?: AtumBotCallOptions) =>
      call("setWebhook", params, callOptions),
    deleteWebhook: (params: AtumBotRequest<"deleteWebhook"> = {}, callOptions?: AtumBotCallOptions) =>
      call("deleteWebhook", params, callOptions),
    getWebhookInfo: (callOptions?: AtumBotCallOptions) => call("getWebhookInfo", {}, callOptions),
    sendMessage,
    sendPhoto,
    getFile: (fileId: string, callOptions?: AtumBotCallOptions) => call("getFile", { file_id: fileId }, callOptions),
    sendChatAction: (chatId: number, callOptions?: AtumBotCallOptions) =>
      call("sendChatAction", { chat_id: chatId, action: "typing" }, callOptions),
    setChatChips,
    startTyping,
    redeemLaunch: (params: AtumBotRequest<"redeemLaunch">, callOptions?: AtumBotCallOptions) =>
      call("redeemLaunch", params, callOptions),
    getLinkAttempt: (userId: number, callOptions?: AtumBotCallOptions) =>
      call("getLinkAttempt", { user_id: userId }, callOptions),
    completeLink: (params: AtumBotRequest<"completeLink">, callOptions?: AtumBotCallOptions) =>
      call("completeLink", params, callOptions),
    authorizeLaunch: (launchId: string, callOptions?: AtumBotCallOptions) =>
      call("authorizeLaunch", { launch_id: launchId }, callOptions),
  };
}

export type AtumBotClient = ReturnType<typeof createAtumBotClient>;
