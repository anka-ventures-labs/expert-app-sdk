// Copied into the packed-consumer project by verify-release-artifacts.mjs and
// run there, so every import resolves from the installed archives.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { createAtumBotClient } from "@anka-ventures/expert-atum/bot-api";
import { BotApiSupportedMethodSchema, classifyBotApiRejection } from "@atum-platform/app-protocol";

import { botApiVectorCases } from "./bot-api-vectors.mjs";

const require = createRequire(import.meta.url);
const document = JSON.parse(await readFile(
  require.resolve("@atum-platform/app-protocol/vectors/bot-api-wire-1.json"), "utf8",
));
const replays = [];
for (const vector of botApiVectorCases(document)) {
  replays.push(await vector.run({ createAtumBotClient, classifyBotApiRejection }));
}
const accepted = new Set(replays.filter(({ status, mode }) => status === "accepted" && mode === "exact").map(({ method }) => method));
const methods = BotApiSupportedMethodSchema.options;
const missing = methods.filter((method) => !accepted.has(method));
if (methods.length !== 14 || missing.length > 0) {
  throw new Error(`Bot API vectors did not confirm: ${missing.join(", ") || `${methods.length} methods`}`);
}
process.stdout.write(`${JSON.stringify({ vectors: replays.length, methods: methods.length })}\n`);
