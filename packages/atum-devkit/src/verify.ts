import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { runHttpChecks, type HttpChecksContext } from "./checks/http.js";
import { runStaticChecks, type BotTransportMode, type CheckResult } from "./checks/static.js";
import { startMockAtumPlatform } from "./mock-atum.js";
import { resolveAppProtocol, resolveTrustedAppProtocol, S1_PARTIAL_NOTICE } from "./protocol.js";
import {
  assertVerifySnapshotsMatch,
  buildConformanceEvidence,
  buildConformanceReport,
  captureVerifySnapshot,
  type ConformanceEvidence,
  type ConformanceReport,
  writeConformanceEvidence,
  writeConformanceReport,
} from "./report.js";
import { writeFileAtomicSafe } from "./safe-io.js";

export interface ProbeReadyConfig {
  readonly mockOrigin: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface VerifyOptions {
  readonly appDir: string;
  readonly url?: string | undefined;
  readonly origin?: string | undefined;
  readonly openRouteId?: string | undefined;
  readonly transportMode?: BotTransportMode | undefined;
  readonly sessionTtlMs?: number | undefined;
  readonly writeReport?: boolean | undefined;
  readonly attest?: boolean | undefined;
  readonly deployedRevision?: string | undefined;
  readonly runnerIdentity?: string | undefined;
  readonly attestOut?: string | undefined;
  readonly trustedProtocolPath?: string | undefined;
  readonly protocolReferencePath?: string | undefined;
  readonly probeConfigOut?: string | undefined;
  readonly waitReadyMs?: number | undefined;
  readonly onMockReady?: ((config: ProbeReadyConfig) => Promise<void> | void) | undefined;
}

export interface VerifyRunResult {
  readonly report: ConformanceReport;
  readonly checks: readonly CheckResult[];
  readonly reportPath: string | null;
  readonly evidence: ConformanceEvidence | null;
  readonly evidencePath: string | null;
  readonly evidenceSha256: string | null;
  readonly exitCode: number;
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function parseTransportMode(raw: string | undefined): BotTransportMode | null {
  const v = raw?.trim();
  if (v === "bot_api" || v === "legacy_turn" || v === "none") return v;
  return null;
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Could not allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

async function waitForHealth(baseUrl: string, child: ChildProcess, stderrBuffer: string[]): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `App process exited early with code ${child.exitCode}.\n${stderrBuffer.join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for app server at ${baseUrl}/healthz.\n${stderrBuffer.join("")}`);
}

async function probeLiveDeploymentRevision(
  baseUrl: string,
  expectedRevision: string,
  waitMs: number,
): Promise<string> {
  const deadline = Date.now() + Math.max(0, waitMs);
  let lastError = "health endpoint unreachable";

  const expectedOrigin = new URL(baseUrl).origin;

  while (true) {
    for (const healthPath of ["/healthz", "/api/atum/health"]) {
      try {
        const res = await fetch(`${baseUrl}${healthPath}`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1_500),
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location") ?? "(missing Location)";
          throw new Error(
            `Refusing --attest: deployed target at ${baseUrl}${healthPath} returned redirect HTTP ${res.status} to ${location} (health probe must respond directly with HTTP 200 without redirecting).`,
          );
        }
        if (res.redirected) {
          throw new Error(
            `Refusing --attest: deployed target at ${baseUrl}${healthPath} redirected unexpectedly (must respond directly from ${expectedOrigin}).`,
          );
        }
        if (res.url) {
          let responseOrigin: string | null = null;
          try {
            responseOrigin = new URL(res.url).origin;
          } catch {
            responseOrigin = null;
          }
          if (responseOrigin && responseOrigin !== expectedOrigin) {
            throw new Error(
              `Refusing --attest: deployed target health response came from ${responseOrigin}, expected ${expectedOrigin}.`,
            );
          }
        }
        if (res.status === 404) continue;
        if (res.status !== 200) {
          lastError = `${healthPath} returned HTTP ${res.status}`;
          continue;
        }
        const headerRev = res.headers.get("x-atum-app-revision")?.trim() || null;
        let bodyRev: string | null = null;
        let bodyOk = false;
        try {
          const parsed = (await res.json()) as { ok?: unknown; revision?: unknown };
          bodyOk = parsed.ok === true;
          bodyRev = typeof parsed.revision === "string" && parsed.revision.trim().length > 0
            ? parsed.revision.trim()
            : null;
        } catch {
          bodyOk = false;
        }
        if (!bodyOk) {
          lastError = `${healthPath} did not return { ok: true }`;
          continue;
        }
        if (headerRev && bodyRev && headerRev !== bodyRev) {
          throw new Error(
            `Refusing --attest: ${healthPath} header X-Atum-App-Revision (${headerRev}) disagrees with body revision (${bodyRev}).`,
          );
        }
        const liveRevision = bodyRev ?? headerRev;
        if (!liveRevision) {
          throw new Error(
            `Refusing --attest: deployed target at ${baseUrl}${healthPath} did not advertise its live revision (missing JSON "revision" and X-Atum-App-Revision header).`,
          );
        }
        if (liveRevision !== expectedRevision) {
          throw new Error(
            `Refusing --attest: deployed target at ${baseUrl}${healthPath} reported revision ${JSON.stringify(liveRevision)}, expected --deployed-revision ${JSON.stringify(expectedRevision)}.`,
          );
        }
        return liveRevision;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Refusing --attest:")) {
          throw error;
        }
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Refusing --attest: could not verify deployed target revision at ${baseUrl}/healthz (${lastError}).`,
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    new Promise<void>((resolveTimeout) =>
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        resolveTimeout();
      }, 2_000),
    ),
  ]);
}

export async function runVerify(options: VerifyOptions): Promise<VerifyRunResult> {
  const appDir = resolve(options.appDir);

  // Strict --attest trust & isolation preconditions BEFORE loading any target-checkout code or spawning anything!
  let validatedAttestUrl: string | null = null;
  let validatedAttestRevision: string | null = null;
  let validatedAttestRunner: string | null = null;

  if (options.attest) {
    if (!options.url || !options.url.trim()) {
      throw new Error(
        "Refusing --attest: --url <deployed-url> is required (--attest never spawns a local app process).",
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.url.trim());
    } catch {
      throw new Error(`Refusing --attest: invalid --url ${JSON.stringify(options.url)}.`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Refusing --attest: --url must be http:// or https:// (got ${parsedUrl.protocol}).`);
    }
    validatedAttestUrl = options.url.trim().replace(/\/+$/u, "");

    if (!options.deployedRevision || !options.deployedRevision.trim()) {
      throw new Error(
        "Refusing --attest: explicit --deployed-revision <rev> is required (never falls back to local git HEAD).",
      );
    }
    validatedAttestRevision = options.deployedRevision.trim();

    if (!options.runnerIdentity || !options.runnerIdentity.trim()) {
      throw new Error(
        "Refusing --attest: explicit --runner <operator-or-ci-url> is required.",
      );
    }
    validatedAttestRunner = options.runnerIdentity.trim();
  }

  // Under --attest, NEVER execute untrusted @atum-platform/app-protocol from the target app checkout!
  const protocol = options.attest
    ? resolveTrustedAppProtocol({
        appDir,
        trustedProtocolPath: options.trustedProtocolPath,
        referencePath: options.protocolReferencePath,
      })
    : resolveAppProtocol(appDir);

  // Capture a complete immutable snapshot BEFORE running any static or HTTP checks (P1-4).
  const preSnapshot = captureVerifySnapshot(appDir, protocol);

  if (options.attest) {
    if (!preSnapshot.git.inRepo || !preSnapshot.git.commit || !preSnapshot.git.clean) {
      throw new Error(
        "Refusing --attest: target app submission checkout must be a clean committed git tree (dirty trees are never attested).",
      );
    }
    const gitCommitSpec = validatedAttestRevision!.startsWith("git:")
      ? validatedAttestRevision!.slice("git:".length)
      : /^[0-9a-f]{7,64}$/u.test(validatedAttestRevision!)
        ? validatedAttestRevision!
        : null;
    if (gitCommitSpec !== null && gitCommitSpec !== preSnapshot.git.commit) {
      throw new Error(
        `Refusing --attest: --deployed-revision (${validatedAttestRevision}) does not match clean submission HEAD (${preSnapshot.git.commit}).`,
      );
    }
  }

  const fileEnv = existsSync(join(appDir, ".env.test"))
    ? parseEnvFile(join(appDir, ".env.test"))
    : parseEnvFile(join(appDir, ".env.example"));
  const mergedEnv: Record<string, string | undefined> = {
    ...fileEnv,
    ...process.env,
  };

  const configuredOrigin = options.origin ?? mergedEnv.ATUM_APP_ORIGIN;
  const openRouteId = options.openRouteId ?? (mergedEnv.ATUM_OPEN_ROUTE_ID?.trim() || undefined);
  const transportMode =
    options.transportMode ?? parseTransportMode(mergedEnv.ATUM_BOT_TRANSPORT_MODE);
  const issuer = mergedEnv.ATUM_ISSUER || "https://platform.devkit.atum.test";
  const appId = mergedEnv.ATUM_APP_ID || "00000000-0000-4000-8000-000000000001";
  const appVersionId = mergedEnv.ATUM_APP_VERSION_ID || "00000000-0000-4000-8000-000000000010";
  const priorVersions = (mergedEnv.ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS || "00000000-0000-4000-8000-000000000009")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const priorAppVersionId = priorVersions[0] ?? "00000000-0000-4000-8000-000000000009";
  const botId = mergedEnv.ATUM_BOT_ID || "00000000-0000-4000-8000-000000000002";
  const botToken =
    mergedEnv.ATUM_BOT_TOKEN ||
    "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000";
  const webhookSecret =
    mergedEnv.ATUM_WEBHOOK_SECRET || "whsec_synthetic_devkit_test_secret_0001";
  const launchV1BearerToken =
    mergedEnv.ATUM_LAUNCH_V1_BEARER_TOKEN || "atum_v1_synthetic_launch_bearer_0001";
  const sessionTtlMs = options.sessionTtlMs ?? 2_000;

  const staticOut = runStaticChecks({
    appDir,
    configuredOrigin,
    openRouteId,
    transportMode,
    protocol,
  });

  const mock = await startMockAtumPlatform({
    protocol,
    botToken,
    launchV1BearerToken,
    issuer,
    activeVersionId: appVersionId,
  });

  const primaryUserId = 1303270313484364;
  const primaryBindingRevision = 3;
  const primaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
  const primaryAccountId = "acct_devkit_primary";
  const primaryDisplayLabel = "Devkit Linked User";
  const primaryProtectedMarker = `protected-note-${randomBytes(8).toString("hex")}`;

  const secondaryUserId = 1303270313484365;
  const secondaryBindingRevision = 1;
  const secondaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
  const secondaryAccountId = "acct_devkit_secondary";
  const secondaryDisplayLabel = "Devkit Secondary User";
  const secondaryProtectedMarker = `secondary-note-${randomBytes(8).toString("hex")}`;

  const seedBindings = [
    {
      botId,
      userId: primaryUserId,
      pairwiseSubject: primaryPairwiseSubject,
      bindingRevision: primaryBindingRevision,
      linkEpoch: 1,
      accountId: primaryAccountId,
      displayLabel: primaryDisplayLabel,
      protectedMarker: primaryProtectedMarker,
    },
    {
      botId,
      userId: secondaryUserId,
      pairwiseSubject: secondaryPairwiseSubject,
      bindingRevision: secondaryBindingRevision,
      linkEpoch: 1,
      accountId: secondaryAccountId,
      displayLabel: secondaryDisplayLabel,
      protectedMarker: secondaryProtectedMarker,
    },
  ];

  const probeEnv: Record<string, string> = {
    ATUM_APP_ORIGIN: configuredOrigin ?? staticOut.surface?.declared_origin ?? "",
    ATUM_ISSUER: issuer,
    ATUM_APP_ID: appId,
    ATUM_APP_VERSION_ID: appVersionId,
    ATUM_BOT_ID: botId,
    ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS: priorVersions.join(","),
    ATUM_BOT_TOKEN: botToken,
    ATUM_WEBHOOK_SECRET: webhookSecret,
    ATUM_BOT_API_TRANSPORT_URL: mock.origin,
    ATUM_LAUNCH_V1_TRANSPORT_URL: mock.origin,
    ATUM_LAUNCH_V1_BEARER_TOKEN: launchV1BearerToken,
    ATUM_SESSION_TTL_MS: String(sessionTtlMs),
    ATUM_LAUNCH_PUBLIC_KEYS_JSON: JSON.stringify({
      [mock.launchKeyId]: mock.launchPublicKeyBase64Url,
    }),
    ATUM_LIFECYCLE_PUBLIC_KEYS_JSON: JSON.stringify({
      [mock.lifecycleKeyId]: mock.lifecyclePublicKeyBase64Url,
    }),
    ATUM_SEED_BINDINGS_JSON: JSON.stringify(seedBindings),
  };

  const httpContext: HttpChecksContext = {
    appId,
    appVersionId,
    priorAppVersionId,
    botId,
    primaryUserId,
    primaryBindingRevision,
    primaryPairwiseSubject,
    primaryAccountId,
    primaryDisplayLabel,
    primaryProtectedMarker,
    secondaryUserId,
    secondaryBindingRevision,
    secondaryPairwiseSubject,
    secondaryAccountId,
    secondaryDisplayLabel,
    secondaryProtectedMarker,
    sessionTtlMs,
  };

  let child: ChildProcess | null = null;
  let appBaseUrl: string;
  let verifiedLiveRevision: string | null = null;

  try {
    if (options.probeConfigOut) {
      writeFileAtomicSafe(
        options.probeConfigOut,
        `${JSON.stringify({ mock_origin: mock.origin, env: probeEnv }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
    if (options.onMockReady) {
      await options.onMockReady({ mockOrigin: mock.origin, env: probeEnv });
    }

    if (options.attest) {
      // --attest NEVER spawns a local process; independently verify the live deployed target revision!
      appBaseUrl = validatedAttestUrl!;
      const waitMs = options.waitReadyMs ?? (options.probeConfigOut ? 15_000 : 1_500);
      verifiedLiveRevision = await probeLiveDeploymentRevision(
        appBaseUrl,
        validatedAttestRevision!,
        waitMs,
      );
    } else if (options.url) {
      appBaseUrl = options.url.replace(/\/+$/u, "");
    } else {
      const appPort = await allocateFreePort();
      appBaseUrl = `http://127.0.0.1:${appPort}`;
      const serverEntry = existsSync(join(appDir, "src", "server.ts"))
        ? join(appDir, "src", "server.ts")
        : join(appDir, "dist", "server.js");
      if (!existsSync(serverEntry)) {
        throw new Error(
          `Cannot start app automatically: neither src/server.ts nor dist/server.js exists in ${appDir}. Pass --url <base> instead.`,
        );
      }
      const stderrBuffer: string[] = [];
      child = spawn(process.execPath, [serverEntry], {
        cwd: appDir,
        env: {
          ...mergedEnv,
          ...probeEnv,
          PORT: String(appPort),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => stderrBuffer.push(chunk.toString("utf8")));
      await waitForHealth(appBaseUrl, child, stderrBuffer);
    }

    const httpOut = await runHttpChecks({
      appBaseUrl,
      webhookSecret,
      surface: staticOut.surface,
      launch: staticOut.launch,
      manage: staticOut.manage,
      inventoryRoutes: staticOut.inventoryRoutes,
      protocol,
      mock,
      context: httpContext,
    });

    // Under --attest, re-probe live deployment revision AFTER HTTP probes complete so any mid-run deployment drift is refused!
    if (options.attest) {
      const postLiveRevision = await probeLiveDeploymentRevision(
        appBaseUrl,
        validatedAttestRevision!,
        0,
      );
      if (postLiveRevision !== verifiedLiveRevision) {
        throw new Error(
          `Refusing --attest: deployed target revision changed during verification (before: ${JSON.stringify(verifiedLiveRevision)}, after: ${JSON.stringify(postLiveRevision)}).`,
        );
      }
    }

    // Re-capture snapshot AFTER all static & HTTP checks complete and refuse if ANY input or git state mutated!
    const postSnapshot = captureVerifySnapshot(appDir, protocol);
    assertVerifySnapshotsMatch(preSnapshot, postSnapshot);

    const allChecks = [...staticOut.checks, ...httpOut.checks];
    const { report, git, runningDevkit } = buildConformanceReport({
      appDir,
      protocol,
      checks: allChecks,
      submissionDigest: staticOut.assembledSubmission?.submissionDigest ?? null,
      snapshot: preSnapshot,
    });

    const reportPath =
      options.writeReport === false || options.attest
        ? null
        : writeConformanceReport(appDir, report);
    const failCount = report.checks.filter((c) => c.status === "fail").length;
    const unavailableCount = report.checks.filter((c) => c.status === "unavailable").length;

    let evidence: ConformanceEvidence | null = null;
    let evidencePath: string | null = null;
    let evidenceSha256: string | null = null;
    if (options.attest) {
      evidence = buildConformanceEvidence({
        appDir,
        report,
        git,
        protocol,
        runningDevkit,
        deployedUrl: appBaseUrl,
        deployedRevision: validatedAttestRevision!,
        verifiedLiveRevision: verifiedLiveRevision!,
        runnerIdentity: validatedAttestRunner!,
        submissionValid: Boolean(staticOut.assembledSubmission?.ok),
        mockInteractions: httpOut.mockInteractions,
      });
      const targetOut = options.attestOut ?? join(appDir, "atum", "conformance-evidence.json");
      const written = writeConformanceEvidence(targetOut, evidence);
      evidencePath = written.path;
      evidenceSha256 = written.sha256;
    }

    const exitCode = failCount === 0 && unavailableCount === 0 ? 0 : 1;
    return {
      report,
      checks: allChecks,
      reportPath,
      evidence,
      evidencePath,
      evidenceSha256,
      exitCode,
    };
  } finally {
    if (child) await stopChild(child);
    await mock.close();
  }
}

export function formatVerifySummary(
  report: ConformanceReport,
  reportPath: string | null,
  evidencePath: string | null = null,
  evidenceSha256: string | null = null,
): string {
  const pass = report.checks.filter((c) => c.status === "pass").length;
  const fail = report.checks.filter((c) => c.status === "fail").length;
  const unavailable = report.checks.filter((c) => c.status === "unavailable").length;
  const platformSide = report.checks.filter((c) => c.status === "platform_side").length;

  const lines: string[] = [
    report.partial
      ? `Atum Devkit verify (${report.level}) — ${S1_PARTIAL_NOTICE}`
      : `Atum Devkit verify (${report.level}) — full conformance`,
    `Protocol: ${report.protocol.name}@${report.protocol.version} (mode: ${report.protocol.mode})`,
    `Submission digest: ${report.submission_digest}`,
    "",
  ];
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(13, " ");
    lines.push(`  [${tag}] ${check.id.padEnd(6, " ")} ${check.detail ?? ""}`);
  }
  lines.push("");
  lines.push(
    `Summary: pass=${pass} fail=${fail} unavailable=${unavailable} platform_side=${platformSide}`,
  );
  if (reportPath) {
    lines.push(`Report: ${reportPath}`);
  }
  if (evidencePath && evidenceSha256) {
    lines.push(`Attested evidence: ${evidencePath} (sha256: ${evidenceSha256})`);
  }
  lines.push(
    "Scope limit: atum/conformance-report.json is developer feedback and a submission attachment only; it is never conformance_evidence_digest.",
  );
  return `${lines.join("\n")}\n`;
}
