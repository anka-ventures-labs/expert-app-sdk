import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  AppConformanceReportSchema,
  lifecycleV2SigningInput,
} from "@atum-platform/app-protocol";
import { loadConfig } from "../src/atum/config.ts";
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
