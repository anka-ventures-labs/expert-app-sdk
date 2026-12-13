import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveProtocolProvenance } from "./bootstrap.js";
import type { CheckResult } from "./checks/static.js";
import { inspectAtumInputs } from "./inputs.js";
import {
  ADAPTER_PACKAGE_NAME,
  DEVKIT_PACKAGE_NAME,
  resolveAppLocalPackage,
  type ResolvedProtocolInfo,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";

export interface ConformanceReport {
  readonly profile: "atum.app-conformance-report/1";
  readonly mode: "partial" | "complete";
  readonly partial_notice: string | null;
  readonly scope_limit: string;
  readonly generated_at: string;
  readonly app: {
    readonly slug: string | null;
    readonly declared_origin: string | null;
    readonly git_revision: string | null;
    readonly git_clean: boolean | null;
  };
  readonly toolchain: {
    readonly devkit: {
      readonly name: string;
      readonly version: string;
      readonly app_local: boolean;
    };
    readonly protocol: {
      readonly name: string;
      readonly version: string;
      readonly integrity: string | null;
      readonly archive_sha256: string | null;
      readonly mode: "release" | "local-pack" | "registry" | "unknown";
      readonly app_local: boolean;
    };
    readonly adapter: {
      readonly name: string;
      readonly version: string | null;
      readonly app_local: boolean;
    };
    readonly node_version: string;
  };
  readonly inputs: Readonly<Record<string, string>>;
  readonly vectors: Readonly<Record<string, string>>;
  readonly summary: {
    readonly level: "L1" | "L2";
    readonly pass: number;
    readonly fail: number;
    readonly unavailable: number;
    readonly platform_side: number;
    readonly all_l1_passed: boolean;
    readonly handoff_ready: boolean;
  };
  readonly checks: readonly CheckResult[];
}

function readGitState(appDir: string): { revision: string | null; clean: boolean | null } {
  try {
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (inside !== "true") return { revision: null, clean: null };
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { revision: revision || null, clean: porcelain.length === 0 };
  } catch {
    return { revision: null, clean: null };
  }
}

function readRunningDevkitVersion(): string {
  const pkgPath = resolve(import.meta.dirname, "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  return pkg.version ?? "0.1.0";
}

export function buildConformanceReport(options: {
  readonly appDir: string;
  readonly declaredOrigin: string | null;
  readonly protocol: ResolvedProtocolInfo;
  readonly checks: readonly CheckResult[];
}): ConformanceReport {
  const appDir = resolve(options.appDir);
  const appPkgPath = join(appDir, "package.json");
  let slug: string | null = null;
  if (existsSync(appPkgPath)) {
    try {
      const appPkg = JSON.parse(readFileSync(appPkgPath, "utf8")) as { name?: unknown };
      if (typeof appPkg.name === "string") slug = appPkg.name;
    } catch {
      // ignore
    }
  }

  const git = readGitState(appDir);
  const protocolMeta = resolveProtocolProvenance(appDir);
  const appLocalDevkit = resolveAppLocalPackage(appDir, DEVKIT_PACKAGE_NAME);
  const appLocalAdapter = resolveAppLocalPackage(appDir, ADAPTER_PACKAGE_NAME);
  const inputInspection = inspectAtumInputs(appDir);

  const checks: CheckResult[] = [...options.checks];
  if (
    inputInspection.violations.length > 0 &&
    !checks.some((c) => c.id === "S.inputs" && c.status === "fail")
  ) {
    checks.unshift({
      id: "S.inputs",
      level: "L1",
      status: "fail",
      summary: `Input tree validation failed (${inputInspection.violations.length} unsupported symlink or non-regular file(s) under atum/).`,
      details: { violations: inputInspection.violations },
    });
  }

  const pass = checks.filter((c) => c.status === "pass").length;
  const fail = checks.filter((c) => c.status === "fail").length;
  const unavailable = checks.filter((c) => c.status === "unavailable").length;
  const platformSide = checks.filter((c) => c.status === "platform_side").length;
  const allL1Passed = checks
    .filter((c) => c.level === "L1")
    .every((c) => c.status === "pass");
  const isPartial = !options.protocol.supportsL2 || unavailable > 0;

  return {
    profile: "atum.app-conformance-report/1",
    mode: isPartial ? "partial" : "complete",
    partial_notice: isPartial ? S1_PARTIAL_NOTICE : null,
    scope_limit:
      "This report is developer feedback and a submission attachment only. It proves the app's side of each executed check and never proves platform projection or serves as conformance_evidence_digest.",
    generated_at: new Date().toISOString(),
    app: {
      slug,
      declared_origin: options.declaredOrigin,
      git_revision: git.revision,
      git_clean: git.clean,
    },
    toolchain: {
      devkit: {
        name: DEVKIT_PACKAGE_NAME,
        version: appLocalDevkit?.version ?? readRunningDevkitVersion(),
        app_local: Boolean(appLocalDevkit?.appLocal),
      },
      protocol: {
        name: options.protocol.name,
        version: options.protocol.version,
        integrity: protocolMeta.integrity,
        archive_sha256: protocolMeta.archiveSha256,
        mode: protocolMeta.mode,
        app_local: options.protocol.appLocal,
      },
      adapter: {
        name: ADAPTER_PACKAGE_NAME,
        version: appLocalAdapter?.version ?? null,
        app_local: Boolean(appLocalAdapter?.appLocal),
      },
      node_version: process.version,
    },
    inputs: inputInspection.hashes,
    vectors: {
      "@atum-platform/app-protocol/vectors/bot-api-wire-1.json": options.protocol.botApiVectorsSha256,
    },
    summary: {
      level: options.protocol.supportsL2 ? "L2" : "L1",
      pass,
      fail,
      unavailable,
      platform_side: platformSide,
      all_l1_passed: allL1Passed,
      handoff_ready: !isPartial && fail === 0 && unavailable === 0,
    },
    checks,
  };
}

export function writeConformanceReport(appDir: string, report: ConformanceReport): string {
  const atumDir = join(resolve(appDir), "atum");
  try {
    const dirStat = lstatSync(atumDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing to write conformance report: ${atumDir} is not a regular directory.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
    mkdirSync(atumDir, { recursive: true });
  }
  const outPath = join(atumDir, "conformance-report.json");
  try {
    const outStat = lstatSync(outPath);
    if (outStat.isSymbolicLink() || !outStat.isFile()) {
      throw new Error(`Refusing to write conformance report: ${outPath} is not a regular file.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return outPath;
}
