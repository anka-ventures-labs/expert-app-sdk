import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createAtumBotClient } from "@anka-ventures/expert-atum/bot-api";
import {
  BotApiMethodRequestSchemas,
  BotApiUpdateSchema,
  type BotApiUpdate,
} from "@atum-platform/app-protocol";
import type { AppConfig } from "./config.ts";

export interface SavedReplyRecord {
  readonly updateId: number;
  readonly chatId: number;
  readonly text: string;
  readonly idempotencyKey: string;
  delivered: boolean;
}

export interface WebhookRuntime {
  readonly processedUpdates: Map<number, SavedReplyRecord>;
  readonly pendingDeliveries: Set<Promise<void>>;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;
const BOT_API_PRODUCTION_ORIGIN = "https://api.atumplatform.com";
const APP_NAME = "{{APP_NAME}}";

function secretsEqual(expected: string, received: string | undefined): boolean {
  if (!received) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const receivedBytes = Buffer.from(received, "utf8");
  if (expectedBytes.length !== receivedBytes.length) return false;
  return timingSafeEqual(expectedBytes, receivedBytes);
}

function createTransportFetch(loopbackOrigin: string | undefined): typeof fetch {
  if (!loopbackOrigin) return fetch;
  const target = new URL(loopbackOrigin);
  return (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin === BOT_API_PRODUCTION_ORIGIN) {
      parsed.protocol = target.protocol;
      parsed.host = target.host;
    }
    return fetch(parsed, init);
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new RangeError("Request body too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function buildReplyText(update: BotApiUpdate): string | null {
  if (!("message" in update)) return null;
  const text = update.message.text?.trim();
  if (!text) {
    return `Welcome to ${APP_NAME}. Send a text message or /start to explore available routes.`;
  }
  if (text === "/start" || text.startsWith("/start ")) {
    return `Welcome to ${APP_NAME}. Open the panel for Chat, Library, Account, or Settings, or ask a question here to get started.`;
  }
  return `${APP_NAME} received your message: ${text}`;
}

export function createWebhookRuntime(config: AppConfig): WebhookRuntime {
  const processedUpdates = new Map<number, SavedReplyRecord>();
  const pendingDeliveries = new Set<Promise<void>>();
  const botClient = createAtumBotClient({
    token: config.botToken,
    fetch: createTransportFetch(config.botApiTransportUrl),
  });

  async function deliverReply(record: SavedReplyRecord): Promise<void> {
    const requestPayload = BotApiMethodRequestSchemas.sendMessage.parse({
      chat_id: record.chatId,
      text: record.text,
    });
    const outcome = await botClient.sendMessage(
      record.chatId,
      { text: requestPayload.text },
      record.idempotencyKey,
    );
    if (outcome.status === "accepted") {
      record.delivered = true;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
      return;
    }

    const headerValue = req.headers["x-telegram-bot-api-secret-token"];
    const secret = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (!secretsEqual(config.webhookSecret, secret)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized_webhook" }));
      return;
    }

    let parsedJson: unknown;
    try {
      const raw = await readBody(req);
      parsedJson = JSON.parse(raw);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
      return;
    }

    const parsedUpdate = BotApiUpdateSchema.safeParse(parsedJson);
    if (!parsedUpdate.success) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "invalid_update" }));
      return;
    }

    const update = parsedUpdate.data;
    const existing = processedUpdates.get(update.update_id);
    if (existing) {
      // Duplicate update_id: acknowledge idempotently without sending a second reply.
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, duplicate: true }));
      return;
    }

    const replyText = buildReplyText(update);
    const chatId = "message" in update ? update.message.chat.id : update.chip_dismiss.chat.id;
    const record: SavedReplyRecord = {
      updateId: update.update_id,
      chatId,
      text: replyText ?? "",
      idempotencyKey: `update:${update.update_id}`,
      delivered: false,
    };
    // Persist the reply record before acknowledging or sending.
    processedUpdates.set(update.update_id, record);

    const shouldReply =
      replyText !== null && "message" in update && update.message.chat.type === "private";
    let releaseTracked!: () => void;
    let trackedDelivery: Promise<void> | null = null;
    if (shouldReply) {
      trackedDelivery = new Promise<void>((resolveDone) => {
        releaseTracked = resolveDone;
      });
      pendingDeliveries.add(trackedDelivery);
    }

    // Acknowledge webhook delivery and flush the HTTP response BEFORE starting outbound Bot API work.
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }), () => {
      if (!shouldReply) return;
      void deliverReply(record).finally(() => {
        if (trackedDelivery) pendingDeliveries.delete(trackedDelivery);
        releaseTracked();
      });
    });
  }

  return { processedUpdates, pendingDeliveries, handle };
}
