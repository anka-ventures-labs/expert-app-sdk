import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { runHttpChecks, type HttpChecksContext } from "./checks/http.js";
import { runStaticChecks, type CheckResult } from "./checks/static.js";
import { startMockAtumPlatform } from "./mock-atum.js";
import { resolveAppProtocol, S1_PARTIAL_NOTICE } from "./protocol.js";
import {
  buildConformanceEvidence,
  buildConformanceReport,
  type ConformanceEvidence,
  type ConformanceReport,
  writeConformanceEvidence,
  writeConformanceReport,
} from "./report.js";

export interface VerifyOptions {
  readonly appDir: string;
  readonly url?: string | undefined;
  readonly origin?: string | undefined;
  readonly writeReport?: boolean | undefined;
  readonly attest?: boolean | undefined;
  readonly deployedRevision?: string | undefined;
  readonly runnerIdentity?: string | undefined;
  readonly attestOut?: string | undefined;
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
  const protocol = resolveAppProtocol(appDir);

  const fileEnv = existsSync(join(appDir, ".env.test"))
    ? parseEnvFile(join(appDir, ".env.test"))
    : parseEnvFile(join(appDir, ".env.example"));
  const mergedEnv: Record<string, string | undefined> = {
    ...fileEnv,
    ...process.env,
  };

  const configuredOrigin = options.origin ?? mergedEnv.ATUM_APP_ORIGIN;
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

  const staticOut = runStaticChecks({
    appDir,
    configuredOrigin,
    protocol,
  });

  const mock = await startMockAtumPlatform({
    protocol,
    botToken,
    launchV1BearerToken,
    issuer,
  });

  const primaryUserId = 1303270313484364;
  const primaryBindingRevision = 3;
  const primaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
  const secondaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
  const primaryProtectedMarker = `protected-note-${randomBytes(8).toString("hex")}`;

  const httpContext: HttpChecksContext = {
    appId,
    appVersionId,
    priorAppVersionId,
    botId,
    primaryUserId,
    primaryBindingRevision,
    primaryPairwiseSubject,
    primaryProtectedMarker,
    secondaryPairwiseSubject,
  };

  let child: ChildProcess | null = null;
  let appBaseUrl: string;

  try {
    if (options.url) {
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
      const seedBindings = [
        {
          botId,
          userId: primaryUserId,
          pairwiseSubject: primaryPairwiseSubject,
          bindingRevision: primaryBindingRevision,
          linkEpoch: 1,
          accountId: "acct_devkit_primary",
          displayLabel: "Devkit Linked User",
          protectedMarker: primaryProtectedMarker,
        },
        {
          pairwiseSubject: secondaryPairwiseSubject,
          bindingRevision: 1,
          linkEpoch: 1,
          accountId: "acct_devkit_secondary",
          displayLabel: "Devkit Secondary User",
          protectedMarker: "secondary-protected-marker",
        },
      ];
      const stderrBuffer: string[] = [];
      child = spawn(process.execPath, [serverEntry], {
        cwd: appDir,
        env: {
          ...mergedEnv,
          PORT: String(appPort),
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
          ATUM_LAUNCH_PUBLIC_KEYS_JSON: JSON.stringify({
            [mock.launchKeyId]: mock.launchPublicKeyBase64Url,
          }),
          ATUM_LIFECYCLE_PUBLIC_KEYS_JSON: JSON.stringify({
            [mock.lifecycleKeyId]: mock.lifecyclePublicKeyBase64Url,
          }),
          ATUM_SEED_BINDINGS_JSON: JSON.stringify(seedBindings),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => stderrBuffer.push(chunk.toString("utf8")));
      await waitForHealth(appBaseUrl, child, stderrBuffer);
    }

    const httpChecks = await runHttpChecks({
      appBaseUrl,
      webhookSecret,
      surface: staticOut.surface,
      launch: staticOut.launch,
      manage: staticOut.manage,
      protocol,
      mock,
      context: httpContext,
    });

    const allChecks = [...staticOut.checks, ...httpChecks];
    const { report, git } = buildConformanceReport({
      appDir,
      protocol,
      checks: allChecks,
      submissionDigest: staticOut.assembledSubmission?.submissionDigest ?? null,
    });

    const reportPath =
      options.writeReport === false ? null : writeConformanceReport(appDir, report);
    const failCount = report.checks.filter((c) => c.status === "fail").length;

    let evidence: ConformanceEvidence | null = null;
    let evidencePath: string | null = null;
    let evidenceSha256: string | null = null;
    if (options.attest) {
      const deployedRevision =
        options.deployedRevision ?? (git.inRepo && git.clean && git.commit ? git.commit : "");
      const runnerIdentity =
        options.runnerIdentity ??
        (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : `operator:${process.env.USER || "local"}`);
      evidence = buildConformanceEvidence({
        appDir,
        report,
        deployedRevision,
        runnerIdentity,
        submissionValid: Boolean(staticOut.assembledSubmission?.ok),
      });
      const targetOut = options.attestOut ?? join(appDir, "atum", "conformance-evidence.json");
      const written = writeConformanceEvidence(targetOut, evidence);
      evidencePath = written.path;
      evidenceSha256 = written.sha256;
    }

    const exitCode = failCount === 0 ? 0 : 1;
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
