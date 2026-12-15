import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHandoff } from "../src/handoff.js";
import { runInit } from "../src/init.js";
import { runStatus, runSubmit, runVerifyDomain } from "../src/intake.js";
import { startMockAtumPlatform } from "../src/mock-atum.js";
import { resolveAppProtocol } from "../src/protocol.js";
import {
  APP_ICON_SOURCE_LIMITS,
  parsePngInfo,
  validateSubmissionIconBytes,
} from "../src/submission.js";
import {
  runAttestLocalBundle,
  runLiveProbes,
  runVerify,
} from "../src/verify.js";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const buildBootstrapScript = join(repoRoot, "scripts", "build-devkit-bootstrap.mjs");

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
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

function initCleanGitRepo(dir: string): string {
  run("git", ["init", "-q"], dir);
  run("git", ["config", "user.name", "Devkit C3 Test"], dir);
  run("git", ["config", "user.email", "devkit-c3@example.test"], dir);
  run("git", ["add", "."], dir);
  run("git", ["commit", "-q", "-m", "initial"], dir);
  return run("git", ["rev-parse", "HEAD"], dir).trim();
}

describe("Wave C · C1b/C3 v2 pipeline, starter profiles, attestation phases (a)/(b), intake, and dark Look Pack", () => {
  let workRoot: string;
  let bootstrapDir: string;
  let trustedProtocolDir: string;

  beforeAll(() => {
    workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-c3-"));
    bootstrapDir = join(workRoot, "bootstrap");
    run(
      process.execPath,
      [buildBootstrapScript, "--out", bootstrapDir, "--skip-build", "--skip-protocol-tests", "--local-pack"],
      repoRoot,
    );
    // CI builds the protocol in an isolated temporary copy, never in the checkout.
    const { packages } = JSON.parse(readFileSync(join(bootstrapDir, "BOOTSTRAP-MANIFEST.json"), "utf8"));
    const operator = join(workRoot, "operator");
    run("npm", ["install", "--prefix", operator, "--ignore-scripts", join(bootstrapDir, packages.protocol.filename)], workRoot);
    trustedProtocolDir = join(operator, "node_modules", "@atum-platform", "app-protocol");
  }, 120_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 30_000);

  it("enforces /2 slug rule, validates starter light+dark Look Pack with 0 problems, and preserves /1 backwards compatibility", async () => {
    // /2 refuses hyphens and underscores
    expect(() =>
      runInit({
        targetDir: join(workRoot, "bad-slug-hyphen"),
        slug: "bad-slug",
        bootstrapDir,
        skipLock: true,
      }),
    ).toThrow(/lowercase alphanumeric/u);
    expect(() =>
      runInit({
        targetDir: join(workRoot, "bad-slug-under"),
        slug: "bad_slug",
        bootstrapDir,
        skipLock: true,
      }),
    ).toThrow(/lowercase alphanumeric/u);

    // /1 legacy project with hyphenated slug still works end-to-end (init -> verify -> handoff)
    const v1Dir = join(workRoot, "legacy-v1-app");
    runInit({
      targetDir: v1Dir,
      slug: "legacy-v1",
      origin: "https://legacyv1.example.test",
      submissionVersion: 1,
      bootstrapDir,
    });
    expect(existsSync(join(v1Dir, "atum", "app.json"))).toBe(false);
    run("npm", ["ci", "--ignore-scripts"], v1Dir);
    initCleanGitRepo(v1Dir);

    const v1Verify = await runVerify({ appDir: v1Dir });
    expect(v1Verify.exitCode).toBe(0);
    const v1Handoff = runHandoff({ appDir: v1Dir });
    expect(v1Handoff.ok).toBe(true);
    if (v1Handoff.ok) {
      expect(v1Handoff.submissionVersion).toBe(1);
      expect(existsSync(join(v1Handoff.bundleDir, ".atum-handoff-bundle"))).toBe(true);
      expect(existsSync(join(v1Handoff.bundleDir, "SUMMARY.md"))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(v1Handoff.bundleDir, "MANIFEST.json"), "utf8")) as {
        profile: string;
      };
      expect(manifest.profile).toBe("atum.app-submission-bundle/1");
    }

    // Validate starter paired light + dark Look Pack with 0 problems + Desktop Connect-button contrast
    const protocol = resolveAppProtocol(v1Dir);
    const lookRaw = JSON.parse(readFileSync(join(v1Dir, "atum", "look", "submission.json"), "utf8")) as {
      accent: { light: string; dark: string };
      chat: { tokens: unknown; tokens_dark: unknown };
    };
    expect(lookRaw.chat.tokens_dark).toBeTruthy();
    const groundSvg = readFileSync(join(v1Dir, "atum", "look", "ground.svg"));
    const lookRes = protocol.api.validateLookPackSubmission!(lookRaw, {
      assets: { "ground.svg": { bytes: groundSvg } },
      groundWorst: { light: "#dcdfe3", dark: "#0f172a" },
    });
    expect(lookRes.success).toBe(true);
    const protoEsm = (await import(
      pathToFileURL(join(trustedProtocolDir, "dist", "esm", "index.js")).href
    )) as { lookContrastRatio(a: string, b: string): number };
    expect(protoEsm.lookContrastRatio("#FFFFFF", lookRaw.accent.dark)).toBeGreaterThanOrEqual(4.5);
    expect(protoEsm.lookContrastRatio(lookRaw.accent.dark, "#172033")).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it("runs full /2 account-linking lifecycle: init, verify, handoff, --attest-local, --live-probe, submit/--resume/verify-domain/status, link claim auth, and restart-safe store", async () => {
    const appDir = join(workRoot, "harbor-linking");
    const initRes = runInit({
      targetDir: appDir,
      slug: "harborapp",
      name: "Harbor App",
      origin: "https://harbor.example.test",
      profile: "account-linking",
      bootstrapDir,
    });
    expect(initRes.submissionVersion).toBe(2);
    expect(initRes.profile).toBe("account-linking");
    expect(existsSync(join(appDir, "atum", "app.json"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "icon.png"))).toBe(true);
    const scaffoldIconBytes = readFileSync(join(appDir, "atum", "icon.png"));
    expect(scaffoldIconBytes.byteLength).toBeLessThanOrEqual(131_072);
    expect(parsePngInfo(scaffoldIconBytes)).toEqual({ ok: true, width: 512, height: 512 });

    run("npm", ["ci", "--ignore-scripts"], appDir);
    const commitSha = initCleanGitRepo(appDir);

    // 1. Verify + Handoff (/2 bundle with source.tar, icon, look asset, bundle_id)
    const verifyRes = await runVerify({ appDir });
    expect(verifyRes.exitCode).toBe(0);
    expect(verifyRes.report.checks.filter((c) => c.status === "fail")).toEqual([]);

    const handoffRes = runHandoff({ appDir });
    expect(handoffRes.ok).toBe(true);
    if (!handoffRes.ok) throw new Error(handoffRes.message);
    expect(handoffRes.submissionVersion).toBe(2);
    expect(handoffRes.bundleId).toMatch(/^[0-9a-f]{64}$/u);
    expect(handoffRes.sourceSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(existsSync(join(handoffRes.bundleDir, "source.tar"))).toBe(true);
    expect(existsSync(join(handoffRes.bundleDir, "assets", "icon.png"))).toBe(true);
    expect(parsePngInfo(readFileSync(join(handoffRes.bundleDir, "assets", "icon.png")))).toEqual({
      ok: true,
      width: 512,
      height: 512,
    });

    // 2. Phase (a) --attest-local --bundle (no git checkout needed!)
    const attestLocal = await runAttestLocalBundle({
      bundleDir: handoffRes.bundleDir,
      expectedBundleId: handoffRes.bundleId,
      expectedSubmissionDigest: handoffRes.submissionDigest,
      expectedOrigin: "https://harbor.example.test",
      trustedProtocolPath: trustedProtocolDir,
      nodeModulesDir: join(appDir, "node_modules"),
    });
    expect(attestLocal.ok).toBe(true);
    expect(attestLocal.evidence.bundle_id).toBe(handoffRes.bundleId);
    expect(attestLocal.evidence.app_revision).toBe(commitSha);

    // Tampered source.tar MUST fail --attest-local
    const tamperedBundleDir = join(workRoot, "harbor-tampered-bundle");
    run("cp", ["-R", handoffRes.bundleDir, tamperedBundleDir], workRoot);
    writeFileSync(join(tamperedBundleDir, "source.tar"), "tampered tar bytes\n");
    await expect(
      runAttestLocalBundle({
        bundleDir: tamperedBundleDir,
        trustedProtocolPath: trustedProtocolDir,
        nodeModulesDir: join(appDir, "node_modules"),
      }),
    ).rejects.toThrow(/digest\/size mismatch/u);

    // 3. Phase (b) --live-probe + starter link capability + restart-safe ATUM_STORE_PATH
    const protocol = resolveAppProtocol(appDir);
    const mock = await startMockAtumPlatform({
      protocol,
      botToken: "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000",
      claimBearer: "claim_live_test_bearer_0001",
      developerToken: "dev_intake_test_token_0001",
    });

    const configMod = (await import(pathToFileURL(join(appDir, "src", "atum", "config.ts")).href)) as {
      loadConfig(env: NodeJS.ProcessEnv, dir: string): {
        declarationsSha256: string;
        lifecyclePath: string;
        authorizePath: string;
        returnPaths: string[];
      };
    };
    const serverMod = (await import(pathToFileURL(join(appDir, "src", "server.ts")).href)) as {
      createAppServer(cfg: unknown, launchOptions?: object, resolveAccount?: () => string | null): {
        server: import("node:http").Server;
        store: { getPairwiseBinding(issuer: string, ps: string): { state: string; linkEpoch: number } | undefined };
        close(): Promise<void>;
      };
    };

    const lcPair = generateKeyPairSync("ed25519");
    const lcPubB64 = (lcPair.publicKey.export({ format: "der", type: "spki" }) as Buffer)
      .subarray(-32)
      .toString("base64url");
    const storePath = join(workRoot, "harbor-store.json");
    const pairwiseSubject = "ps_restart_test_subject_0000000000000000000001";

    const liveEnv: NodeJS.ProcessEnv = {
      PORT: "0",
      ATUM_APP_ORIGIN: "https://harbor.example.test",
      ATUM_APP_REVISION: commitSha,
      ATUM_ISSUER: mock.issuer,
      ATUM_APP_ID: "00000000-0000-4000-8000-000000000001",
      ATUM_APP_VERSION_ID: "00000000-0000-4000-8000-000000000010",
      ATUM_BOT_ID: "00000000-0000-4000-8000-000000000002",
      ATUM_BOT_TOKEN: mock.botToken,
      ATUM_WEBHOOK_SECRET: "whsec_live_probe_0001",
      ATUM_LIFECYCLE_BEARER: "lc_live_right_bearer_0001",
      ATUM_LIFECYCLE_PRIOR_BEARERS: "lc_live_prior_bearer_0000",
      ATUM_CLAIM_BEARER: mock.claimBearer,
      ATUM_CLAIM_TRANSPORT_URL: mock.origin,
      ATUM_BOT_API_TRANSPORT_URL: mock.origin,
      ATUM_LIFECYCLE_PUBLIC_KEYS_JSON: JSON.stringify({ "lc-1": lcPubB64 }),
      ATUM_STORE_PATH: storePath,
      ATUM_SEED_BINDINGS_JSON: JSON.stringify([
        {
          pairwiseSubject,
          bindingRevision: 1,
          linkEpoch: 1,
          accountId: "acct_harbor_1",
          displayLabel: "Harbor User",
          protectedMarker: "harbor-secret",
        },
      ]),
    };

    try {
      // Linking starter MUST refuse to start without ATUM_LIFECYCLE_BEARER
      const envNoBearer = { ...liveEnv };
      delete envNoBearer.ATUM_LIFECYCLE_BEARER;
      expect(() => configMod.loadConfig(envNoBearer, appDir)).toThrow(/ATUM_LIFECYCLE_BEARER/u);

      let signedInAccount: string | null = null;
      const srv1 = serverMod.createAppServer(configMod.loadConfig(liveEnv, appDir), {}, () => signedInAccount);
      await new Promise<void>((r) => srv1.server.listen(0, "127.0.0.1", () => r()));
      let srv1Origin = "";
      try {
        const addr = srv1.server.address();
        if (!addr || typeof addr === "string") throw new Error("bind failed");
        srv1Origin = `http://127.0.0.1:${addr.port}`;

        // Phase (b) live probes pass with matching revision + declarations_sha256
        const liveProbeRes = await runLiveProbes({
          bundleDir: handoffRes.bundleDir,
          url: srv1Origin,
          trustedProtocolPath: trustedProtocolDir,
          allowLoopbackProbe: true,
        });
        expect(liveProbeRes.evidence.checks.filter((check) => !check.passed)).toEqual([]);
        expect(liveProbeRes.ok).toBe(true);
        expect(liveProbeRes.evidence.checks).toContainEqual(expect.objectContaining({
          name: "route_library-reader", passed: true,
        }));
        expect(liveProbeRes.evidence.observed_revision).toBe(commitSha);
        expect(liveProbeRes.evidence.observed_declarations_sha256).toBe(
          liveProbeRes.evidence.expected_declarations_sha256,
        );

        const guest = await fetch(`${srv1Origin}/atum/connect?account_id=acct_harbor_1`, {
          headers: { Accept: "application/json" },
        });
        expect(guest.status).toBe(401);
        signedInAccount = "acct_first_link";
        const bound = `${srv1Origin}/atum/connect?claim_profile=atum.claims%2F2`;
        expect((await fetch(bound)).status).toBe(400);
        const connectRes = await fetch(`${bound}&attempt=${"L".repeat(43)}`, {
          headers: { Accept: "application/json" },
          redirect: "manual",
        });
        expect(connectRes.status).toBe(201);
        const connectBody = (await connectRes.json()) as { claim_id: string; redemption_url: string };
        expect(connectBody.claim_id).toMatch(/^[0-9a-f-]{36}$/u);
        expect(connectBody.redemption_url).toMatch(/\/link\/claim#[A-Za-z0-9_-]{43}$/u);
        signedInAccount = null;

        // Return handler renders 200 status page
        const returnRes = await fetch(`${srv1Origin}/atum/callback?claim_id=${connectBody.claim_id}`, {
          headers: { Accept: "application/json" },
        });
        expect(returnRes.status).toBe(200);
        expect((await returnRes.json()) as { known_claim: boolean }).toMatchObject({ known_claim: true });

        // Wrong credentials (lifecycle bearer, bot token) are refused by /api/platform/identity/claims
        for (const wrongCred of ["lc_live_right_bearer_0001", mock.botToken]) {
          const badClaimRes = await fetch(`${mock.origin}/api/platform/identity/claims`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${wrongCred}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              profile: "atum.claims/1",
              external_account_ref_hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              idempotency_key: `bad_${randomUUID()}`,
              ttl_seconds: 300,
              return_uri: "https://harbor.example.test/atum/callback",
            }),
          });
          expect(badClaimRes.status).toBe(401);
        }

        // Restart-safe store test: deliver unlink to srv1 (using prior bearer during rotation!)
        const eventId = randomUUID();
        const now = new Date();
        const lcPayload = {
          profile: "atum.app-lifecycle/2",
          issuer: mock.issuer,
          audience: "https://harbor.example.test",
          purpose: "app_lifecycle",
          operation: "link.unlinked",
          app_id: "00000000-0000-4000-8000-000000000001",
          app_version_id: "00000000-0000-4000-8000-000000000010",
          protocol_version: 0,
          key_id: "lc-1",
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
              pairwise_subject: pairwiseSubject,
              external_account_ref_hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              link_epoch: 2,
              reason: "member_disconnected",
              assertions_revoked_at: now.toISOString(),
              data_disposition: "app_retains",
            },
          },
        };
        const lcBytes = Buffer.from(JSON.stringify(lcPayload), "utf8");
        const lcSig = sign(null, protocol.api.lifecycleV2SigningInput!(lcBytes), lcPair.privateKey).toString("base64url");
        const envelope = {
          profile: "atum.app-lifecycle/2",
          event_id: eventId,
          key_id: "lc-1",
          signature: lcSig,
          payload_base64url: lcBytes.toString("base64url"),
        };

        // The browser return grants nothing. Only the signed event matching
        // the pending claim may establish the first pairwise binding.
        const firstSubject = `ps_${"B".repeat(43)}`;
        expect(srv1.store.getPairwiseBinding(mock.issuer, firstSubject)).toBeUndefined();
        const firstEventId = randomUUID();
        const firstPayload = Buffer.from(JSON.stringify({
          ...lcPayload, operation: "claim.redeemed",
          event: {
            ...lcPayload.event, event_id: firstEventId, profile: "atum.claims/1", type: "claim.redeemed",
            data: {
              claim_id: connectBody.claim_id, installation_id: randomUUID(),
              pairwise_subject: firstSubject, link_epoch: 1,
              external_account_ref_hash: createHash("sha256")
                .update(`${liveEnv.ATUM_APP_ID}:acct_first_link`).digest("base64url"),
            },
          },
        }));
        const firstLink = await fetch(`${srv1Origin}/atum/lifecycle`, {
          method: "POST",
          headers: { Authorization: `Bearer ${liveEnv.ATUM_LIFECYCLE_BEARER}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            ...envelope, event_id: firstEventId, payload_base64url: firstPayload.toString("base64url"),
            signature: sign(null, protocol.api.lifecycleV2SigningInput!(firstPayload), lcPair.privateKey).toString("base64url"),
          }),
        });
        expect(await firstLink.json()).toEqual({ event_id: firstEventId, outcome: "applied" });
        expect(srv1.store.getPairwiseBinding(mock.issuer, firstSubject)).toMatchObject({
          accountId: "acct_first_link", state: "linked", linkEpoch: 1,
        });

        const d1 = await fetch(`${srv1Origin}/atum/lifecycle`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer lc_live_prior_bearer_0000",
          },
          body: JSON.stringify(envelope),
        });
        expect(d1.status).toBe(200);
        expect(await d1.json()).toEqual({ event_id: eventId, outcome: "applied" });
        await srv1.close();

        // Start srv2 from same ATUM_STORE_PATH -> duplicate MUST return exact "replayed"
        const srv2 = serverMod.createAppServer(configMod.loadConfig(liveEnv, appDir));
        await new Promise<void>((r) => srv2.server.listen(0, "127.0.0.1", () => r()));
        try {
          const addr2 = srv2.server.address();
          if (!addr2 || typeof addr2 === "string") throw new Error("bind2 failed");
          const d2 = await fetch(`http://127.0.0.1:${addr2.port}/atum/lifecycle`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer lc_live_right_bearer_0001",
            },
            body: JSON.stringify(envelope),
          });
          expect(d2.status).toBe(200);
          expect(await d2.json()).toEqual({ event_id: eventId, outcome: "replayed" });
          expect(srv2.store.getPairwiseBinding(mock.issuer, pairwiseSubject)).toMatchObject({
            state: "disconnected",
            linkEpoch: 2,
          });
        } finally {
          await srv2.close();
        }

        // Live-probe MUST fail when deployed server reports a different revision or declarations_sha256
        const wrongRevSrv = serverMod.createAppServer(
          configMod.loadConfig({ ...liveEnv, ATUM_APP_REVISION: "1".repeat(40) }, appDir),
        );
        await new Promise<void>((r) => wrongRevSrv.server.listen(0, "127.0.0.1", () => r()));
        try {
          const wAddr = wrongRevSrv.server.address();
          if (!wAddr || typeof wAddr === "string") throw new Error("bind wrongRev failed");
          const badProbe = await runLiveProbes({
            bundleDir: handoffRes.bundleDir,
            url: `http://127.0.0.1:${wAddr.port}`,
            trustedProtocolPath: trustedProtocolDir,
            allowLoopbackProbe: true,
          });
          expect(badProbe.ok).toBe(false);
        } finally {
          await wrongRevSrv.close();
        }
      } finally {
        await srv1.close().catch(() => {});
      }

      // 4. Intake CLI: submit, --resume (missing file repair), verify-domain, and status
      const submitRes = await runSubmit({
        appDir,
        bundleDir: handoffRes.bundleDir,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      const subId = String(submitRes.submission.id);
      expect(submitRes.submission.state).toBe("received");
      expect(submitRes.uploadedHashes.length).toBeGreaterThanOrEqual(5);

      const statusSingle = await runStatus({
        appDir,
        submissionId: subId,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(statusSingle.submission?.id).toBe(subId);
      expect(statusSingle.submission?.state).toBe("received");

      const statusList = await runStatus({
        appDir,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(statusList.submissions?.length).toBe(1);

      // verify-domain: first call issues challenge, second verifies -> pending_review
      const vd1 = await runVerifyDomain({
        appDir,
        submissionId: subId,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(vd1.submission.state).toBe("awaiting_domain_proof");
      expect(vd1.challenge?.path).toBe(`/.well-known/atum-app-verification/${subId}`);
      expect(vd1.challenge?.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);

      const vd2 = await runVerifyDomain({
        appDir,
        submissionId: subId,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(vd2.submission.state).toBe("pending_review");
      expect(vd2.challenge).toBeNull();

      // Test submit --resume with an incomplete uploading submission (one file marked missing)
      // Open a second submission after withdrawing the first so idempotency creates a fresh uploading row
      const withdrawRes = await fetch(`${mock.origin}/api/apps/v1/submissions/${subId}/withdraw`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mock.developerToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(withdrawRes.status).toBe(200);
      await expect(runSubmit({
        appDir, resume: true, endpoint: mock.origin, token: mock.developerToken,
      })).rejects.toThrow(/No open submission/u);

      // Begin directly, upload all except source.tar, then run submit --resume -> uploads ONLY source.tar!
      const beginDirect = await fetch(`${mock.origin}/api/apps/v1/submissions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mock.developerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          submission: JSON.parse(readFileSync(join(handoffRes.bundleDir, "submission.json"), "utf8")),
          manifest: JSON.parse(readFileSync(join(handoffRes.bundleDir, "MANIFEST.json"), "utf8")),
          predecessor_version_id: "00000000-0000-4000-8000-000000000010",
          supersedes_submission_id: subId,
        }),
      });
      expect(beginDirect.status).toBe(201);
      const began = (await beginDirect.json()) as {
        submission: { id: string; files: { path: string; sha256: string }[] };
      };
      const seenHashes = new Set<string>();
      for (const f of began.submission.files) {
        if (seenHashes.has(f.sha256)) continue;
        seenHashes.add(f.sha256);
        const put = await fetch(`${mock.origin}/api/apps/v1/submissions/${began.submission.id}/files/${f.sha256}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${mock.developerToken}` },
          body: readFileSync(join(handoffRes.bundleDir, f.path)),
        });
        expect(put.status).toBe(200);
      }
      mock.markIntakeFileMissing(began.submission.id, "source.tar");
      await expect(runSubmit({
        appDir, resume: true, predecessorVersionId: randomUUID(), endpoint: mock.origin, token: mock.developerToken,
      })).rejects.toThrow(/frozen update identifiers/u);

      const resumed = await runSubmit({
        appDir,
        bundleDir: handoffRes.bundleDir,
        resume: true,
        predecessorVersionId: "00000000-0000-4000-8000-000000000010",
        supersedesSubmissionId: subId,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(resumed.resumed).toBe(true);
      expect(resumed.submission.state).toBe("received");
      expect(resumed.uploadedHashes).toEqual([handoffRes.sourceSha256]);
      expect(resumed.skippedHashes.length).toBeGreaterThanOrEqual(4);
    } finally {
      await mock.close();
    }
  }, 180_000);

  it("runs full /2 chat-only profile: init, verify, handoff, --attest-local, and submit with zero linking/lifecycle handlers or credentials", async () => {
    const appDir = join(workRoot, "lotus-chat-only");
    const initRes = runInit({
      targetDir: appDir,
      slug: "lotuschat",
      name: "Lotus Chat",
      origin: "https://lotus.example.test",
      profile: "chat-only",
      bootstrapDir,
    });
    expect(initRes.profile).toBe("chat-only");
    expect(initRes.submissionVersion).toBe(2);
    expect(existsSync(join(appDir, "src", "atum", "lifecycle.ts"))).toBe(false);
    expect(existsSync(join(appDir, "src", "atum", "link.ts"))).toBe(false);
    expect(existsSync(join(appDir, "atum", "surface.json"))).toBe(false);
    expect(readFileSync(join(appDir, ".env.example"), "utf8")).not.toContain("ATUM_LIFECYCLE_BEARER");
    expect(readFileSync(join(appDir, ".env.example"), "utf8")).not.toContain("ATUM_CLAIM_BEARER");

    run("npm", ["ci", "--ignore-scripts"], appDir);
    initCleanGitRepo(appDir);

    const verifyRes = await runVerify({ appDir });
    expect(verifyRes.exitCode).toBe(0);
    expect(verifyRes.report.checks.filter((c) => c.status === "fail")).toEqual([]);

    // Generated starter's own `npm test` passes for chat-only too!
    run("npm", ["test"], appDir);

    const handoffRes = runHandoff({ appDir });
    expect(handoffRes.ok).toBe(true);
    if (!handoffRes.ok) throw new Error(handoffRes.message);
    expect(handoffRes.submissionVersion).toBe(2);

    const subJson = JSON.parse(readFileSync(join(handoffRes.bundleDir, "submission.json"), "utf8")) as {
      endpoints: { authorize_path: null; lifecycle_path: null; launch_path: null; return_paths: [] };
      surface: null;
    };
    expect(subJson.endpoints).toEqual({
      authorize_path: null,
      lifecycle_path: null,
      launch_path: null,
      return_paths: [],
    });
    expect(subJson.surface).toBeNull();

    const attestLocal = await runAttestLocalBundle({
      bundleDir: handoffRes.bundleDir,
      expectedBundleId: handoffRes.bundleId,
      trustedProtocolPath: trustedProtocolDir,
      nodeModulesDir: join(appDir, "node_modules"),
    });
    expect(attestLocal.ok).toBe(true);

    const protocol = resolveAppProtocol(appDir);
    const mock = await startMockAtumPlatform({
      protocol,
      botToken: "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000",
      developerToken: "dev_chat_only_token_0001",
    });
    try {
      const submitRes = await runSubmit({
        appDir,
        bundleDir: handoffRes.bundleDir,
        endpoint: mock.origin,
        token: mock.developerToken,
      });
      expect(submitRes.submission.state).toBe("received");
      expect(submitRes.submission.requested_slug).toBe("lotuschat");
    } finally {
      await mock.close();
    }
  }, 180_000);

  it("validates starter icon.png (512x512) and rejects undersized, non-square, animated, corrupt, or unsupported icons locally", async () => {
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
      }
      crcTable[i] = c;
    }
    const crc32 = (buf: Uint8Array): number => {
      let crc = 0xffffffff;
      for (let i = 0; i < buf.byteLength; i += 1) {
        crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const makePngChunk = (type: string, data: Uint8Array): Buffer => {
      const typeBuf = Buffer.from(type, "ascii");
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(data.byteLength, 0);
      const body = Buffer.concat([typeBuf, data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(body), 0);
      return Buffer.concat([lenBuf, body, crcBuf]);
    };
    const makeSolidPng = (width: number, height: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8; // bit depth
      ihdr[9] = 2; // RGB
      const raw = Buffer.alloc(height * (1 + width * 3), 0);
      const idat = deflateSync(raw);
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makePngChunk("IHDR", ihdr),
        makePngChunk("IDAT", idat),
        makePngChunk("IEND", Buffer.alloc(0)),
      ]);
    };

    const appDir = join(workRoot, "icon-check-app");
    runInit({
      targetDir: appDir,
      slug: "iconcheck",
      name: "Icon Check",
      origin: "https://iconcheck.example.test",
      profile: "chat-only",
      bootstrapDir,
    });
    run("npm", ["ci", "--ignore-scripts"], appDir);
    initCleanGitRepo(appDir);

    const protocol = resolveAppProtocol(appDir);
    const starterIcon = readFileSync(join(appDir, "atum", "icon.png"));
    expect(parsePngInfo(starterIcon)).toEqual({ ok: true, width: 512, height: 512 });
    expect(validateSubmissionIconBytes(starterIcon, "icon.png", protocol)).toBeNull();

    // Exact minimum boundary: 256x256 passes, 255x255 and 128x128 fail
    expect(APP_ICON_SOURCE_LIMITS.minimumSourceSide).toBe(256);
    expect(validateSubmissionIconBytes(makeSolidPng(256, 256), "icon.png", protocol)).toBeNull();
    expect(validateSubmissionIconBytes(makeSolidPng(255, 255), "icon.png", protocol)).toMatch(/255x255px.*256x256px/u);
    const png128 = makeSolidPng(128, 128);
    expect(validateSubmissionIconBytes(png128, "icon.png", protocol)).toMatch(/128x128px.*256x256px/u);

    // Non-square, animated APNG, truncated PNG, bad format, and SVG checks
    expect(validateSubmissionIconBytes(makeSolidPng(512, 256), "icon.png", protocol)).toMatch(/must be square/u);
    const valid256 = makeSolidPng(256, 256);
    const actl = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from("acTL"), Buffer.alloc(8), Buffer.alloc(4)]);
    const apng = Buffer.concat([valid256.subarray(0, 33), actl, valid256.subarray(33)]);
    expect(validateSubmissionIconBytes(apng, "icon.png", protocol)).toMatch(/icon_animated/u);
    expect(validateSubmissionIconBytes(valid256.subarray(0, -12), "icon.png", protocol)).toMatch(/icon_invalid/u);
    const badCrc = Buffer.from(valid256);
    badCrc[30] = 0xff ^ badCrc[30]!;
    expect(validateSubmissionIconBytes(badCrc, "icon.png", protocol)).toMatch(/CRC/u);
    const header = valid256.subarray(0, 33);
    const end = valid256.subarray(-12);
    expect(parsePngInfo(Buffer.concat([header, end])).ok).toBe(false);
    const corruptPixels = Buffer.concat([header, makePngChunk("IDAT", Buffer.from("bad")), end]);
    expect(validateSubmissionIconBytes(corruptPixels, "icon.png", protocol)).toMatch(/icon_invalid/u);
    for (const format of ["jpeg", "webp"] as const) {
      const encode = (width: number, height = width) =>
        sharp(starterIcon).resize(width, height, { fit: "fill" }).toFormat(format).toBuffer();
      const check = (bytes: Buffer) => validateSubmissionIconBytes(bytes, `icon.${format}`, protocol);
      const valid = await encode(256);
      expect(check(valid)).toBeNull();
      expect(check(await encode(128))).toMatch(/128x128px.*256x256px/u);
      expect(check(await encode(512, 256))).toMatch(/must be square/u);
      expect(check(valid.subarray(0, 12))).toMatch(/icon_invalid/u);
      expect(check(valid.subarray(0, -2))).toMatch(/icon_invalid/u);
      expect(check(Buffer.concat([valid, Buffer.alloc(1_500_000)]))).toMatch(/source limit/u);
    }
    const pixels = Buffer.alloc(256 * 512 * 3);
    pixels.fill(255, pixels.length / 2);
    const animated = await sharp(pixels, { raw: { width: 256, height: 512, pageHeight: 256, channels: 3 } })
      .webp({ delay: [50, 80] }).toBuffer();
    expect(validateSubmissionIconBytes(animated, "icon.webp", protocol)).toMatch(/icon_animated/u);
    expect(validateSubmissionIconBytes(Buffer.from("not an image"), "icon.png", protocol)).toMatch(/unsupported image format/u);

    const goodSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="24" fill="#1D4ED8"/></svg>',
    );
    expect(validateSubmissionIconBytes(goodSvg, "icon.svg", protocol)).toBeNull();
    const renderedWide = Buffer.from('<svg viewBox="0 0 64 64" width="64px" height="32px"><rect width="64" height="32"/></svg>');
    expect(validateSubmissionIconBytes(renderedWide, "icon.svg", protocol)).toMatch(/must be square/u);
    const wideSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32" width="64" height="32"><rect width="64" height="32" fill="#1D4ED8"/></svg>',
    );
    expect(validateSubmissionIconBytes(wideSvg, "icon.svg", protocol)).toMatch(/must be square/u);
    const unsafeSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script></svg>',
    );
    expect(validateSubmissionIconBytes(unsafeSvg, "icon.svg", protocol)).toMatch(/SVG sanitization/u);
    expect(validateSubmissionIconBytes(unsafeSvg, "icon.svg")).toMatch(/SVG sanitization/u);

    // End-to-end: swapping atum/icon.png to 128x128 fails both `verify` (S10) and `handoff`
    writeFileSync(join(appDir, "atum", "icon.png"), png128);
    run("git", ["add", "atum/icon.png"], appDir);
    run("git", ["commit", "-q", "-m", "replace with undersized 128x128 icon"], appDir);

    const verifyBadIcon = await runVerify({ appDir });
    expect(verifyBadIcon.exitCode).toBe(1);
    const s10 = verifyBadIcon.report.checks.find((c) => c.id === "S10");
    expect(s10?.status).toBe("fail");
    expect(s10?.detail).toMatch(/128x128px.*256x256px/u);

    const handoffBadIcon = runHandoff({ appDir });
    expect(handoffBadIcon.ok).toBe(false);
  }, 120_000);
});
