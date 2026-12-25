import { timingSafeEqual } from "node:crypto";
import { readAtumPanelContext, type AtumPanelContext } from "./bot-api.js";
import { readBoundedBody } from "./body.js";

export interface AtumPrivateText {
  readonly updateId: number;
  readonly chatId: number;
  readonly messageId: number;
  readonly text: string;
  /** What the user had open in the Atum side panel. Absent when unknown or invalid. An untrusted hint. */
  readonly panelContext?: AtumPanelContext;
}

const SECRET_INVALID = /[^A-Za-z0-9_-]/u;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const EMPTY_RECORD: Record<string, unknown> = Object.freeze({});

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : EMPTY_RECORD;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** For a bot registered with allowed_updates=["message"] that handles private text. */
export function createAtumTextWebhook(options: {
  secret: string;
  /** Resolve only after durable admission or confirmation of an existing update. */
  admit: (message: AtumPrivateText) => Promise<void>;
}): (request: Request) => Promise<Response> {
  if (
    typeof options.secret !== "string" ||
    options.secret.length < 1 ||
    options.secret.length > 256 ||
    SECRET_INVALID.test(options.secret)
  ) {
    throw new TypeError("Invalid webhook secret");
  }
  const expected = UTF8_ENCODER.encode(options.secret);

  return async (request) => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const header = request.headers.get("x-telegram-bot-api-secret-token");
    if (header === null || header.length !== expected.length) return new Response(null, { status: 401 });
    const supplied = UTF8_ENCODER.encode(header);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return new Response(null, { status: 401 });
    }
    let update: Record<string, unknown>;
    try {
      const body = await readBoundedBody(request, 64 * 1024);
      if (!body) return new Response(null, { status: 413 });
      update = object(JSON.parse(UTF8_DECODER.decode(body)));
    } catch {
      return new Response(null, { status: 400 });
    }

    if (!positiveId(update.update_id)) return new Response(null, { status: 400 });
    const message = object(update.message);
    const chat = object(message.chat);
    const sender = object(message.from);
    if (chat.type !== "private" || sender.is_bot !== false || typeof message.text !== "string") {
      return new Response(null, { status: 204 });
    }
    if (
      !positiveId(chat.id) ||
      chat.id >= 2 ** 52 ||
      sender.id !== chat.id ||
      !positiveId(message.message_id) ||
      message.text.length === 0 ||
      message.text.length > 4096 ||
      message.photo !== undefined ||
      update.chip_dismiss !== undefined ||
      update.chip_refresh !== undefined
    ) {
      return new Response(null, { status: 400 });
    }

    const panelContext = readAtumPanelContext(update);
    try {
      await options.admit({
        updateId: update.update_id,
        chatId: chat.id,
        messageId: message.message_id,
        text: message.text,
        ...(panelContext === null ? {} : { panelContext }),
      });
    } catch {
      return new Response(null, { status: 503, headers: { "Retry-After": "1" } });
    }
    return new Response(null, { status: 204 });
  };
}
