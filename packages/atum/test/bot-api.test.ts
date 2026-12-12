import { afterEach, describe, expect, it, vi } from "vitest";
import { createAtumBotClient, readAtumChipDismiss, readAtumStartParam } from "../src/bot-api.js";

const receipt = { ok: true, result: { message_id: 7, chat: { type: "private", id: 32 }, from: { is_bot: true } } };
const snapshot = {
  expected_revision: 2,
  expected_binding_revision: 4,
  chips: [{ id: "resume", text: "Continue", atum_reply: {}, route_id: "workspace", lang: "en" }],
} as const;
function setup(body: unknown, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(body, { status }));
  return { fetch, bot: createAtumBotClient({ token: "fixture", fetch }) };
}

describe("private Bot API", () => {
  afterEach(() => vi.useRealTimers());

  it("negotiates features and sends a rich reply with a stable operation key", async () => {
    const { bot, fetch } = setup(receipt);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { spec_level: "atum.bot-api/1.3", features: ["rich", "chat_chips"] } }));
    expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips"] });
    const message = {
      text: "<b>Saved</b>", parse_mode: "HTML",
      atum: { cards: [{ title: "Summary", buttons: [{ text: "Open", url: "https://example.org/view", atum_route: { route_id: "view" } }] }], push_preview: "Update" },
      disable_notification: true,
    } as const;
    expect(await bot.sendMessage(32, message, "turn:1")).toEqual({ status: "accepted", value: { messageId: 7 } });
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe("https://api.atumplatform.com/botfixture/sendMessage");
    expect(init).toMatchObject({ redirect: "error", method: "POST", headers: { "X-Atum-Idempotency-Key": "turn:1" } });
    expect(JSON.parse(String(init?.body))).toEqual({ ...message, chat_id: 32 });
  });

  it("sends a photo with its own idempotency key and push preview", async () => {
    const { bot, fetch } = setup(receipt);
    const photo = { photo: "https://example.org/image.jpg", caption: "Preview", atum: { push_preview: "New image" } };
    expect(await bot.sendPhoto(32, photo, "asset:1")).toEqual({ status: "accepted", value: { messageId: 7 } });
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.atumplatform.com/botfixture/sendPhoto");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ ...photo, chat_id: 32 });
  });

  it.each([
    [200, { ok: true, result: {} }], [502, {}], [400, {}], [408, { ok: false, error_code: 408 }],
    [409, { ok: false, error_code: 409 }], [200, { ...receipt, result: { ...receipt.result, chat: { type: "private", id: 33 } } }],
  ])("keeps ambiguous sends unknown (%i)", async (status, body) => {
    const { bot, fetch } = setup(body, Number(status));
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:1"))
      .toMatchObject({ status: "unknown", cause: "unconfirmed_response", httpStatus: status });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves a definite refusal and rate limit without automatic retry", async () => {
    const { bot, fetch } = setup({ ok: false, error_code: 429, description: "Rate limit", parameters: { retry_after: 4 } }, 429);
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:1")).toEqual({
      status: "rejected", code: 429, retryAfterSeconds: 4, reason: "unspecified",
      httpStatus: 429, errorCode: 429, description: "Rate limit",
    });
    fetch.mockRejectedValueOnce(new Error("connection lost"));
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:2")).toEqual({ status: "unknown", cause: "transport" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("sends both revisions on publish and clear, and returns a conflict without retry", async () => {
    const { bot, fetch } = setup({ ok: true, result: { revision: 3, unchanged: false } });
    expect(await bot.setChatChips(32, snapshot)).toEqual({ status: "accepted", value: { revision: 3, unchanged: false } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ chat_id: 32, ...snapshot });
    fetch.mockResolvedValueOnce(Response.json({ ok: false, error_code: 409, parameters: { current_binding_revision: 5 } }, { status: 409 }));
    expect(await bot.setChatChips(32, { ...snapshot, chips: [] })).toEqual({ status: "conflict", currentBindingRevision: 5 });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ chat_id: 32, ...snapshot, chips: [] });
    await expect(bot.setChatChips(32, { ...snapshot, expected_binding_revision: NaN })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("renews typing once per interval, drains an in-flight action, and stops", async () => {
    vi.useFakeTimers();
    const { bot, fetch } = setup({ ok: true, result: true });
    let release!: (value: Response) => void;
    fetch.mockResolvedValueOnce(Response.json({ ok: true, result: true }))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const typing = bot.startTyping(32);
    await vi.advanceTimersByTimeAsync(12000);
    expect(fetch).toHaveBeenCalledTimes(2);
    let done = false;
    const stopped = typing.stop().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release(Response.json({ ok: true, result: true }));
    await stopped;
    await vi.advanceTimersByTimeAsync(12000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("decodes an authenticated private dismissal with its exact instance and revision", () => {
    const event = { chat: { id: 32, type: "private" }, from: { id: 32, is_bot: false }, date: 1,
      chip_id: "resume", instance_id: "chip_0123456789abcdef", revision: 3 };
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: event })).toEqual({
      updateId: 5, chatId: 32, chipId: "resume", instanceId: "chip_0123456789abcdef", revision: 3,
    });
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: { ...event, from: { ...event.from, id: 33 } } })).toBeNull();
  });

  it("reads a single bounded navigation hint", () => {
    expect(readAtumStartParam("#atum_start_param=view_123")).toBe("view_123");
    for (const value of ["", "a&other=b", "../a", "%2F", "x".repeat(65), "abc\n"]) {
      expect(readAtumStartParam("#atum_start_param=" + value)).toBeNull();
    }
  });
});
