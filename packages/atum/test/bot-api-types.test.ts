import type { BotApiMethodRequestSchemas } from "@atum-platform/app-protocol";
import { describe, expectTypeOf, it } from "vitest";

import {
  createAtumBotClient,
  type AtumBotMessage,
  type AtumBotMethod,
  type AtumBotPhoto,
  type AtumBotRequest,
  type AtumBotResult,
  type AtumChipSnapshot,
} from "../src/bot-api.js";

// Checked by `npm run typecheck`. At run time these assertions do nothing.
describe("Bot API types", () => {
  it("derives the method set and wire types from the contract", () => {
    expectTypeOf<AtumBotMethod>().toEqualTypeOf<keyof typeof BotApiMethodRequestSchemas>();
    expectTypeOf<AtumBotResult<"getFile">>().toHaveProperty("file_path").toEqualTypeOf<string>();
    expectTypeOf<AtumBotResult<"getLinkAttempt">>().toExtend<null | { user_id: number }>();
    expectTypeOf<AtumBotRequest<"setWebhook">>().toHaveProperty("url");
  });

  it("keeps the hand-written 0.1 presentation types within the wire contract", () => {
    expectTypeOf<AtumBotMessage & { chat_id: number }>().toExtend<AtumBotRequest<"sendMessage">>();
    expectTypeOf<AtumBotPhoto & { chat_id: number }>().toExtend<AtumBotRequest<"sendPhoto">>();
    // AtumChatChip keeps its 0.1 `icon: string`; Atum validates the glyph name.
  });

  it("keeps the 0.1 call shapes", () => {
    const bot = createAtumBotClient({ token: "fixture", fetch: async () => Response.json({}) });
    // 0.1 call sites, compiled but never run.
    const calls = (message: AtumBotMessage, photo: AtumBotPhoto, snapshot: AtumChipSnapshot) => [
      bot.sendMessage(1, message, "turn:1"), bot.sendPhoto(1, photo, "asset:1"),
      bot.setChatChips(1, snapshot), bot.getCapabilities(), bot.startTyping(1).stop(),
    ];
    expectTypeOf(calls).returns.toBeArray();
    expectTypeOf(bot.startTyping).returns.toEqualTypeOf<{ stop(): Promise<void> }>();
    type Sent = Awaited<ReturnType<typeof bot.sendMessage>>;
    expectTypeOf<Extract<Sent, { status: "accepted" }>["value"]>().toEqualTypeOf<{ messageId: number }>();
    expectTypeOf<Extract<Sent, { status: "rejected" }>>().toHaveProperty("code").toEqualTypeOf<number>();
    expectTypeOf<Extract<Sent, { status: "rejected" }>["retryAfterSeconds"]>().toEqualTypeOf<number | undefined>();
    type Capabilities = Awaited<ReturnType<typeof bot.getCapabilities>>;
    expectTypeOf<Extract<Capabilities, { status: "accepted" }>["value"]>().toExtend<readonly string[]>();
  });
});
