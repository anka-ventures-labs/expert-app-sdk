import {
  fitsAtumPanelContext,
  isAtumPanelPath,
  parseAtumPanelEntity,
  type AtumPanelEntity,
} from "./panel-context.js";

export {
  DEFAULT_ATUM_ACTION_PHRASES,
  readAtumActionReply,
  toAtumChatChips,
  toAtumReplyMarkup,
  type AtumActionChipInput,
  type AtumActionPhrases,
} from "./actions.js";
export type { AtumPanelEntity } from "./panel-context.js";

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

/**
 * What the user had open in the Atum side panel when they sent a message. A
 * hint from the user's own device: `routeId` and `path` were seen by the Atum
 * app, `entity` is the page speaking for itself. It never proves identity,
 * ownership or permission, so look the entity up again for the linked account.
 */
export interface AtumPanelContext {
  readonly surface: "panel";
  readonly routeId: string;
  readonly path?: string;
  readonly entity?: AtumPanelEntity;
}

type Failure = { status: "unknown" } | { status: "rejected"; code: number; retryAfterSeconds?: number };
type Result<T> = { status: "accepted"; value: T } | Failure;

/** Webhook update kinds, in the canonical order the platform stores them. */
export type AtumAllowedUpdate = "message" | "chip_dismiss" | "chip_refresh";
export type AtumChipRefreshReason = "expired" | "empty" | "never_set";

export interface AtumChipRefresh {
  readonly updateId: number;
  readonly chatId: number;
  readonly reason: AtumChipRefreshReason;
  /** The chip revision the platform holds. `0` exactly when `reason` is `never_set`. */
  readonly revision: number;
}

export interface AtumSetWebhookOptions {
  /** Shared secret Atum echoes in `X-Telegram-Bot-Api-Secret-Token`. Required. */
  readonly secretToken: string;
  /** Defaults to `["message"]`. Must include `message`; order does not matter. */
  readonly allowedUpdates?: readonly AtumAllowedUpdate[] | undefined;
  /** 1 to 8. Omit for the platform default. */
  readonly maxConnections?: number | undefined;
}

export interface AtumWebhookRegistration {
  /** The subscription the platform accepted, in canonical order. */
  readonly allowedUpdates: readonly AtumAllowedUpdate[];
}

export interface AtumBindingReport {
  readonly userId: number;
  readonly state: "linked" | "unlinked";
  /** 16 to 64 characters of `A-Z a-z 0-9 _ -`. The same value on every retry of one report. */
  readonly reportId: string;
  /** Positive integer that only ever increases per person. */
  readonly reportSeq: number;
}

export interface AtumBindingReportOutcome {
  readonly applied: boolean;
  readonly stale: boolean;
  readonly duplicate: boolean;
  readonly bindingRevision: number;
  readonly linked: boolean;
  readonly linkConfirmed: boolean;
}
export interface AtumChipSnapshot {
  expected_revision: number;
  expected_binding_revision: number;
  chips: readonly AtumChatChip[];
}

export interface AtumLaunchV2Wire {
  readonly profile: "atum.app-launch/2";
  readonly launch_id: string;
  readonly key_id: string;
  readonly signature: string;
  readonly payload_base64url: string;
}

export interface AtumLaunchRedeemRequest {
  readonly code: string;
  readonly idempotency_key: string;
  readonly app_version_id: string;
  readonly audience: string;
  readonly route_id?: string | undefined;
}

export type AtumLaunchRedeemValue =
  | { readonly outcome: "redeemed"; readonly replay: boolean; readonly wire: AtumLaunchV2Wire }
  | { readonly outcome: "invalid" };

export interface AtumBotRequestOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type AtumLaunchRedeemResult =
  | Result<AtumLaunchRedeemValue>
  | { readonly status: "pending"; readonly code: 503; readonly retryAfterSeconds?: number; readonly description?: string };

export interface AtumLinkStatusPageOptions {
  readonly title: string;
  readonly message: string;
  readonly tone?: "success" | "error" | undefined;
  readonly status?: number | undefined;
  readonly lang?: string | undefined;
  readonly errorCode?: string | undefined;
}

export interface AtumLinkStatusPage {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly html: string;
}

const UUID_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/iu;
const LAUNCH_CODE_RE = /^[A-Za-z0-9_-]{43,86}$/u;
const ROUTE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/u;
const KEY_ID_RE = /^[!-~]{1,128}$/u;
const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/u;
const PAYLOAD_B64URL_RE = /^[A-Za-z0-9_-]{2,5462}$/u;
const LAUNCH_ORIGIN_RE =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?\/?$/u;

function plain(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

const PANEL_CONTEXT_KEYS: ReadonlySet<string> = new Set(["surface", "route_id", "path", "entity"]);

/**
 * Read `message.atum_panel_context` from a webhook update. Null when it is
 * absent, malformed, or not on a private message from the person in that chat.
 * Never throws, and never a reason to reject the message itself.
 */
export function readAtumPanelContext(update: unknown): AtumPanelContext | null {
  try {
    const message = plain(plain(update)?.message);
    const chat = plain(message?.chat);
    const sender = plain(message?.from);
    if (!message || chat?.type !== "private" || sender?.is_bot !== false) return null;
    if (typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) || chat.id <= 0 || chat.id >= 2 ** 52 || sender.id !== chat.id) return null;
    const reply = plain(message.reply_to_message);
    if (reply && Object.hasOwn(reply, "atum_panel_context")) return null;
    if (!Object.hasOwn(message, "atum_panel_context")) return null;

    const context = plain(message.atum_panel_context);
    if (!context || !Object.hasOwn(context, "surface") || !Object.hasOwn(context, "route_id") ||
        Reflect.ownKeys(context).some((key) => typeof key !== "string" || !PANEL_CONTEXT_KEYS.has(key))) return null;
    const { surface, route_id: routeId, path } = context;
    if (surface !== "panel" || typeof routeId !== "string" || !ROUTE_ID_RE.test(routeId)) return null;
    const hasPath = Object.hasOwn(context, "path");
    const hasEntity = Object.hasOwn(context, "entity");
    if ((hasPath && !isAtumPanelPath(path)) || (hasEntity && !hasPath)) return null;
    const entity = hasEntity ? parseAtumPanelEntity(context.entity) : undefined;
    if (entity === null || !fitsAtumPanelContext(context)) return null;
    return {
      surface: "panel",
      routeId,
      ...(hasPath ? { path: path as string } : {}),
      ...(entity === undefined ? {} : { entity }),
    };
  } catch {
    return null;
  }
}

function isCanonicalHttpsOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  const match = LAUNCH_ORIGIN_RE.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (port < 1 || port > 65_535 || port === 443) return false;
  }
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.pathname === "/" && u.search === "" && u.hash === ""
      && (value === u.origin || value === `${u.origin}/`);
  } catch {
    return false;
  }
}

function isLaunchV2Wire(value: unknown): value is AtumLaunchV2Wire {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 5) return false;
  return obj.profile === "atum.app-launch/2"
    && typeof obj.launch_id === "string" && UUID_RE.test(obj.launch_id)
    && typeof obj.key_id === "string" && KEY_ID_RE.test(obj.key_id)
    && typeof obj.signature === "string" && SIGNATURE_RE.test(obj.signature)
    && typeof obj.payload_base64url === "string" && PAYLOAD_B64URL_RE.test(obj.payload_base64url);
}

function parseRetryAfterHeader(raw: string | null): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  // RFC 9110 delay-seconds: non-negative integer (0 and leading zeros allowed), bounded to 86400s.
  if (/^[0-9]+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 86400 ? seconds : undefined;
  }
  // RFC 9110 HTTP-date fallback (IMF-fixdate / obsolete RFC 850 / asctime; rejects bare numbers like "-2").
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,|[a-z]*,|\s)/iu.test(trimmed)) {
    return undefined;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  const deltaSeconds = Math.max(0, Math.ceil((parsedMs - Date.now()) / 1000));
  return deltaSeconds <= 86400 ? deltaSeconds : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function privateChat(chatId: number) {
  if (!Number.isSafeInteger(chatId) || chatId <= 0 || chatId >= 2 ** 52) {
    throw new RangeError("Expected a private Bot API chat ID");
  }
}

export function readAtumStartParam(hash: string): string | null {
  const prefix = "#atum_start_param=";
  if (!hash.startsWith(prefix)) return null;
  const value = hash.slice(prefix.length);
  return value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9_-]/u.test(value) ? value : null;
}

const LINK_LANG_RE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/iu;
const LINK_ERROR_CODE_RE = /^[a-z0-9_:-]{1,64}$/iu;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Render a standalone, dark-mode-safe HTML status page for `/api/atum-bot/link`
 * confirmation and error responses opened inside Atum's embedded browser pane.
 */
export function renderAtumLinkStatusPage(options: AtumLinkStatusPageOptions): AtumLinkStatusPage {
  const tone = options.tone ?? "error";
  const status = options.status ?? (tone === "success" ? 200 : 409);
  if (!Number.isSafeInteger(status) || status < 200 || status > 599) {
    throw new RangeError("Expected an HTTP status code between 200 and 599");
  }
  const lang = options.lang && LINK_LANG_RE.test(options.lang) ? options.lang : "en";
  const safeTitle = escapeHtml(options.title);
  const safeMessage = escapeHtml(options.message);
  const badge = tone === "success" ? '<div class="badge" aria-hidden="true">&#10003;</div>' : "";
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>${safeTitle}</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:Canvas;color:CanvasText;font:15px/1.6 system-ui,-apple-system,sans-serif}main{max-width:420px;text-align:center}.badge{width:44px;height:44px;margin:0 auto 14px;border-radius:999px;display:grid;place-items:center;background:color-mix(in srgb,#16a34a 14%,transparent);color:#16a34a;font-size:22px;font-weight:700}h1{margin:0 0 8px;font-size:20px;line-height:1.3}p{margin:0;opacity:.82}</style></head><body><main>${badge}<h1>${safeTitle}</h1><p>${safeMessage}</p></main></body></html>`;
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
  };
  if (options.errorCode !== undefined) {
    headers["atum-bot-link-error"] = LINK_ERROR_CODE_RE.test(options.errorCode)
      ? options.errorCode
      : "link_failed";
  }
  return { status, headers, html };
}

const ALLOWED_UPDATE_ORDER: readonly AtumAllowedUpdate[] = ["message", "chip_dismiss", "chip_refresh"];
const CHIP_REFRESH_REASONS: readonly string[] = ["expired", "empty", "never_set"];
const WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/u;
const REPORT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/u;
const SET_WEBHOOK_REFUSED = "Bad Request: invalid parameters";
const REPORT_SEQ_CONFLICT = "Conflict: report_seq_conflict";

function isWebhookUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.port && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

function canonicalAllowedUpdates(value: unknown): readonly AtumAllowedUpdate[] {
  const requested = value === undefined ? ["message"] : value;
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > ALLOWED_UPDATE_ORDER.length
    || new Set(requested).size !== requested.length || !requested.includes("message")
    || requested.some(kind => !ALLOWED_UPDATE_ORDER.includes(kind as AtumAllowedUpdate))) {
    throw new TypeError("Expected unique allowed updates that include message");
  }
  return ALLOWED_UPDATE_ORDER.filter(kind => requested.includes(kind));
}

/**
 * Decode a stale-chip hint after the host authenticates the webhook.
 * Returns `null` for an unknown reason and for an envelope that also carries
 * `message` or `chip_dismiss`. See the README for what the handler must answer.
 */
export function readAtumChipRefresh(update: unknown): AtumChipRefresh | null {
  const { update_id, chip_refresh, chip_dismiss, message } = record(update);
  const { chat, from, date, reason, revision: chipRevision } = record(chip_refresh);
  const person = record(from);
  const room = record(chat);
  if (message !== undefined || chip_dismiss !== undefined || !revision(update_id) || update_id === 0
    || Object.keys(record(update)).length !== 2 || Object.keys(record(chip_refresh)).length !== 5
    || Object.keys(room).length !== 3 || Object.keys(person).length !== 3
    || typeof room.first_name !== "string" || !room.first_name.length || room.first_name.length > 128
    || typeof person.first_name !== "string" || !person.first_name.length || person.first_name.length > 128
    || !revision(room.id) || room.id === 0 || room.id >= 2 ** 52 || room.type !== "private"
    || person.is_bot !== false || person.id !== room.id || !revision(date)
    || typeof reason !== "string" || !CHIP_REFRESH_REASONS.includes(reason)
    || !revision(chipRevision) || (reason === "never_set") !== (chipRevision === 0)) return null;
  return { updateId: update_id, chatId: room.id, reason: reason as AtumChipRefreshReason, revision: chipRevision };
}

/** Decode a dismissal after the host authenticates the webhook. */
export function readAtumChipDismiss(update: unknown) {
  const { update_id, chip_dismiss, chip_refresh, message } = record(update);
  const { chat, from, date, chip_id, instance_id, revision: chipRevision } = record(chip_dismiss);
  const person = record(from);
  const room = record(chat);
  if (message !== undefined || chip_refresh !== undefined || !revision(update_id) || update_id === 0
    || !revision(room.id) || room.id === 0 || room.id >= 2 ** 52 || room.type !== "private"
    || person.is_bot !== false || person.id !== room.id || !revision(date)
    || !revision(chipRevision) || chipRevision === 0
    || typeof chip_id !== "string" || !/^[A-Za-z0-9_:.~-]{1,64}$/u.test(chip_id)
    || typeof instance_id !== "string" || !/^chip_[A-Za-z0-9_-]{16,96}$/u.test(instance_id)) return null;
  return { updateId: update_id, chatId: room.id, chipId: chip_id, instanceId: instance_id, revision: chipRevision };
}

/**
 * Server-side adapter. Each operation makes at most one HTTP request, with one
 * documented exception: `setWebhook` sends a second request when the platform
 * refuses a `chip_refresh` subscription (see `setWebhook`).
 */
export function createAtumBotClient(options: { token: string; apiBase?: string; fetch?: typeof fetch }) {
  if (!options.token || /[^A-Za-z0-9_-]/u.test(options.token)) throw new TypeError("Invalid bot token");
  const origin = options.apiBase ?? "https://api.atumplatform.com";
  if (!isCanonicalHttpsOrigin(origin)) throw new TypeError("Invalid Bot API origin");
  const base = new URL(origin).origin + "/bot" + options.token + "/";
  const transport = options.fetch ?? fetch;

  async function post(method: string, body: object, key?: string, requestOptions?: AtumBotRequestOptions) {
    if (requestOptions?.signal?.aborted) {
      return { http: 0, data: record(null), retryAfterHeader: undefined };
    }
    const rawTimeout = requestOptions?.timeoutMs;
    if (rawTimeout !== undefined && (!Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
      return { http: 0, data: record(null), retryAfterHeader: undefined };
    }
    const timeoutMs = rawTimeout !== undefined ? Math.max(1, Math.floor(rawTimeout)) : 5000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = requestOptions?.signal
      ? AbortSignal.any([requestOptions.signal, timeoutSignal])
      : timeoutSignal;
    const encoded = JSON.stringify(body);
    try {
      const response = await transport(base + method, {
        method: "POST", redirect: "error", cache: "no-store", signal,
        headers: { "Content-Type": "application/json", ...(key && { "X-Atum-Idempotency-Key": key }) },
        body: encoded,
      });
      const retryAfterHeader = parseRetryAfterHeader(response.headers.get("retry-after"));
      let data: Record<string, unknown>;
      try {
        data = record(await response.json());
      } catch {
        data = record(null);
      }
      return { http: response.status, data, retryAfterHeader };
    } catch {
      return { http: 0, data: record(null), retryAfterHeader: undefined };
    }
  }

  type Envelope = Awaited<ReturnType<typeof post>>;
  function success({ http, data }: Envelope) {
    return http === 200 && data.ok === true && Object.keys(data).length === 2 && "result" in data;
  }

  function failure({ http, data, retryAfterHeader }: Envelope): Failure {
    if (http >= 400 && http < 500 && ![408, 409, 425].includes(http)
      && data.ok === false && data.error_code === http && typeof data.description === "string") {
      const retry = record(data.parameters).retry_after;
      const retryAfterSeconds = revision(retry) && retry <= 86400 ? retry : retryAfterHeader;
      return { status: "rejected", code: http,
        ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) };
    }
    return { status: "unknown" };
  }

  async function getCapabilities(): Promise<Result<readonly string[]>> {
    const response = await post("getCapabilities", {});
    const { features, spec_level } = record(response.data.result);
    if (success(response) && typeof spec_level === "string" && spec_level.startsWith("atum.bot-api/")
      && Array.isArray(features) && features.every(f => typeof f === "string")) {
      return { status: "accepted", value: features };
    }
    return failure(response);
  }

  async function deliver(method: "sendMessage" | "sendPhoto", chatId: number, payload: AtumBotMessage | AtumBotPhoto, idempotencyKey: string):
    Promise<Result<{ messageId: number }>> {
    privateChat(chatId);
    if (!idempotencyKey || idempotencyKey.length > 128 || /[^A-Za-z0-9:_-]/u.test(idempotencyKey)) {
      throw new TypeError("Invalid Bot API idempotency key");
    }
    const response = await post(method, { ...payload, chat_id: chatId }, idempotencyKey);
    const result = record(response.data.result);
    const chat = record(result.chat);
    if (success(response) && chat.id === chatId && chat.type === "private"
      && revision(result.message_id) && result.message_id > 0 && record(result.from).is_bot === true) {
      return { status: "accepted", value: { messageId: result.message_id } };
    }
    return failure(response);
  }

  function sendMessage(chatId: number, message: AtumBotMessage, idempotencyKey: string) {
    return deliver("sendMessage", chatId, message, idempotencyKey);
  }

  function sendPhoto(chatId: number, photo: AtumBotPhoto, idempotencyKey: string) {
    return deliver("sendPhoto", chatId, photo, idempotencyKey);
  }

  async function setChatChips(chatId: number, snapshot: AtumChipSnapshot): Promise<
    Result<{ revision: number; unchanged: boolean }> |
    { status: "conflict"; currentRevision?: number; currentBindingRevision?: number; currentRevisionSource?: "set" | "dismiss" }
  > {
    privateChat(chatId);
    const { chips, expected_revision, expected_binding_revision } = snapshot;
    if (!revision(expected_revision) || !revision(expected_binding_revision)) {
      throw new TypeError("Expected both chip and binding revisions");
    }
    if (!Array.isArray(chips) || chips.length > 4 || new Set(chips.map(c => c.id)).size !== chips.length) {
      throw new TypeError("Expected up to four uniquely identified chips");
    }
    const response = await post("setChatChips", { chat_id: chatId, chips, expected_revision, expected_binding_revision });
    const result = record(response.data.result);
    if (success(response) && revision(result.revision) && typeof result.unchanged === "boolean") {
      return { status: "accepted", value: { revision: result.revision, unchanged: result.unchanged } };
    }
    if (response.http === 409 && response.data.ok === false && response.data.error_code === 409) {
      const params = record(response.data.parameters);
      const source = params.current_revision_source;
      return { status: "conflict",
        ...(response.data.description === "Conflict: revision_mismatch"
          && revision(params.current_revision) && params.current_revision > 0
          && params.current_binding_revision === expected_binding_revision
          && (source === "set" || source === "dismiss") && { currentRevisionSource: source }),
        ...(revision(params.current_revision) && { currentRevision: params.current_revision }),
        ...(revision(params.current_binding_revision) && { currentBindingRevision: params.current_binding_revision }) };
    }
    return failure(response);
  }

  /**
   * Register the webhook and its update subscription. Returns the subscription
   * the platform accepted.
   *
   * This is the one operation that may make two HTTP requests. When
   * `chip_refresh` was requested and the platform answers exactly HTTP 400
   * `Bad Request: invalid parameters` (the feature is off for this app), the
   * same registration is sent once more without `chip_refresh`, every other
   * option unchanged, and the returned `allowedUpdates` omits it. A timeout,
   * 5xx, 409, 429 or any other uncertain answer is never retried here.
   */
  async function setWebhook(
    url: string,
    webhook: AtumSetWebhookOptions,
    requestOptions?: AtumBotRequestOptions,
  ): Promise<Result<AtumWebhookRegistration>> {
    if (!isWebhookUrl(url)) throw new TypeError("Expected an HTTPS webhook URL without a port, credentials or fragment");
    const { secretToken, maxConnections } = record(webhook);
    if (typeof secretToken !== "string" || !WEBHOOK_SECRET_RE.test(secretToken)) {
      throw new TypeError("Invalid webhook secret token");
    }
    if (maxConnections !== undefined
      && (typeof maxConnections !== "number" || !Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 8)) {
      throw new RangeError("Expected max connections between 1 and 8");
    }
    const requested = canonicalAllowedUpdates(record(webhook).allowedUpdates);
    const send = (allowedUpdates: readonly AtumAllowedUpdate[]) => post("setWebhook", {
      url, secret_token: secretToken, allowed_updates: allowedUpdates,
      ...(maxConnections !== undefined && { max_connections: maxConnections }),
    }, undefined, requestOptions);

    let granted = requested;
    let response = await send(granted);
    if (requested.includes("chip_refresh") && response.http === 400 && response.data.ok === false
      && response.data.description === SET_WEBHOOK_REFUSED) {
      granted = requested.filter(kind => kind !== "chip_refresh");
      response = await send(granted);
    }
    if (success(response) && response.data.result === true) {
      return { status: "accepted", value: { allowedUpdates: granted } };
    }
    return failure(response);
  }

  /**
   * Tell Atum that a person's link with your app changed. Call it for every
   * link and every unlink; a `chip_refresh` subscription depends on it.
   *
   * `reportSeq` must only ever increase per person, in the order your own link
   * state changed. Take it from a database sequence written in the same
   * transaction as the change, and retry a failed report with the same
   * `reportId` and `reportSeq`. `stale: true` means a newer report already won:
   * it is settled and must not be retried. `conflict` means this `reportSeq`
   * was already used for a different report; it is a bug in the caller's
   * numbering, not something to retry.
   */
  async function reportBinding(
    report: AtumBindingReport,
    requestOptions?: AtumBotRequestOptions,
  ): Promise<Result<AtumBindingReportOutcome> | { status: "conflict" }> {
    const { userId, state, reportId, reportSeq } = record(report);
    if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0 || userId >= 2 ** 52) {
      throw new RangeError("Expected a Bot API user ID");
    }
    if (state !== "linked" && state !== "unlinked") throw new TypeError("Expected a linked or unlinked binding state");
    if (typeof reportId !== "string" || !REPORT_ID_RE.test(reportId)) throw new TypeError("Invalid binding report ID");
    if (typeof reportSeq !== "number" || !Number.isSafeInteger(reportSeq) || reportSeq <= 0) {
      throw new RangeError("Expected a positive binding report sequence");
    }
    const response = await post("reportBinding",
      { user_id: userId, state, report_id: reportId, report_seq: reportSeq }, undefined, requestOptions);
    const result = record(response.data.result);
    const { applied, stale, duplicate, linked, link_confirmed: linkConfirmed, binding_revision: bindingRevision } = result;
    if (success(response) && typeof applied === "boolean" && typeof stale === "boolean" && typeof duplicate === "boolean"
      && [applied, stale, duplicate].filter(Boolean).length === 1 && revision(bindingRevision)
      && typeof linked === "boolean" && typeof linkConfirmed === "boolean" && (!linkConfirmed || linked)) {
      return { status: "accepted", value: { applied, stale, duplicate, bindingRevision, linked, linkConfirmed } };
    }
    if (response.http === 409 && response.data.ok === false && response.data.error_code === 409
      && response.data.description === REPORT_SEQ_CONFLICT) {
      return { status: "conflict" };
    }
    return failure(response);
  }

  /** Redeem a v2 panel launch code. Preserves 503 pending-signature retry metadata before generic failure handling. */
  async function redeemLaunch(
    request: AtumLaunchRedeemRequest,
    requestOptions?: AtumBotRequestOptions,
  ): Promise<AtumLaunchRedeemResult> {
    if (typeof request.code !== "string" || !LAUNCH_CODE_RE.test(request.code)) {
      throw new TypeError("Invalid launch code");
    }
    if (typeof request.idempotency_key !== "string" || !UUID_RE.test(request.idempotency_key)) {
      throw new TypeError("Invalid launch idempotency_key");
    }
    if (typeof request.app_version_id !== "string" || !UUID_RE.test(request.app_version_id)) {
      throw new TypeError("Invalid app_version_id");
    }
    if (!isCanonicalHttpsOrigin(request.audience)) {
      throw new TypeError("Invalid canonical HTTPS launch audience");
    }
    if (request.route_id !== undefined && (typeof request.route_id !== "string" || !ROUTE_ID_RE.test(request.route_id))) {
      throw new TypeError("Invalid launch route_id");
    }

    const payload = {
      profile: "atum.app-launch-redeem/2" as const,
      code: request.code,
      idempotency_key: request.idempotency_key,
      app_version_id: request.app_version_id,
      audience: request.audience,
      ...(request.route_id !== undefined ? { route_id: request.route_id } : {}),
    };
    const response = await post("redeemLaunch", payload, undefined, requestOptions);

    // Handle 503 pending-signature explicitly BEFORE generic failure() discards retry metadata.
    if (response.http === 503) {
      const bodyRetry = record(response.data.parameters).retry_after;
      const retryAfterSeconds = revision(bodyRetry) && bodyRetry <= 86400
        ? bodyRetry
        : response.retryAfterHeader;
      return {
        status: "pending",
        code: 503,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(typeof response.data.description === "string" && response.data.description.length > 0
          ? { description: response.data.description }
          : {}),
      };
    }

    if (success(response)) {
      const result = record(response.data.result);
      const keys = Object.keys(result);
      if (result.outcome === "invalid" && keys.length === 1) {
        return { status: "accepted", value: { outcome: "invalid" } };
      }
      if (result.outcome === "redeemed" && keys.length === 3
        && typeof result.replay === "boolean" && isLaunchV2Wire(result.wire)) {
        return { status: "accepted", value: { outcome: "redeemed", replay: result.replay, wire: result.wire } };
      }
    }

    return failure(response);
  }

  /** Confirm launch authorization after reserving a provisional session. */
  async function authorizeLaunch(
    launchId: string,
    requestOptions?: AtumBotRequestOptions,
  ): Promise<Result<boolean>> {
    if (typeof launchId !== "string" || !UUID_RE.test(launchId)) {
      throw new TypeError("Invalid launch_id");
    }
    const response = await post("authorizeLaunch", { launch_id: launchId }, undefined, requestOptions);
    if (success(response) && typeof response.data.result === "boolean") {
      return { status: "accepted", value: response.data.result };
    }
    return failure(response);
  }

  /** Start after claiming the turn. Await stop before the final authorization check and send. */
  function startTyping(chatId: number) {
    privateChat(chatId);
    let stopped = false;
    let pending: Promise<void> | undefined;
    function renew() {
      if (stopped || pending) return;
      pending = post("sendChatAction", { chat_id: chatId, action: "typing" }).then(() => { pending = undefined; });
    }
    renew();
    const timer = setInterval(renew, 4000);
    const handle: unknown = timer;
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
      handle.unref();
    }
    return {
      async stop() {
        stopped = true;
        clearInterval(timer);
        await pending;
      },
    };
  }

  /** Run turn work while renewing typing, always draining before returning to send the reply. */
  async function withTyping<T>(chatId: number, work: () => Promise<T>): Promise<T> {
    const typing = startTyping(chatId);
    try {
      return await work();
    } finally {
      await typing.stop();
    }
  }

  return {
    getCapabilities, sendMessage, sendPhoto, setChatChips, setWebhook, reportBinding,
    redeemLaunch, authorizeLaunch, startTyping, withTyping,
  };
}
