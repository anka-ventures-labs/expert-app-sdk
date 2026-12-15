import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  AppConformanceReportSchema,
  lifecycleV2SigningInput,
} from "@atum-platform/app-protocol";
import { loadConfig } from "../src/atum/config.ts";
import { createAppStore } from "../src/atum/store.ts";
import { createWebhookRuntime, type WebhookDeps } from "../src/atum/webhook.ts";
import { createAppServer } from "../src/server.ts";

test("atum-app verify passes all L2 static and HTTP conformance checks", () => {
  const appDir = resolve(import.meta.dirname, "..");
  const cli = join(appDir, "node_modules", ".bin", "atum-app");
  execFileSync(cli, ["verify"], { cwd: appDir, stdio: "inherit" });

  const raw = JSON.parse(readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"));
  const report = AppConformanceReportSchema.parse(raw);
  assert.equal(report.profile, "atum.app-conformance-report/1");
  assert.equal(report.level, "L2");
  assert.equal(report.partial, false);
  assert.equal(report.checks.filter((c) => c.status === "fail").length, 0);
  assert.equal(report.checks.filter((c) => c.status === "unavailable").length, 0);
});

test("starter enforces lifecycle bearer, exact receipts, health declarations_sha256, and restart-safe store", async () => {
  const appDir = resolve(import.meta.dirname, "..");
  const baseEnv: NodeJS.ProcessEnv = {
    PORT: "0",
    ATUM_APP_ORIGIN: "{{APP_ORIGIN}}",
    ATUM_ISSUER: "https://platform.devkit.atum.test",
    ATUM_APP_ID: "00000000-0000-4000-8000-000000000001",
    ATUM_APP_VERSION_ID: "00000000-0000-4000-8000-000000000010",
    ATUM_BOT_ID: "00000000-0000-4000-8000-000000000002",
    ATUM_BOT_TOKEN: "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000",
    ATUM_WEBHOOK_SECRET: "whsec_synthetic_devkit_test_secret_0001",
    ATUM_APP_REVISION: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  };

  const probeCfg = loadConfig(
    { ...baseEnv, ATUM_LIFECYCLE_BEARER: "lc_probe_bearer_0001" },
    appDir,
  );

  if (probeCfg.endpointProfile === "chat_only") {
    // chat-only starts without ATUM_LIFECYCLE_BEARER and exposes no lifecycle/authorize routes.
    const chatCfg = loadConfig(baseEnv, appDir);
    const srv = createAppServer(chatCfg);
    await new Promise<void>((r) => srv.server.listen(0, "127.0.0.1", () => r()));
    try {
      const addr = srv.server.address();
      assert.ok(addr && typeof addr === "object");
      const base = `http://127.0.0.1:${addr.port}`;
      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { revision?: string; declarations_sha256?: string };
      assert.equal(health.revision, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      assert.match(health.declarations_sha256 ?? "", /^[0-9a-f]{64}$/u);
      assert.equal((await fetch(`${base}/atum/lifecycle`, { method: "POST" })).status, 404);
      assert.equal((await fetch(`${base}/atum/connect`)).status, 404);
    } finally {
      await srv.close();
    }
    return;
  }

  // Account-linking MUST refuse to start without ATUM_LIFECYCLE_BEARER.
  assert.throws(() => loadConfig(baseEnv, appDir), /ATUM_LIFECYCLE_BEARER/u);

  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const pubB64Url = der.subarray(der.length - 32).toString("base64url");
  const keyId = "test-lc-key-1";
  const rightBearer = "lc_test_right_bearer_0001";
  const tempDir = mkdtempSync(join(tmpdir(), "atum-starter-store-"));
  const storePath = join(tempDir, "store.json");

  const makeSignedUnlink = (eventId: string, linkEpoch: number) => {
    const now = new Date();
    const payload = {
      profile: "atum.app-lifecycle/2",
      issuer: "https://platform.devkit.atum.test",
      audience: "{{APP_ORIGIN}}",
      purpose: "app_lifecycle",
      operation: "link.unlinked",
      app_id: "00000000-0000-4000-8000-000000000001",
      app_version_id: "00000000-0000-4000-8000-000000000010",
      protocol_version: 0,
      key_id: keyId,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 60_000).toISOString(),
      event: {
        profile: "atum.link/1",
        event_id: eventId,
        type: "link.unlinked",
        occurred_at: now.toISOString(),
        app_id: "00000000-0000-4000-8000-000000000001",
        app_version_id: "00000000-0000-4000-8000-000000000010",
        data: {
          installation_id: randomUUID(),
          pairwise_subject: "ps_test_subject_000000000000000000000000000001",
          external_account_ref_hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          link_epoch: linkEpoch,
          reason: "member_disconnected",
          assertions_revoked_at: now.toISOString(),
          data_disposition: "app_retains",
        },
      },
    };
    const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const sig = sign(null, lifecycleV2SigningInput(payloadBytes), pair.privateKey).toString("base64url");
    return {
      profile: "atum.app-lifecycle/2",
      event_id: eventId,
      key_id: keyId,
      signature: sig,
      payload_base64url: payloadBytes.toString("base64url"),
    };
  };

  const fullEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ATUM_LIFECYCLE_BEARER: rightBearer,
    ATUM_LIFECYCLE_PUBLIC_KEYS_JSON: JSON.stringify({ [keyId]: pubB64Url }),
    ATUM_STORE_PATH: storePath,
    ATUM_SEED_BINDINGS_JSON: JSON.stringify([
      {
        pairwiseSubject: "ps_test_subject_000000000000000000000000000001",
        bindingRevision: 1,
        linkEpoch: 1,
        accountId: "acct_test",
        displayLabel: "Test User",
        protectedMarker: "secret_marker",
      },
    ]),
  };

  const eventId = randomUUID();
  const envelope = makeSignedUnlink(eventId, 2);

  try {
    // First server instance: 3-way bearer test + first delivery
    const srv1 = createAppServer(loadConfig(fullEnv, appDir));
    await new Promise<void>((r) => srv1.server.listen(0, "127.0.0.1", () => r()));
    try {
      const addr = srv1.server.address();
      assert.ok(addr && typeof addr === "object");
      const base = `http://127.0.0.1:${addr.port}`;

      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { revision?: string; declarations_sha256?: string };
      assert.equal(health.revision, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      assert.match(health.declarations_sha256 ?? "", /^[0-9a-f]{64}$/u);

      // 1. Valid signature, NO bearer -> 401 lifecycle_bearer_invalid
      const noBearerRes = await fetch(`${base}${srv1.config.lifecyclePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(envelope),
      });
      assert.equal(noBearerRes.status, 401);
      assert.deepEqual(await noBearerRes.json(), { error: "lifecycle_bearer_invalid" });

      // 2. Valid signature, WRONG bearer -> 401 lifecycle_bearer_invalid
      const wrongBearerRes = await fetch(`${base}${srv1.config.lifecyclePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong_bearer" },
        body: JSON.stringify(envelope),
      });
      assert.equal(wrongBearerRes.status, 401);
      assert.deepEqual(await wrongBearerRes.json(), { error: "lifecycle_bearer_invalid" });

      // 3. Valid signature, RIGHT bearer -> 200 exact receipt { event_id, outcome: "applied" }
      const rightRes = await fetch(`${base}${srv1.config.lifecyclePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rightBearer}` },
        body: JSON.stringify(envelope),
      });
      assert.equal(rightRes.status, 200);
      assert.deepEqual(await rightRes.json(), { event_id: eventId, outcome: "applied" });
    } finally {
      await srv1.close();
    }

    // Second server instance (restarted with same ATUM_STORE_PATH): duplicate -> exact { event_id, outcome: "replayed" }
    const srv2 = createAppServer(loadConfig(fullEnv, appDir));
    await new Promise<void>((r) => srv2.server.listen(0, "127.0.0.1", () => r()));
    try {
      const addr = srv2.server.address();
      assert.ok(addr && typeof addr === "object");
      const base = `http://127.0.0.1:${addr.port}`;
      const dupRes = await fetch(`${base}${srv2.config.lifecyclePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rightBearer}` },
        body: JSON.stringify(envelope),
      });
      assert.equal(dupRes.status, 200);
      assert.deepEqual(await dupRes.json(), { event_id: eventId, outcome: "replayed" });
      const binding = srv2.store.getPairwiseBinding(
        "https://platform.devkit.atum.test",
        "ps_test_subject_000000000000000000000000000001",
      );
      assert.equal(binding?.state, "disconnected");
      assert.equal(binding?.linkEpoch, 2);
    } finally {
      await srv2.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("chip_refresh answers the status that is true, publishes without messaging, and reports links in order", async () => {
  const appDir = resolve(import.meta.dirname, "..");
  const botId = "00000000-0000-4000-8000-000000000002";
  const webhookSecret = "whsec_synthetic_devkit_test_secret_0001";
  const linkedChatId = 1303270313484364;
  const pairwiseSubject = "ps_test_subject_000000000000000000000000000002";

  // A recording stand-in for the Bot API. `refuseChipRefresh` models a platform with the feature off.
  const apiCalls: { method: string; body: Record<string, unknown> }[] = [];
  let refuseChipRefresh = false;
  let reportAnswer: "applied" | "stale" = "applied";
  const api = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      apiCalls.push({ method, body });
      const allowed = (body.allowed_updates as string[] | undefined) ?? [];
      let status = 200;
      let answer: unknown = { ok: true, result: true };
      if (method === "setWebhook" && refuseChipRefresh && allowed.includes("chip_refresh")) {
        status = 400;
        answer = { ok: false, error_code: 400, description: "Bad Request: invalid parameters" };
      } else if (method === "setChatChips") {
        answer = { ok: true, result: { revision: Number(body.expected_revision) + 1, unchanged: false } };
      } else if (method === "reportBinding") {
        const linked = body.state === "linked";
        answer = {
          ok: true,
          result: {
            applied: reportAnswer === "applied",
            stale: reportAnswer === "stale",
            duplicate: false,
            binding_revision: 7,
            linked,
            link_confirmed: linked && reportAnswer === "applied",
          },
        };
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", () => r()));
  const apiAddress = api.address();
  assert.ok(apiAddress && typeof apiAddress === "object");

  const env = (enabled: boolean): NodeJS.ProcessEnv => ({
    PORT: "0",
    ATUM_APP_ORIGIN: "{{APP_ORIGIN}}",
    ATUM_ISSUER: "https://platform.devkit.atum.test",
    ATUM_APP_ID: "00000000-0000-4000-8000-000000000001",
    ATUM_APP_VERSION_ID: "00000000-0000-4000-8000-000000000010",
    ATUM_BOT_ID: botId,
    ATUM_BOT_TOKEN: "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000",
    ATUM_WEBHOOK_SECRET: webhookSecret,
    ATUM_LIFECYCLE_BEARER: "lc_chip_refresh_test_bearer_0001",
    ATUM_BOT_API_TRANSPORT_URL: `http://127.0.0.1:${apiAddress.port}`,
    ATUM_CHIP_REFRESH_ENABLED: enabled ? "1" : "",
    ATUM_SEED_BINDINGS_JSON: JSON.stringify([
      {
        botId,
        userId: linkedChatId,
        pairwiseSubject,
        bindingRevision: 4,
        linkEpoch: 1,
        accountId: "acct_chip",
        displayLabel: "Chip User",
        protectedMarker: "chip_marker",
      },
    ]),
  });

  const hint = (updateId: number, chatId: number, reason: "expired" | "empty" | "never_set", revision: number) => ({
    update_id: updateId,
    chip_refresh: {
      chat: { id: chatId, type: "private", first_name: "Ada" },
      from: { id: chatId, is_bot: false, first_name: "Ada" },
      date: 1_765_731_780,
      reason,
      revision,
    },
  });

  async function withRuntime(
    enabled: boolean,
    deps: WebhookDeps,
    run: (ctx: {
      post(update: unknown): Promise<number>;
      store: ReturnType<typeof createAppStore>;
      runtime: ReturnType<typeof createWebhookRuntime>;
    }) => Promise<void>,
  ): Promise<void> {
    const config = loadConfig(env(enabled), appDir);
    const store = createAppStore(config);
    const runtime = createWebhookRuntime(config, store, deps);
    const app = createServer((req, res) => void runtime.handle(req, res));
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
    const address = app.address();
    assert.ok(address && typeof address === "object");
    const post = async (update: unknown): Promise<number> => {
      const res = await fetch(`http://127.0.0.1:${address.port}/atum/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
        body: JSON.stringify(update),
      });
      await res.text();
      // Let the work that starts after the acknowledgement finish.
      await new Promise((r) => setTimeout(r, 20));
      await Promise.allSettled([...runtime.pendingDeliveries]);
      return res.status;
    };
    try {
      apiCalls.length = 0;
      await run({ post, store, runtime });
    } finally {
      await Promise.allSettled([...runtime.pendingDeliveries]);
      app.closeAllConnections?.();
      await new Promise<void>((r) => app.close(() => r()));
    }
  }
  const sent = (method: string) => apiCalls.filter((call) => call.method === method);

  try {
    // Feature off in the app: uncertain, so 503. Never 200 and never 410, even for a linked chat.
    await withRuntime(false, {}, async ({ post }) => {
      assert.equal(await post(hint(1, linkedChatId, "never_set", 0)), 503);
      assert.equal(apiCalls.length, 0);
    });

    // The lookup itself fails: 503, and nothing is published.
    await withRuntime(true, { findLink: () => { throw new Error("link store is down"); } }, async ({ post }) => {
      assert.equal(await post(hint(2, linkedChatId, "expired", 3)), 503);
      assert.equal(apiCalls.length, 0);
    });

    await withRuntime(true, {}, async ({ post }) => {
      // The lookup worked and found no link: 410, and nothing is published.
      assert.equal(await post(hint(3, 801_009, "never_set", 0)), 410);
      assert.equal(apiCalls.length, 0);

      // A verified link: 200, one chip publish against the hinted revision, and never a message.
      assert.equal(await post(hint(4, linkedChatId, "never_set", 0)), 200);
      assert.equal(sent("setChatChips").length, 1);
      const published = sent("setChatChips")[0]!.body;
      assert.equal(published.chat_id, linkedChatId);
      assert.equal(published.expected_revision, 0);
      assert.equal(published.expected_binding_revision, 4);
      assert.ok(Array.isArray(published.chips) && published.chips.length > 0);
      assert.equal(sent("sendMessage").length, 0);

      // The same update again is acknowledged and publishes nothing more.
      assert.equal(await post(hint(4, linkedChatId, "never_set", 0)), 200);
      assert.equal(sent("setChatChips").length, 1);
      assert.equal(sent("sendMessage").length, 0);
    });

    // Nothing to show: never_set publishes nothing (an empty list would clear the starter chips);
    // an expired row may be cleared.
    await withRuntime(true, { buildChips: () => [] }, async ({ post }) => {
      assert.equal(await post(hint(5, linkedChatId, "never_set", 0)), 200);
      assert.equal(sent("setChatChips").length, 0);
      assert.equal(await post(hint(6, linkedChatId, "expired", 3)), 200);
      assert.deepEqual(sent("setChatChips").map((call) => call.body.chips), [[]]);
    });

    // Registration asks for chip_refresh and settles for messages when the platform refuses it.
    await withRuntime(true, {}, async ({ runtime }) => {
      await runtime.registerWebhook();
      assert.deepEqual(sent("setWebhook").map((call) => call.body.allowed_updates), [["message", "chip_refresh"]]);
      assert.equal(sent("setWebhook")[0]!.body.secret_token, webhookSecret);
      refuseChipRefresh = true;
      apiCalls.length = 0;
      await runtime.registerWebhook();
      assert.deepEqual(sent("setWebhook").map((call) => call.body.allowed_updates), [["message", "chip_refresh"], ["message"]]);
      refuseChipRefresh = false;
    });
    await withRuntime(false, {}, async ({ runtime, store }) => {
      await runtime.registerWebhook();
      await runtime.flushBindingReports();
      assert.equal(apiCalls.length, 0);
      assert.equal(store.pendingBindingReports().length, 0);
    });

    // A relink before the queue drains must never erase the intervening unlink.
    await withRuntime(true, {}, async ({ runtime, store }) => {
      await runtime.flushBindingReports();
      const occurredAt = new Date().toISOString();
      store.disconnectByPairwiseSubject(pairwiseSubject, 2, occurredAt);
      store.applyClaimRedeemed({
        pairwiseSubject, linkEpoch: 3, occurredAt, claimId: randomUUID(),
        installationId: randomUUID(), externalAccountRefHash: "fixture",
      });
      await runtime.flushBindingReports();
      assert.deepEqual(sent("reportBinding").map((call) => call.body.state), ["linked", "unlinked", "linked"]);
    });

    // Every link change is reported once, with a sequence that only increases; stale is final.
    await withRuntime(true, {}, async ({ runtime, store }) => {
      const first = store.pendingBindingReports();
      assert.deepEqual(first.map((r) => [r.userId, r.state]), [[linkedChatId, "linked"]]);
      await runtime.flushBindingReports();
      assert.equal(store.pendingBindingReports().length, 0);
      assert.equal(store.bindingReports.get(linkedChatId)?.platformBindingRevision, 7);

      assert.equal(store.disconnectByPairwiseSubject(pairwiseSubject, 2, new Date().toISOString()).applied, true);
      const unlink = store.pendingBindingReports();
      assert.deepEqual(unlink.map((r) => r.state), ["unlinked"]);
      assert.ok(unlink[0]!.reportSeq > first[0]!.reportSeq);
      assert.notEqual(unlink[0]!.reportId, first[0]!.reportId);
      reportAnswer = "stale";
      await runtime.flushBindingReports();
      await runtime.flushBindingReports();
      assert.equal(store.pendingBindingReports().length, 0);
      reportAnswer = "applied";

      const reports = sent("reportBinding").map((call) => call.body);
      assert.deepEqual(reports.map((r) => r.state), ["linked", "unlinked"]);
      assert.ok(Number(reports[1]!.report_seq) > Number(reports[0]!.report_seq));
      assert.match(String(reports[0]!.report_id), /^[A-Za-z0-9_-]{16,64}$/u);

      // A stale-epoch event changes nothing and reports nothing.
      assert.equal(store.disconnectByPairwiseSubject(pairwiseSubject, 2, new Date().toISOString()).applied, false);
      assert.equal(store.pendingBindingReports().length, 0);
    });
  } finally {
    api.closeAllConnections?.();
    await new Promise<void>((r) => api.close(() => r()));
  }
});
