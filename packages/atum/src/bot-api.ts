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

type Failure = { status: "unknown" } | { status: "rejected"; code: number; retryAfterSeconds?: number };
type Result<T> = { status: "accepted"; value: T } | Failure;
export interface AtumChipSnapshot {
  expected_revision: number;
  expected_binding_revision: number;
  chips: readonly AtumChatChip[];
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

/** Server-side adapter. Each operation makes at most one HTTP request. */
export function createAtumBotClient(options: { token: string; fetch?: typeof fetch }) {
  if (!options.token || /[^A-Za-z0-9_-]/u.test(options.token)) throw new TypeError("Invalid bot token");
  const base = "https://api.atumplatform.com/api/bot-api/_/";
  const transport = options.fetch ?? fetch;

  async function post(method: string, body: object, key?: string) {
    const encoded = JSON.stringify(body);
    try {
      const response = await transport(base + method, {
        method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
        headers: { Authorization: "Bearer " + options.token, "Content-Type": "application/json", ...(key && { "X-Atum-Idempotency-Key": key }) },
        body: encoded,
      });
      return { http: response.status, data: record(await response.json()) };
    } catch {
      return { http: 0, data: record(null) };
    }
  }

  type Envelope = Awaited<ReturnType<typeof post>>;
  function success({ http, data }: Envelope) {
    return http === 200 && data.ok === true;
  }

  function failure({ http, data }: Envelope): Failure {
    if (http >= 400 && http < 500 && ![408, 409, 425].includes(http)
      && data.ok === false && data.error_code === http && typeof data.description === "string") {
      const retry = record(data.parameters).retry_after;
      return { status: "rejected", code: http,
        ...(revision(retry) && retry > 0 && retry <= 86400 && { retryAfterSeconds: retry }) };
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
    { status: "conflict"; currentRevision?: number; currentBindingRevision?: number }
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
      return { status: "conflict",
        ...(revision(params.current_revision) && { currentRevision: params.current_revision }),
        ...(revision(params.current_binding_revision) && { currentBindingRevision: params.current_binding_revision }) };
    }
    return failure(response);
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

  return { getCapabilities, sendMessage, sendPhoto, setChatChips, startTyping };
}

export { createAtumTextWebhook, type AtumPrivateText } from "./text-webhook.js";
