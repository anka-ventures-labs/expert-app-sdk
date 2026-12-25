import type { ActionDecisionResult, ActionTurn, AppActionExecutor } from "./action-executor.js";
import { isPlainObject } from "./action-schema.js";

const MAX_BODY_BYTES = 1_024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ActionConfirmationHandlerOptions<THost> {
  readonly executor: AppActionExecutor<THost>;
  /** Return the server-built turn, or null for 401. Never read a binding from the body. */
  readonly authenticate: (request: Request) => Promise<ActionTurn<THost> | null>;
  /** Wrap `requestIsSameOrigin` from `./proxy` with the configured public origin. */
  readonly isSameOrigin: (request: Request) => boolean;
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

/** Stops reading at the cap, so a missing or false Content-Length does not help. */
async function readBody(request: Request): Promise<string | "too_large" | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return "too_large";
  if (!request.body) return "";
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    return UTF8_DECODER.decode(bytes.subarray(0, length));
  } catch {
    return null;
  }
}

function safeReceipt(result: ActionDecisionResult): object {
  const stale = "reasonCode" in result && result.reasonCode === "stale";
  return {
    receipt: {
      status: stale ? "stale" : result.status,
      summary: result.summary,
      ...("link" in result && result.link
        ? { link: { label: result.link.label, path: result.link.path } }
        : {}),
    },
  };
}

/**
 * `POST { "confirmationId": string, "decision": "confirm" | "cancel" }` for web
 * and panel. The id selects nothing on its own: the turn comes from the
 * session, and an id that does not belong to it is just expired.
 */
export function createActionConfirmationHandler<THost>(
  options: ActionConfirmationHandlerOptions<THost>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "POST" });
    if (!options.isSameOrigin(request)) return json(403, { error: "forbidden" });
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return json(415, { error: "unsupported_media_type" });
    }
    const turn = await options.authenticate(request);
    if (!turn) return json(401, { error: "unauthorized" });
    const text = await readBody(request);
    if (text === "too_large") return json(413, { error: "payload_too_large" });

    let body: unknown = null;
    if (text !== null) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    if (
      !isPlainObject(body) ||
      Object.keys(body).length !== 2 ||
      typeof body.confirmationId !== "string" ||
      (body.decision !== "confirm" && body.decision !== "cancel")
    ) {
      return json(422, { error: "invalid_request" });
    }
    const input = { ...turn, ref: { id: body.confirmationId } };
    try {
      const result =
        body.decision === "confirm"
          ? await options.executor.confirm(input)
          : await options.executor.cancel(input);
      return json(200, safeReceipt(result));
    } catch {
      // The store may have been reached, so this must not read as "nothing happened".
      return json(503, { error: "unavailable" });
    }
  };
}
