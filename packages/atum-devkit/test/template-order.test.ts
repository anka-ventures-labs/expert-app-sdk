import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockAtumPlatform } from "../src/mock-atum.js";
import { resolveAppProtocol } from "../src/protocol.js";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const buildBootstrapScript = join(repoRoot, "scripts", "build-devkit-bootstrap.mjs");

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("instrumented template launch order (verify-before-parse & reserve-before-authorize)", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-order-"));
  const bootstrapDir = join(workRoot, "bootstrap");
  const appDir = join(workRoot, "order-app");

  beforeAll(() => {
    run(
      process.execPath,
      [buildBootstrapScript, "--out", bootstrapDir, "--skip-build", "--skip-protocol-tests", "--local-pack"],
      repoRoot,
    );
    const cli = join(repoRoot, "packages", "atum-devkit", "dist", "cli.js");
    run(
      process.execPath,
      [cli, "init", appDir, "--bootstrap-dir", bootstrapDir, "--slug", "order-app", "--origin", "https://order.example.test"],
      repoRoot,
    );
    run("npm", ["ci", "--ignore-scripts"], appDir);
  }, 120_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 30_000);

  it("enforces exact 6-step internal order on v2 launch, verify-before-parse, reserve-before-authorize, absent-binding refusal, 503 retry, and v1 launch", async () => {
    const protocol = resolveAppProtocol(appDir);
    const botToken = "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000";
    const mock = await startMockAtumPlatform({ protocol, botToken });

    try {
      const configMod = (await import(pathToFileURL(join(appDir, "src", "atum", "config.ts")).href)) as {
        loadConfig(env: NodeJS.ProcessEnv, dir: string): unknown;
      };
      const storeMod = (await import(pathToFileURL(join(appDir, "src", "atum", "store.ts")).href)) as {
        createAppStore(cfg: unknown): {
          bindings: Map<string, unknown>;
          provisionalSessions: Map<string, unknown>;
          activeSessions: Map<string, unknown>;
        };
      };
      const launchMod = (await import(pathToFileURL(join(appDir, "src", "atum", "launch.ts")).href)) as {
        createLaunchRuntime(
          cfg: unknown,
          store: unknown,
          opts: { observer: { onStep(step: string): void }; retryDelayMs?: () => number },
        ): {
          executeLaunch(params: { code: string; routeId?: string }): Promise<{ ok: boolean; status: number; error?: string }>;
        };
      };

      const appId = "00000000-0000-4000-8000-000000000001";
      const appVersionId = "00000000-0000-4000-8000-000000000010";
      const botId = "00000000-0000-4000-8000-000000000002";
      const userId = 1303270313484364;
      const pairwiseSubject = "ps_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

      const baseEnv: NodeJS.ProcessEnv = {
        PORT: "3000",
        ATUM_APP_ORIGIN: "https://order.example.test",
        ATUM_ISSUER: mock.issuer,
        ATUM_APP_ID: appId,
        ATUM_APP_VERSION_ID: appVersionId,
        ATUM_BOT_ID: botId,
        ATUM_BOT_TOKEN: botToken,
        ATUM_WEBHOOK_SECRET: "whsec_order_test_0001",
        ATUM_BOT_API_TRANSPORT_URL: mock.origin,
        ATUM_LAUNCH_V1_TRANSPORT_URL: mock.origin,
        ATUM_LAUNCH_V1_BEARER_TOKEN: mock.launchV1BearerToken,
        ATUM_LAUNCH_PUBLIC_KEYS_JSON: JSON.stringify({ [mock.launchKeyId]: mock.launchPublicKeyBase64Url }),
        ATUM_LIFECYCLE_PUBLIC_KEYS_JSON: JSON.stringify({ [mock.lifecycleKeyId]: mock.lifecyclePublicKeyBase64Url }),
        ATUM_SEED_BINDINGS_JSON: JSON.stringify([
          {
            botId,
            userId,
            pairwiseSubject,
            bindingRevision: 2,
            linkEpoch: 1,
            accountId: "acct_order_1",
            displayLabel: "Order User",
            protectedMarker: "marker-order",
          },
        ]),
      };

      const cfgV2 = configMod.loadConfig(baseEnv, appDir);
      const storeV2 = storeMod.createAppStore(cfgV2);
      const steps: string[] = [];
      const runtimeV2 = launchMod.createLaunchRuntime(cfgV2, storeV2, {
        observer: { onStep: (s) => steps.push(s) },
        retryDelayMs: () => 5,
      });

      // 1. Valid v2 launch: exact 6-step sequence
      steps.length = 0;
      const valid = mock.issueV2Launch({
        appId,
        appVersionId,
        botId,
        userId,
        bindingRevision: 2,
        routeId: "library",
        audience: "https://order.example.test",
      });
      const validRes = await runtimeV2.executeLaunch({ code: valid.code });
      expect(validRes.ok).toBe(true);
      expect(steps).toEqual([
        "redeem",
        "verify_bytes",
        "parse_payload",
        "check_binding",
        "reserve_provisional",
        "authorize",
        "activate_cookie",
      ]);
      expect(storeV2.provisionalSessions.size).toBe(0);
      expect(storeV2.activeSessions.size).toBe(1);

      // 2. Verify-before-parse: invalid signature MUST stop at verify_bytes and NEVER call parse_payload
      steps.length = 0;
      const badSigChar = String(valid.wire.signature)[0] === "A" ? "B" : "A";
      const badSig = mock.issueV2Launch({
        appId,
        appVersionId,
        botId,
        userId,
        bindingRevision: 2,
        routeId: "library",
        audience: "https://order.example.test",
        skipPlatformChecks: true,
        customWire: {
          ...valid.wire,
          signature: `${badSigChar}${String(valid.wire.signature).slice(1)}`,
          payload_base64url: Buffer.from("{not-valid-json", "utf8").toString("base64url"),
        },
      });
      const badSigRes = await runtimeV2.executeLaunch({ code: badSig.code });
      expect(badSigRes.ok).toBe(false);
      expect(badSigRes.error).toBe("launch_signature_invalid");
      expect(steps).toEqual(["redeem", "verify_bytes"]);

      // 3. Absent local binding: stops at check_binding before reserve_provisional & authorize; creates NO shadow account
      steps.length = 0;
      const bindingCountBefore = storeV2.bindings.size;
      const absent = mock.issueV2Launch({
        appId,
        appVersionId,
        botId,
        userId: 888_888_000_001,
        bindingRevision: 0,
        routeId: "library",
        audience: "https://order.example.test",
        skipPlatformChecks: true,
      });
      const absentRes = await runtimeV2.executeLaunch({ code: absent.code });
      expect(absentRes.ok).toBe(false);
      expect(absentRes.error).toBe("local_binding_absent");
      expect(steps).toEqual(["redeem", "verify_bytes", "parse_payload", "check_binding"]);
      expect(storeV2.bindings.size).toBe(bindingCountBefore);

      // 4. Reserve-before-authorize + revoke on authorizeLaunch=false
      steps.length = 0;
      const activeBefore = storeV2.activeSessions.size;
      const denied = mock.issueV2Launch({
        appId,
        appVersionId,
        botId,
        userId,
        bindingRevision: 2,
        routeId: "library",
        audience: "https://order.example.test",
        authorizeBehavior: "false",
      });
      const deniedRes = await runtimeV2.executeLaunch({ code: denied.code });
      expect(deniedRes.ok).toBe(false);
      expect(deniedRes.error).toBe("launch_not_authorized");
      expect(steps).toEqual([
        "redeem",
        "verify_bytes",
        "parse_payload",
        "check_binding",
        "reserve_provisional",
        "authorize",
        "revoke_provisional",
      ]);
      expect(storeV2.provisionalSessions.size).toBe(0);
      expect(storeV2.activeSessions.size).toBe(activeBefore);

      // 5. 503 pending signature retries redeem before verifying
      steps.length = 0;
      const pending = mock.issueV2Launch({
        appId,
        appVersionId,
        botId,
        userId,
        bindingRevision: 2,
        routeId: "account",
        audience: "https://order.example.test",
        pendingSignatureCount: 1,
      });
      const pendingRes = await runtimeV2.executeLaunch({ code: pending.code });
      expect(pendingRes.ok).toBe(true);
      expect(steps).toEqual([
        "redeem",
        "redeem",
        "verify_bytes",
        "parse_payload",
        "check_binding",
        "reserve_provisional",
        "authorize",
        "activate_cookie",
      ]);

      // 6. v1 launch transport follows exact same 6-step order
      const cfgV1 = configMod.loadConfig({ ...baseEnv, ATUM_LAUNCH_PROFILE: "atum.app-launch/1" }, appDir);
      const storeV1 = storeMod.createAppStore(cfgV1);
      const v1Steps: string[] = [];
      const runtimeV1 = launchMod.createLaunchRuntime(cfgV1, storeV1, {
        observer: { onStep: (s) => v1Steps.push(s) },
        retryDelayMs: () => 5,
      });
      const validV1 = mock.issueV1Launch({
        appId,
        appVersionId,
        pairwiseSubject,
        installationId: "11111111-1111-4111-8111-111111111111",
        linkEpoch: 1,
        routeId: "library",
        audience: "https://order.example.test",
      });
      const v1Res = await runtimeV1.executeLaunch({ code: validV1.code });
      expect(v1Res.ok).toBe(true);
      expect(v1Steps).toEqual([
        "redeem",
        "verify_bytes",
        "parse_payload",
        "check_binding",
        "reserve_provisional",
        "authorize",
        "activate_cookie",
      ]);
    } finally {
      await mock.close();
    }
  }, 45_000);
});
