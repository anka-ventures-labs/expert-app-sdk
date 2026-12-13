import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { runHttpChecks } from "./checks/http.js";
import { runStaticChecks } from "./checks/static.js";
import { startMockAtumPlatform } from "./mock-atum.js";
import { resolveAppProtocol, S1_PARTIAL_NOTICE } from "./protocol.js";
import {
  buildConformanceReport,
  type ConformanceReport,
  writeConformanceReport,
} from "./report.js";

export interface VerifyOptions {
  readonly appDir: string;
  readonly url?: string | undefined;
  readonly origin?: string | undefined;
  readonly writeReport?: boolean | undefined;
}

export interface VerifyRunResult {
  readonly report: ConformanceReport;
  readonly reportPath: string | null;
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
  const botToken =
    mergedEnv.ATUM_BOT_TOKEN ||
    "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000";
  const webhookSecret =
    mergedEnv.ATUM_WEBHOOK_SECRET || "whsec_synthetic_devkit_test_secret_0001";

  const staticOut = runStaticChecks({
    appDir,
    configuredOrigin,
    protocol,
  });

  const mock = await startMockAtumPlatform({ protocol, botToken });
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
      const stderrBuffer: string[] = [];
      child = spawn(process.execPath, [serverEntry], {
        cwd: appDir,
        env: {
          ...mergedEnv,
          PORT: String(appPort),
          ATUM_APP_ORIGIN: configuredOrigin ?? staticOut.surface?.declared_origin ?? "",
          ATUM_BOT_TOKEN: botToken,
          ATUM_WEBHOOK_SECRET: webhookSecret,
          ATUM_BOT_API_TRANSPORT_URL: mock.origin,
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
    });

    const allChecks = [...staticOut.checks, ...httpChecks];
    const report = buildConformanceReport({
      appDir,
      declaredOrigin: staticOut.surface?.declared_origin ?? null,
      protocol,
      checks: allChecks,
    });

    const reportPath =
      options.writeReport === false ? null : writeConformanceReport(appDir, report);
    const exitCode = report.summary.fail === 0 ? 0 : 1;

    return { report, reportPath, exitCode };
  } finally {
    if (child) await stopChild(child);
    await mock.close();
  }
}

export function formatVerifySummary(report: ConformanceReport, reportPath: string | null): string {
  const lines: string[] = [
    `Atum Devkit verify (${report.summary.level}) — ${report.partial_notice ?? S1_PARTIAL_NOTICE}`,
    `Protocol: ${report.toolchain.protocol.name}@${report.toolchain.protocol.version} (mode: ${report.toolchain.protocol.mode})`,
    "",
  ];
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(13, " ");
    lines.push(`  [${tag}] ${check.id.padEnd(20, " ")} ${check.summary}`);
  }
  lines.push("");
  lines.push(
    `Summary: pass=${report.summary.pass} fail=${report.summary.fail} unavailable=${report.summary.unavailable} platform_side=${report.summary.platform_side}`,
  );
  if (reportPath) {
    lines.push(`Report: ${reportPath}`);
  }
  lines.push(`Scope limit: ${report.scope_limit}`);
  return `${lines.join("\n")}\n`;
}
