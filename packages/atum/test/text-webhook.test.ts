import { describe, expect, it, vi } from "vitest";
import { createAtumTextWebhook } from "../src/text-webhook.js";

const fixture = { update_id: 4, message: { message_id: 2, date: 100,
  from: { id: 17, is_bot: false, first_name: "Fixture" },
  chat: { id: 17, type: "private", first_name: "Fixture" }, text: "hello" } };
const post = (body: unknown, secret = "test-secret") => new Request("https://example.org/hook", {
  method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(body),
});

describe("private text webhook", () => {
  it("checks credentials before reading, and ACKs only after admission", async () => {
    const admit = vi.fn(async () => {});
    const route = createAtumTextWebhook({ secret: "test-secret", admit });
    expect(() => createAtumTextWebhook({ secret: "", admit })).toThrow();
    const wrong = post(fixture, "bad");
    expect((await route(wrong)).status).toBe(401);
    expect(wrong.bodyUsed).toBe(false);
    admit.mockRejectedValueOnce(new Error("unavailable"));
    expect((await route(post(fixture))).status).toBe(503);
    expect((await route(post(fixture))).status).toBe(204);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(admit).toHaveBeenLastCalledWith({ chatId: 17, messageId: 2, updateId: 4, text: "hello" });
  });

  it("ignores other surfaces and rejects ambiguous identities and oversized bodies", async () => {
    const admit = vi.fn(async () => {});
    const route = createAtumTextWebhook({ secret: "test-secret", admit });
    expect((await route(post({ update_id: 2, chip_dismiss: {} }))).status).toBe(204);
    expect((await route(post({ ...fixture, message: { ...fixture.message, chat: { id: 17, type: "group" } } }))).status).toBe(204);
    expect((await route(post({ ...fixture, message: { ...fixture.message, from: { id: 18, is_bot: false } } }))).status).toBe(400);
    expect((await route(post("x".repeat(65536)))).status).toBe(413);
    expect(admit).not.toHaveBeenCalled();
  });
});
