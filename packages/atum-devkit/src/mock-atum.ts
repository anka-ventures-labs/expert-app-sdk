import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ResolvedProtocolInfo } from "./protocol.js";

export interface RecordedBotApiCall {
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | undefined;
  readonly body: unknown;
  readonly schemaValid: boolean;
  readonly schemaError?: string | undefined;
  readonly receivedAt: number;
  responseSentAt?: number | undefined;
}

interface GateHandle {
  readonly arrived: Promise<void>;
  release(): void;
}

export interface MockAtumPlatform {
  readonly origin: string;
  readonly port: number;
  readonly issuer: string;
  readonly botToken: string;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly calls: RecordedBotApiCall[];
  holdNextSendMessage(): GateHandle;
  waitForCallCount(method: string, count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > 0 ? JSON.parse(text) : {};
}

export async function startMockAtumPlatform(options: {
  readonly protocol: ResolvedProtocolInfo;
  readonly botToken: string;
}): Promise<MockAtumPlatform> {
  // Per-run ephemeral key pair — never derived from slug or app id (§4.4).
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const calls: RecordedBotApiCall[] = [];
  const prefix = `/bot${options.botToken}/`;
  let nextMessageId = 1001;
  let callWaiters: (() => void)[] = [];

  let activeGate: {
    resolveArrived: () => void;
    releasePromise: Promise<void>;
    release: () => void;
  } | null = null;

  function notifyWaiters(): void {
    const pending = callWaiters;
    callWaiters = [];
    for (const wake of pending) wake();
  }

  function holdNextSendMessage(): GateHandle {
    let resolveArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      resolveArrived = r;
    });
    let releaseFn!: () => void;
    const releasePromise = new Promise<void>((r) => {
      releaseFn = r;
    });
    const safetyTimer = setTimeout(() => {
      releaseFn();
    }, 3_000);
    const release = (): void => {
      clearTimeout(safetyTimer);
      releaseFn();
    };
    activeGate = { resolveArrived, releasePromise, release };
    return { arrived, release };
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method !== "POST" || !url.pathname.startsWith(prefix)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }));
        return;
      }

      const method = url.pathname.slice(prefix.length);
      const idempotencyHeader = req.headers["x-atum-idempotency-key"];
      const idempotencyKey = Array.isArray(idempotencyHeader)
        ? idempotencyHeader[0]
        : idempotencyHeader;

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: invalid JSON" }));
        return;
      }

      const requestSchema = options.protocol.api.BotApiMethodRequestSchemas[method];
      let schemaValid = false;
      let schemaError: string | undefined;
      if (!requestSchema) {
        schemaError = `Unsupported Bot API method: ${method}`;
      } else {
        const parsed = requestSchema.safeParse(body);
        if (parsed.success) {
          schemaValid = true;
        } else {
          schemaError = String(parsed.error);
        }
      }

      if (schemaValid && idempotencyKey !== undefined) {
        const keyCheck = options.protocol.api.BotApiIdempotencyKeySchema.safeParse(idempotencyKey);
        if (!keyCheck.success) {
          schemaValid = false;
          schemaError = `Invalid X-Atum-Idempotency-Key: ${idempotencyKey}`;
        }
      }

      const record: RecordedBotApiCall = {
        method,
        path: url.pathname,
        idempotencyKey,
        body,
        schemaValid,
        schemaError,
        receivedAt: Date.now(),
      };
      calls.push(record);
      notifyWaiters();

      if (method === "sendMessage" && activeGate) {
        const gate = activeGate;
        activeGate = null;
        gate.resolveArrived();
        await gate.releasePromise;
      }

      if (!schemaValid) {
        record.responseSentAt = Date.now();
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: `Bad Request: ${schemaError ?? "invalid request"}`,
          }),
        );
        return;
      }

      if (method === "sendMessage") {
        const payload = body as { chat_id: number | string; text: string };
        const chatId = typeof payload.chat_id === "string" ? Number(payload.chat_id) : payload.chat_id;
        const responseEnvelope = {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1000),
            chat: {
              id: chatId,
              type: "private",
              first_name: "Ada",
            },
            from: {
              id: 99_001,
              is_bot: true,
              first_name: "Atum Devkit Mock",
            },
            text: payload.text,
          },
        };
        // Validate mock response against the app's own protocol response schema too.
        options.protocol.api.BotApiMethodResponseSchemas.sendMessage?.parse(responseEnvelope);
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(responseEnvelope));
        return;
      }

      if (method === "getCapabilities") {
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              spec_level: "atum.bot-api/1.1",
              features: ["rich", "chips"],
            },
          }),
        );
        return;
      }

      if (method === "sendChatAction") {
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }

      record.responseSentAt = Date.now();
      res.writeHead(501, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 501,
          description: `Method ${method} requires app-protocol >= 0.2.0 (S2)`,
        }),
      );
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock Atum platform failed to bind a loopback TCP port");
  }

  async function waitForCallCount(method: string, count: number, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (calls.filter((c) => c.method === method).length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} "${method}" call(s) on mock platform (saw ${calls.filter((c) => c.method === method).length})`,
        );
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, Math.min(remaining, 100));
        callWaiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }
  }

  async function close(): Promise<void> {
    if (activeGate) {
      activeGate.release();
      activeGate = null;
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    });
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    issuer: "https://platform.devkit.atum.test",
    botToken: options.botToken,
    publicKey,
    privateKey,
    calls,
    holdNextSendMessage,
    waitForCallCount,
    close,
  };
}
