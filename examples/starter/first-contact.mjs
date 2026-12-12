// Offline consumer example: one registered bot, its own database and a synthetic app session.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createAtumBotClient } from "@anka-ventures/expert-atum/bot-api";
import { createAtumTextWebhook } from "@anka-ventures/expert-atum/bot-webhook";

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE seen (update_id INTEGER PRIMARY KEY);
  CREATE TABLE links (chat INTEGER PRIMARY KEY, token TEXT UNIQUE, expires INTEGER, account TEXT UNIQUE);
  CREATE TABLE replies (update_id INTEGER PRIMARY KEY, chat INTEGER, payload TEXT);
`);
const webhook = createAtumTextWebhook({
  secret: "fixture-only",
  async admit({ updateId, chatId }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("INSERT OR IGNORE INTO seen VALUES (?)").run(updateId).changes) {
        const link = db.prepare("SELECT account, expires FROM links WHERE chat = ?").get(chatId);
        let reply;
        if (link?.account) {
          reply = { text: "Your workspace is connected." };
        } else if (!link || link.expires <= Date.now()) {
          const token = randomBytes(32).toString("base64url");
          db.prepare("INSERT OR REPLACE INTO links VALUES (?, ?, ?, NULL)").run(chatId, token, Date.now() + 600_000);
          reply = { text: "Connect your workspace to continue.", reply_markup: {
            inline_keyboard: [[{ text: "Sign in", url: "https://app.example/link?token=" + token }]],
          } };
        }
        if (reply) db.prepare("INSERT INTO replies VALUES (?, ?, ?)").run(updateId, chatId, JSON.stringify(reply));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
});

// This host callback runs only after the app authenticates the browser and confirms the account.
function completeLink(token, authenticatedAccount) {
  return db.prepare("UPDATE links SET account = ?, token = NULL WHERE token = ? AND expires > ? AND account IS NULL")
    .run(authenticatedAccount, token, Date.now()).changes === 1;
}

const delivered = [];
const bot = createAtumBotClient({ token: "fixture", async fetch(_url, init) {
  const payload = JSON.parse(init.body);
  delivered.push(payload);
  return Response.json({ ok: true, result: { message_id: delivered.length,
    chat: { type: "private", id: payload.chat_id }, from: { is_bot: true } } });
} });
async function deliverQueued() {
  for (const row of db.prepare("SELECT * FROM replies ORDER BY update_id").all()) {
    const result = await bot.sendMessage(row.chat, JSON.parse(row.payload), row.update_id + ":0");
    assert.equal(result.status, "accepted");
    db.prepare("DELETE FROM replies WHERE update_id = ?").run(row.update_id);
  }
}

async function message(updateId, text) {
  const person = { id: 42, first_name: "Reader" };
  const result = await webhook(new Request("https://app.example/hooks/chat", { method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "fixture-only" },
    body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, date: 100,
      chat: { ...person, type: "private" }, from: { ...person, is_bot: false }, text } }),
  }));
  assert.equal(result.status, 204);
}

await message(1, "/start");
await message(2, "Hello");
await message(2, "Hello");
await deliverQueued();
assert.equal(delivered.length, 1);
const token = new URL(delivered[0].reply_markup.inline_keyboard[0][0].url).searchParams.get("token");
assert.equal(completeLink(token, "fixture-account"), true);
assert.equal(completeLink(token, "another-account"), false);
await message(3, "Continue");
await deliverQueued();
assert.equal(delivered[1].text, "Your workspace is connected.");
db.close();
console.log("One welcome, one app-owned account link, and a linked reply.");
