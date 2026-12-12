// Replays Atum's behavioural Bot API vectors through the SDK client. The unit
// tests and the packed-consumer release check both use it, so it imports
// nothing by package name: the caller passes in the client factory and the
// contract's rejection classifier from whichever installation it is testing.
import { deepStrictEqual, equal, ok } from "node:assert/strict";

export const VECTORS_VERSION = "atum.app-protocol.vectors/1";
const SEND_METHODS = new Set(["sendMessage", "sendPhoto"]);
const CHAT_METHODS = new Set(["sendMessage", "sendPhoto", "sendChatAction", "setChatChips"]);
const SYNTHETIC_CHAT = 101;

function expectedOutcome(vector, classify) {
  const { status, body } = vector.response;
  if (status === 200) return { status: "accepted", value: body.result };
  if (vector.expect_reason === null) {
    ok(status >= 500, `${vector.name}: an unlisted 4xx vector needs a reason`);
    return { status: "unknown", cause: "unconfirmed_response", httpStatus: status };
  }
  const match = classify(status, body.description);
  equal(match?.reason, vector.expect_reason, `${vector.name}: contract table disagrees with vector`);
  // Pin ambiguous outcomes independently of the classifier used by the client.
  const ambiguous = vector.name === "completeLink.replay" || vector.name === "unknown.idempotency-conflict";
  equal(match.definite, !ambiguous, `${vector.name}: unexpected rejection certainty`);
  if (ambiguous) {
    return {
      status: "unknown", reason: match.reason, httpStatus: status,
      cause: match.reason === "idempotency_conflict" ? "idempotency_conflict" : "unconfirmed_response",
    };
  }
  return {
    status: "rejected", code: status, reason: match.reason, description: body.description,
    ...(match.detail !== undefined && { detail: match.detail }),
    ...(body.parameters?.retry_after !== undefined && { retryAfterSeconds: body.parameters.retry_after }),
  };
}

// The client enforces the SDK's private-bot rules before sending: numeric
// private chat IDs, a valid idempotency key on every send, and both chip
// revisions. A vector that breaks one of them is refused locally and then
// replayed with the smallest change that satisfies the rule.
function conform(method, body, key, index) {
  const conformed = { ...(body ?? {}) };
  if (CHAT_METHODS.has(method) && typeof conformed.chat_id !== "number") conformed.chat_id = SYNTHETIC_CHAT;
  if (method === "setChatChips") {
    conformed.expected_revision ??= 0;
    conformed.expected_binding_revision ??= 0;
  }
  if (method === "sendMessage" && conformed.text === undefined) conformed.text = "vector";
  const validKey = typeof key === "string" && /^[A-Za-z0-9:_-]{1,128}$/u.test(key) ? key : `vector:${index}`;
  return { body: conformed, key: SEND_METHODS.has(method) ? validKey : undefined };
}

async function attempt(createAtumBotClient, token, vector, method, body, key) {
  const requests = [];
  const bot = createAtumBotClient({
    token,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify(vector.response.body), {
        status: vector.response.status,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  try {
    const outcome = await bot.call(method, body, ...(key === undefined ? [] : [{ idempotencyKey: key }]));
    return { outcome, requests };
  } catch (error) {
    if (requests.length > 0) throw error;
    return { refused: error, requests };
  }
}

/**
 * One entry per vector. `run` resolves to how the vector was replayed:
 * `exact` (sent as recorded), `conformed` (refused locally, then replayed with
 * the SDK's rules applied), `response` (the recorded request is not one the
 * client makes; its response is classified through the same method) or
 * `classification` (no Bot API method; only the table is checked).
 */
export function botApiVectorCases(document) {
  equal(document.version, VECTORS_VERSION, "unsupported vector file version");
  // The wire contract also accepts a snapshot without the binding revision.
  // Exercise an exact SDK-valid publish in addition to that compatibility case.
  const chipPublish = {
    name: "sdk.chips-with-binding",
    request: {
      http_method: "POST",
      method: "setChatChips",
      body: {
        chat_id: 101, expected_revision: 3, expected_binding_revision: 2,
        chips: [{ id: "resume", text: "Continue", atum_reply: { text: "Continue" } }],
      },
    },
    response: { status: 200, body: { ok: true, result: { revision: 4, unchanged: false } } },
  };
  return [...document.cases, chipPublish].map((vector, index) => ({
    name: vector.name,
    async run({ createAtumBotClient, classifyBotApiRejection }) {
      const expected = expectedOutcome(vector, classifyBotApiRejection);
      const { http_method, method, body, headers } = vector.request;
      if (!method) return { name: vector.name, mode: "classification" };

      let mode = http_method === "POST" ? "exact" : "response";
      let sent = { body, key: headers?.["x-atum-idempotency-key"] };
      let result = mode === "exact"
        ? await attempt(createAtumBotClient, document.token, vector, method, sent.body, sent.key)
        : { refused: new Error(`${http_method} is not sent by the client`), requests: [] };
      if (result.refused) {
        if (mode === "exact") mode = "conformed";
        sent = conform(method, body, sent.key, index);
        result = await attempt(createAtumBotClient, document.token, vector, method, sent.body, sent.key);
        if (result.refused) throw result.refused;
      }

      equal(result.requests.length, 1, `${vector.name}: expected exactly one request`);
      const [{ url, init }] = result.requests;
      ok(url.endsWith(`/bot${document.token}/${method}`), `${vector.name}: wrong endpoint ${url}`);
      equal(init.method, "POST");
      equal(new Headers(init.headers).get("x-atum-idempotency-key"), sent.key ?? null,
        `${vector.name}: idempotency header`);
      deepStrictEqual(JSON.parse(init.body), sent.body, `${vector.name}: request body`);

      const { outcome } = result;
      equal(outcome.status, expected.status, `${vector.name}: outcome status`);
      for (const [field, value] of Object.entries(expected)) {
        deepStrictEqual(outcome[field], value, `${vector.name}: ${field}`);
      }
      return { name: vector.name, mode, method, status: outcome.status };
    },
  }));
}
