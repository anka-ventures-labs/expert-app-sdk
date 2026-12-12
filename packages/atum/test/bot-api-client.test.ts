import { describe, expect, it, vi } from "vitest";

import { createAtumBotClient } from "../src/bot-api.js";

type Fetch = typeof globalThis.fetch;
const message = { message_id: 9, date: 1, chat: { id: 32, type: "private", first_name: "Sam" },
  from: { id: 7, is_bot: true, first_name: "Bot" }, text: "Hi" };

function setup(body: unknown, status = 200, options: { baseUrl?: string; timeoutMs?: number } = {}) {
  const fetch = vi.fn<Fetch>().mockImplementation(async () => Response.json(body, { status }));
  return { fetch, bot: createAtumBotClient({ token: "fixture", fetch, ...options }) };
}

function request(fetch: ReturnType<typeof setup>["fetch"], index = 0) {
  const [url, init] = fetch.mock.calls[index]!;
  return { url: String(url), init: init!, body: JSON.parse(String(init!.body)) as unknown };
}

describe("Bot API transport", () => {
  it("keeps the default endpoint and the 0.1 request bytes", async () => {
    const { bot, fetch } = setup({ ok: true, result: message });
    const payload = { text: "Hi", parse_mode: "HTML", disable_notification: true } as const;
    await bot.sendMessage(32, payload, "turn:1");
    const { url, init } = request(fetch);
    expect(url).toBe("https://api.atumplatform.com/botfixture/sendMessage");
    expect(init.body).toBe(JSON.stringify({ ...payload, chat_id: 32 }));
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["https://bot.example.test", "https://bot.example.test/botfixture/getMe"],
    ["https://bot.example.test/atum/", "https://bot.example.test/atum/botfixture/getMe"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787/botfixture/getMe"],
    ["http://localhost:8787/mock", "http://localhost:8787/mock/botfixture/getMe"],
  ])("sends to a configured base URL %s", async (baseUrl, expected) => {
    const { bot, fetch } = setup({ ok: true, result: { id: 7, is_bot: true, first_name: "Bot" } }, 200, { baseUrl });
    expect(await bot.getMe()).toMatchObject({ status: "accepted", value: { id: 7 } });
    expect(request(fetch).url).toBe(expected);
  });

  it.each([
    "http://bot.example.test", "https://user:pass@bot.example.test", "https://bot.example.test/?a=1",
    "https://bot.example.test/#x", "ftp://bot.example.test", "not a url",
  ])("refuses an unsafe base URL %s, which would expose the token", baseUrl => {
    expect(() => createAtumBotClient({ token: "fixture", baseUrl })).toThrow(TypeError);
  });

  it("applies the client and per-call timeouts and reports a timeout as unknown", async () => {
    const fetch = vi.fn<Fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const bot = createAtumBotClient({ token: "fixture", fetch, timeoutMs: 10 });
    expect(await bot.sendMessage(32, { text: "Hi" }, "turn:1")).toEqual({ status: "unknown", cause: "timeout" });
    expect(await bot.getMe({ timeoutMs: 5 })).toEqual({ status: "unknown", cause: "timeout" });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const timeoutMs of [0, -1, 1.5, 120_001, Number.NaN]) {
      await expect(bot.getMe({ timeoutMs })).rejects.toThrow(RangeError);
      expect(() => createAtumBotClient({ token: "fixture", fetch, timeoutMs })).toThrow(RangeError);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports an unreadable success body as an unconfirmed response", async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValue(new Response("<html>", { status: 200 }));
    const bot = createAtumBotClient({ token: "fixture", fetch });
    expect(await bot.sendMessage(32, { text: "Hi" }, "turn:1"))
      .toEqual({ status: "unknown", cause: "unconfirmed_response", httpStatus: 200 });
  });
});

describe("Bot API outcomes", () => {
  it("returns a typed parse rejection with the raw fields and never falls back", async () => {
    const { bot, fetch } = setup({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
    expect(await bot.sendMessage(32, { text: "<b>", parse_mode: "HTML" }, "turn:1")).toEqual({
      status: "rejected", code: 400, reason: "parse_entities", httpStatus: 400, errorCode: 400,
      description: "Bad Request: can't parse entities",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps an idempotency conflict unknown without retrying", async () => {
    const { bot, fetch } = setup({ ok: false, error_code: 409, description: "Conflict: idempotency key reused" }, 409);
    expect(await bot.sendMessage(32, { text: "Hi" }, "turn:1")).toEqual({
      status: "unknown", cause: "idempotency_conflict", reason: "idempotency_conflict",
      httpStatus: 409, errorCode: 409, description: "Conflict: idempotency key reused",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a repeated link completion unknown, since the first may have committed", async () => {
    const { bot } = setup({ ok: false, error_code: 400, description: "Bad Request: invalid panel operation" }, 400);
    expect(await bot.completeLink({
      profile: "atum.bot-link-completion/1", attempt_id: "88888888-8888-4888-8888-888888888888",
      app_version_id: "44444444-4444-4444-8444-444444444444", user_id: 32, expected_revision: 2, state: "linked",
    })).toMatchObject({ status: "unknown", cause: "unconfirmed_response", reason: "invalid_parameters" });
  });

  it("reports a rate limit on a replay as a refusal of that attempt only", async () => {
    const { bot, fetch } = setup({ ok: false, error_code: 429, description: "Too Many Requests",
      parameters: { retry_after: 7 } }, 429);
    expect(await bot.sendMessage(32, { text: "Hi" }, "turn:1")).toMatchObject({
      status: "rejected", reason: "rate_limited", retryAfterSeconds: 7,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps an unlisted conflict unknown and an unlisted 4xx rejected as unspecified", async () => {
    const conflict = setup({ ok: false, error_code: 409, description: "Conflict: something new" }, 409);
    expect(await conflict.bot.getMe()).toMatchObject({ status: "unknown", cause: "unconfirmed_response" });
    const refusal = setup({ ok: false, error_code: 400, description: "Bad Request: something new" }, 400);
    expect(await refusal.bot.getMe()).toMatchObject({ status: "rejected", reason: "unspecified" });
    const mismatch = setup({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 403);
    expect(await mismatch.bot.getMe()).toMatchObject({ status: "unknown", httpStatus: 403, errorCode: 400 });
  });

  it("returns chip conflicts with the classified reason", async () => {
    const { bot } = setup({ ok: false, error_code: 409, description: "Conflict: binding_revision_mismatch",
      parameters: { current_revision: 3, current_binding_revision: 2 } }, 409);
    expect(await bot.setChatChips(32, { expected_revision: 3, expected_binding_revision: 1, chips: [] })).toEqual({
      status: "conflict", reason: "binding_revision_mismatch", currentRevision: 3, currentBindingRevision: 2,
    });
  });
});

describe("Bot API methods", () => {
  it("sends each typed method's request body", async () => {
    const { bot, fetch } = setup({ ok: true, result: true });
    await bot.deleteWebhook();
    await bot.setWebhook({ url: "https://app.example.test/hook", secret_token: "s3cret" });
    await bot.sendChatAction(32);
    await bot.authorizeLaunch("99999999-9999-4999-8999-999999999999");
    await bot.getFile("file_0123456789abcdef");
    await bot.getLinkAttempt(32);
    expect(fetch.mock.calls.map((_call, index) => {
      const { url, body } = request(fetch, index);
      return [url.slice(url.lastIndexOf("/") + 1), body];
    })).toEqual([
      ["deleteWebhook", {}],
      ["setWebhook", { url: "https://app.example.test/hook", secret_token: "s3cret" }],
      ["sendChatAction", { chat_id: 32, action: "typing" }],
      ["authorizeLaunch", { launch_id: "99999999-9999-4999-8999-999999999999" }],
      ["getFile", { file_id: "file_0123456789abcdef" }],
      ["getLinkAttempt", { user_id: 32 }],
    ]);
  });

  it("preserves the compact 0.1 receipt while validating full typed replies", async () => {
    const { bot } = setup({ ok: true, result: { ...message, extra_field: "kept" } });
    expect(await bot.sendMessage(32, { text: "Hi" }, "turn:1")).toEqual({ status: "accepted", value: { messageId: 9 } });
    const { bot: typed } = setup({ ok: true, result: message });
    expect(await typed.call("sendMessage", { chat_id: 32, text: "Hi" }, { idempotencyKey: "turn:1" }))
      .toEqual({ status: "accepted", value: message });
  });

  it.each([
    { ok: false, error_code: 400, description: "" },
    { ok: false, error_code: 400, description: "Bad Request: BUTTON_URL_INVALID", parameters: { retry_after: -1 } },
  ])("keeps malformed error envelopes unknown", async body => {
    const { bot } = setup(body, 400);
    expect(await bot.getMe()).toMatchObject({ status: "unknown", cause: "unconfirmed_response", httpStatus: 400 });
  });

  it.each([
    ["getWebhookInfo with invalid updates", (bot: ReturnType<typeof createAtumBotClient>) => bot.getWebhookInfo(),
      { url: "", has_custom_certificate: false, pending_update_count: 0, allowed_updates: [7] }],
    ["getFile with invalid size", (bot: ReturnType<typeof createAtumBotClient>) => bot.getFile("file_0123456789abcdef"),
      { file_id: "file_0123456789abcdef", file_unique_id: "fu_0123456789abcdef", file_size: "3", file_path: "media/a.jpg" }],
    ["getLinkAttempt with invalid IDs", (bot: ReturnType<typeof createAtumBotClient>) => bot.getLinkAttempt(32),
      { attempt_id: "a", app_version_id: "b", user_id: 32, expected_revision: 1 }],
    ["sendPhoto with incomplete receipt", (bot: ReturnType<typeof createAtumBotClient>) =>
      bot.call("sendPhoto", { chat_id: 32, photo: "https://app.example/photo.jpg" }, { idempotencyKey: "photo:1" }),
      { message_id: 9, chat: { id: 32, type: "private" }, from: { is_bot: true } }],
    ["getFile", (bot: ReturnType<typeof createAtumBotClient>) => bot.getFile("file_0123456789abcdef"),
      { file_id: "file_0123456789abcdef", file_unique_id: "fu_0123456789abcdef", file_size: 3, file_path: "media/../secret" }],
    ["getFile for another file", (bot: ReturnType<typeof createAtumBotClient>) => bot.getFile("file_0123456789abcdef"),
      { file_id: "file_other0123456789", file_unique_id: "fu_0123456789abcdef", file_size: 3, file_path: "media/a.jpg" }],
    ["getLinkAttempt for another user", (bot: ReturnType<typeof createAtumBotClient>) => bot.getLinkAttempt(32),
      { attempt_id: "88888888-8888-4888-8888-888888888888", app_version_id: "44444444-4444-4444-8444-444444444444", user_id: 33, expected_revision: 1 }],
    ["redeemLaunch with a malformed envelope", (bot: ReturnType<typeof createAtumBotClient>) => bot.redeemLaunch({
      profile: "atum.app-launch-redeem/2", code: "A".repeat(43), idempotency_key: "99999999-9999-4999-8999-999999999999",
      app_version_id: "44444444-4444-4444-8444-444444444444", audience: "https://app.example.test",
    }), { outcome: "redeemed", replay: false, wire: { profile: "atum.app-launch/2" } }],
    ["sendMessage to another chat", (bot: ReturnType<typeof createAtumBotClient>) =>
      bot.call("sendMessage", { chat_id: 32, text: "Hi" }, { idempotencyKey: "turn:1" }),
    { ...message, chat: { ...message.chat, id: 33 } }],
  ])("keeps an unconfirmed %s result unknown", async (_name, invoke, result) => {
    const { bot } = setup({ ok: true, result });
    expect(await invoke(bot)).toMatchObject({ status: "unknown", cause: "unconfirmed_response", httpStatus: 200 });
  });

  it("enforces the private-bot rules before sending", async () => {
    const { bot, fetch } = setup({ ok: true, result: true });
    const call = bot.call as (method: string, params: object, options?: object) => Promise<unknown>;
    await expect(call("sendMessage", { chat_id: 32, text: "Hi" })).rejects.toThrow(TypeError);
    await expect(call("sendMessage", { chat_id: 32, text: "Hi" }, { idempotencyKey: "not a key!" })).rejects.toThrow(TypeError);
    await expect(call("sendMessage", { chat_id: -5, text: "Hi" }, { idempotencyKey: "turn:1" })).rejects.toThrow(RangeError);
    await expect(call("sendChatAction", { chat_id: "32", action: "typing" })).rejects.toThrow(RangeError);
    await expect(call("setChatChips", { chat_id: 32, expected_revision: 1, chips: [] })).rejects.toThrow(TypeError);
    await expect(call("getMe", {}, { idempotencyKey: "turn:1" })).rejects.toThrow(TypeError);
    await expect(call("logOut", {})).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
