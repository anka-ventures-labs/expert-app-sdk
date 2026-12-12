import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import {
  BOT_API_REJECTION_TABLE_VERSION,
  BotApiSupportedMethodSchema,
  classifyBotApiRejection,
} from "@atum-platform/app-protocol";
import { describe, expect, it } from "vitest";

import { botApiVectorCases } from "../../../scripts/bot-api-vectors.mjs";
import { createAtumBotClient, readAtumChipDismiss } from "../src/bot-api.js";

const require = createRequire(import.meta.url);
const document = JSON.parse(await readFile(
  require.resolve("@atum-platform/app-protocol/vectors/bot-api-wire-1.json"), "utf8",
)) as { profile: string; rejection_table: string; updates: Record<string, { update: unknown }> };
const cases = botApiVectorCases(document);
const dependencies = { createAtumBotClient, classifyBotApiRejection };

// Vectors the SDK refuses before sending, because they break a private-bot
// rule: a missing or invalid idempotency key, a non-numeric chat ID, or a chip
// publish without both revisions. Each is replayed again with the rule applied.
const locallyRefused = [
  "reject.chat-not-found",
  "reject.chips-disabled",
  "reject.chips-not-approved",
  "reject.chips-revision-mismatch",
  "reject.empty-parameter-name",
  "reject.invalid-idempotency-key",
  "reject.message-too-long",
  "reject.unsupported-parameter",
  "reject.unsupported-parse-mode",
  "setChatChips",
];

describe("Atum app-protocol behavioural vectors", () => {
  it("uses the contract revision this client was written for", () => {
    expect(document.rejection_table).toBe(BOT_API_REJECTION_TABLE_VERSION);
    expect(document.profile).toMatch(/^atum\.bot-api\/1\./u);
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases.map(vector => [vector.name, vector] as const))("replays %s", async (_name, vector) => {
    await vector.run(dependencies);
  });

  it("covers all 14 methods and sends only the expected vectors in a corrected form", async () => {
    const replays = await Promise.all(cases.map(vector => vector.run(dependencies)));
    const methods = new Set(replays.filter(replay => replay.status === "accepted" && replay.mode === "exact").map(replay => replay.method));
    expect([...methods].sort()).toEqual([...BotApiSupportedMethodSchema.options].sort());
    expect(replays.filter(replay => replay.mode === "conformed").map(replay => replay.name).sort())
      .toEqual(locallyRefused);
    expect(replays.filter(replay => replay.mode === "response" || replay.mode === "classification")
      .map(replay => replay.name).sort()).toEqual(["reject.file-other-app", "reject.method-not-allowed"]);
  });

  it("decodes the contract's chip dismissal update", () => {
    expect(readAtumChipDismiss(document.updates.chip_dismiss?.update)).toMatchObject({
      chipId: expect.any(String), instanceId: expect.stringMatching(/^chip_/u), revision: expect.any(Number),
    });
  });
});
