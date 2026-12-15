import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createAtumBotClient, type AtumChatChip } from "@anka-ventures/expert-atum/bot-api";
import {
  BotApiMethodRequestSchemas,
  BotApiUpdateSchema,
  type BotApiUpdate,
} from "@atum-platform/app-protocol";
import type { AppConfig } from "./config.ts";
import type { AppStore } from "./store.ts";

/** What the app holds for a chat it verified as linked. */
export interface LinkedChat {
  /** The binding revision chips are published against. */
  readonly bindingRevision: number;
}

export interface WebhookDeps {
  /**
   * Look the chat up in your own link store. Return `null` when it holds no link.
   * Throw when the lookup itself fails: the handler then answers 503, never 200 or 410.
   */
  readonly findLink?: ((chatId: number) => LinkedChat | null | Promise<LinkedChat | null>) | undefined;
  /** The chips a linked chat should show right now. Return `[]` when there is nothing to show. */
  readonly buildChips?:
    | ((chatId: number) => readonly AtumChatChip[] | Promise<readonly AtumChatChip[]>)
    | undefined;
}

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
  /** Register the webhook with `chip_refresh`. Does nothing unless `ATUM_CHIP_REFRESH_ENABLED` is on. */
  registerWebhook(): Promise<void>;
  /** Send every queued link report. Safe to call at any time; calls run one after another. */
  flushBindingReports(): Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;
const BOT_API_PRODUCTION_ORIGIN = "https://api.atumplatform.com";
const APP_NAME = "{{APP_NAME}}";
const LINK_REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** Replace with chips computed from your own committed state. */
function starterChips(): readonly AtumChatChip[] {
  return [{ id: "continue", text: "Continue", lang: "en", atum_reply: { text: "Continue" } }];
}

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

export function createWebhookRuntime(
  config: AppConfig,
  store?: AppStore,
  deps: WebhookDeps = {},
): WebhookRuntime {
  const processedUpdates = new Map<number, SavedReplyRecord>();
  const refreshedUpdateIds = new Set<number>();
  const pendingDeliveries = new Set<Promise<void>>();
  const buildChips = deps.buildChips ?? starterChips;
  const findLink =
    deps.findLink ??
    (store
      ? (chatId: number): LinkedChat | null => {
          const binding = store.getBotBinding(config.botId, chatId);
          if (!binding || binding.state !== "linked") return null;
          const reported = store.bindingReports.get(chatId)?.platformBindingRevision;
          return { bindingRevision: reported ?? binding.bindingRevision };
        }
      : undefined);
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

  function track(work: Promise<void>): Promise<void> {
    const tracked = work.catch(() => undefined).finally(() => pendingDeliveries.delete(tracked));
    pendingDeliveries.add(tracked);
    return tracked;
  }

  async function registerWebhook(): Promise<void> {
    if (!config.chipRefreshEnabled) return;
    try {
      const registered = await botClient.setWebhook(new URL("/atum/webhook", config.appOrigin).href, {
        secretToken: config.webhookSecret,
        allowedUpdates: ["message", "chip_refresh"],
      });
      if (registered.status !== "accepted") {
        console.warn(`${APP_NAME}: webhook registration was not accepted (${registered.status}).`);
      } else if (!registered.value.allowedUpdates.includes("chip_refresh")) {
        console.warn(`${APP_NAME}: Atum did not grant chip_refresh; registered for messages only.`);
      }
    } catch (error) {
      console.warn(`${APP_NAME}: webhook registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let reportQueue: Promise<void> = Promise.resolve();
  async function sendPendingBindingReports(): Promise<void> {
    if (!store || !config.chipRefreshEnabled) return;
    const blocked = new Set<number>();
    for (const report of store.pendingBindingReports()) {
      if (blocked.has(report.userId)) continue;
      const outcome = await botClient.reportBinding({
        userId: report.userId,
        state: report.state,
        reportId: report.reportId,
        reportSeq: report.reportSeq,
      });
      if (outcome.status === "accepted") {
        // applied, duplicate and stale are all final. A stale report lost to a newer one: never retry it.
        store.settleBindingReport(report.reportId, outcome.value.bindingRevision);
      } else if (outcome.status === "conflict") {
        console.warn(`${APP_NAME}: binding report ${report.reportId} reused a sequence number; dropping it.`);
        store.settleBindingReport(report.reportId);
      } else {
        // Don't let a relink overtake an unconfirmed unlink. Other chats can still drain.
        blocked.add(report.userId);
      }
    }
  }

  function flushBindingReports(): Promise<void> {
    reportQueue = reportQueue.then(sendPendingBindingReports, sendPendingBindingReports);
    return track(reportQueue);
  }

  async function publishChips(
    chatId: number,
    hint: { readonly reason: "expired" | "empty" | "never_set"; readonly revision: number },
    link: LinkedChat,
  ): Promise<void> {
    const chips = await buildChips(chatId);
    // On never_set an empty publish would clear the chat and remove the app's own starter chips.
    if (chips.length === 0 && hint.reason === "never_set") return;
    const snapshot = {
      chips,
      expected_revision: hint.revision,
      expected_binding_revision: link.bindingRevision,
    };
    BotApiMethodRequestSchemas.setChatChips.parse({ chat_id: chatId, ...snapshot });
    // One attempt. A conflict or an uncertain answer is left for the next hint or the next turn.
    await botClient.setChatChips(chatId, snapshot);
  }

  /**
   * A chip_refresh hint is not a turn. Answer with the status that is true:
   * 200 only after a link was read, 410 when the chat holds no link, and 503
   * when the feature is off here or the lookup failed. Never send a message
   * and never record presence: the hint does not mean the person is there.
   */
  async function handleChipRefresh(
    updateId: number,
    hint: {
      readonly chat: { readonly id: number };
      readonly reason: "expired" | "empty" | "never_set";
      readonly revision: number;
    },
    res: ServerResponse,
  ): Promise<void> {
    let link: LinkedChat | null;
    try {
      if (!config.chipRefreshEnabled || !findLink) throw new Error("chip_refresh is off");
      link = await findLink(hint.chat.id);
    } catch {
      writeJson(res, 503, { ok: false, error: "chip_refresh_unavailable" });
      return;
    }
    if (!link) {
      writeJson(res, 410, { ok: false, error: "chat_not_linked" });
      return;
    }
    const linked = link;
    const firstDelivery = !refreshedUpdateIds.has(updateId);
    refreshedUpdateIds.add(updateId);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }), () => {
      // A repeated update_id is acknowledged again and publishes nothing a second time.
      if (!firstDelivery) return;
      void track(
        publishChips(hint.chat.id, hint, linked).catch((error: unknown) => {
          console.warn(`${APP_NAME}: chip refresh publish failed: ${error instanceof Error ? error.message : String(error)}`);
        }),
      );
    });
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
    if ("chip_refresh" in update) {
      await handleChipRefresh(update.update_id, update.chip_refresh, res);
      return;
    }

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

    if (store && config.chipRefreshEnabled && "message" in update && update.message.chat.type === "private") {
      // The person wrote from a chat we hold a link for: confirm that link to Atum at most once a day.
      store.requeueLinkedBindingReport(chatId, LINK_REPORT_MAX_AGE_MS);
      res.once("finish", () => void flushBindingReports());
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

  return { processedUpdates, pendingDeliveries, handle, registerWebhook, flushBindingReports };
}
