import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  resolvePackageLockIntegrity,
  resolveProtocolProvenance,
  sha256Hex,
} from "./bootstrap.js";
import type { CheckResult, CheckStatus } from "./checks/static.js";
import { inspectAtumInputs } from "./inputs.js";
import {
  DEVKIT_PACKAGE_NAME,
  resolveAppLocalPackage,
  type ResolvedProtocolInfo,
} from "./protocol.js";

export interface ReportFileHash {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReportCheckEntry {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail?: string | undefined;
}

/**
 * Strictly conforms to `AppConformanceReportSchema` (`atum.app-conformance-report/1`)
 * from `@atum-platform/app-protocol@0.2.0`.
 */
export interface ConformanceReport {
  readonly profile: "atum.app-conformance-report/1";
  readonly generated_at: string;
  readonly level: "L1" | "L2";
  readonly partial: boolean;
  readonly app_revision: {
    readonly commit: string;
    readonly clean: boolean;
  };
  readonly devkit: {
    readonly name: string;
    readonly version: string;
  };
  readonly protocol: {
    readonly name: "@atum-platform/app-protocol";
    readonly version: string;
    readonly mode: "release" | "local-pack" | "registry";
    readonly integrity: string;
    readonly tar_sha256?: string | undefined;
  };
  readonly submission_digest: string;
  readonly files: readonly ReportFileHash[];
  readonly vectors: readonly ReportFileHash[];
  readonly checks: readonly ReportCheckEntry[];
}

/**
 * Independent operator or trusted-CI rerun evidence (`atum.app-conformance-evidence/1`, §4.6).
 */
export interface ConformanceEvidence {
  readonly profile: "atum.app-conformance-evidence/1";
  readonly generated_at: string;
  readonly deployed_revision: string;
  readonly submission_digest: string;
  readonly runner: {
    readonly identity: string;
    readonly devkit: {
      readonly name: string;
      readonly version: string;
      readonly integrity: string;
    };
    readonly node_version: string;
  };
  readonly protocol: {
    readonly name: "@atum-platform/app-protocol";
    readonly version: string;
    readonly mode: "release" | "local-pack" | "registry";
    readonly integrity: string;
    readonly tar_sha256?: string | undefined;
  };
  readonly files: readonly ReportFileHash[];
  readonly vectors: readonly ReportFileHash[];
  readonly checks: readonly ReportCheckEntry[];
}

export interface GitState {
  readonly inRepo: boolean;
  readonly commit: string | null;
  readonly clean: boolean;
}

export function readGitState(appDir: string): GitState {
  try {
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (inside !== "true") return { inRepo: false, commit: null, clean: false };
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return {
      inRepo: true,
      commit: /^[0-9a-f]{7,64}$/u.test(commit) ? commit : null,
      clean: porcelain.length === 0,
    };
  } catch {
    return { inRepo: false, commit: null, clean: false };
  }
}

export function readRunningDevkitVersion(): string {
  const pkgPath = resolve(import.meta.dirname, "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  return pkg.version ?? "0.1.0";
}

function truncateDetail(detail: string): string {
  if (detail.length <= 512) return detail;
  return `${detail.slice(0, 509)}...`;
}

function fallbackSubmissionDigest(files: readonly ReportFileHash[]): string {
  const hash = createHash("sha256");
  for (const f of files) {
    hash.update(`${f.path}:${f.sha256}:${f.bytes}\n`);
  }
  return hash.digest("hex");
}

export function buildConformanceReport(options: {
  readonly appDir: string;
  readonly protocol: ResolvedProtocolInfo;
  readonly checks: readonly CheckResult[];
  readonly submissionDigest: string | null;
}): { readonly report: ConformanceReport; readonly git: GitState } {
  const appDir = resolve(options.appDir);
  const git = readGitState(appDir);
  const protocolMeta = resolveProtocolProvenance(appDir);
  const appLocalDevkit = resolveAppLocalPackage(appDir, DEVKIT_PACKAGE_NAME);
  const inputInspection = inspectAtumInputs(appDir);

  const reportChecks: ReportCheckEntry[] = options.checks.map((c) => ({
    id: c.id,
    status: c.status,
    ...(c.summary ? { detail: truncateDetail(c.summary) } : {}),
  }));

  const unavailableCount = reportChecks.filter((c) => c.status === "unavailable").length;
  const isPartial = !options.protocol.supportsL2 || unavailableCount > 0;
  const protocolMode: "release" | "local-pack" | "registry" =
    protocolMeta.mode === "release" || protocolMeta.mode === "registry"
      ? protocolMeta.mode
      : "local-pack";
  const protocolIntegrity =
    protocolMeta.integrity ??
    `sha256-${sha256Hex(readFileSync(options.protocol.packageJsonPath))}`;

  const files: ReportFileHash[] = inputInspection.files.map((f) => ({
    path: f.path,
    sha256: f.sha256,
    bytes: f.bytes,
  }));

  const vectors: ReportFileHash[] = options.protocol.vectorFiles.map((v) => ({
    path: v.path,
    sha256: v.sha256,
    bytes: v.bytes,
  }));

  const report: ConformanceReport = {
    profile: "atum.app-conformance-report/1",
    generated_at: new Date().toISOString(),
    level: options.protocol.supportsL2 ? "L2" : "L1",
    partial: isPartial,
    app_revision: {
      commit: git.commit ?? "0000000",
      clean: git.inRepo ? git.clean : false,
    },
    devkit: {
      name: DEVKIT_PACKAGE_NAME,
      version: appLocalDevkit?.version ?? readRunningDevkitVersion(),
    },
    protocol: {
      name: "@atum-platform/app-protocol",
      version: options.protocol.version,
      mode: protocolMode,
      integrity: protocolIntegrity,
      ...(protocolMeta.tarSha256 ? { tar_sha256: protocolMeta.tarSha256 } : {}),
    },
    submission_digest: options.submissionDigest ?? fallbackSubmissionDigest(files),
    files,
    vectors,
    checks: reportChecks,
  };

  if (options.protocol.supportsL2 && options.protocol.api.AppConformanceReportSchema && files.length > 0) {
    options.protocol.api.AppConformanceReportSchema.parse(report);
  }

  return { report, git };
}

export function buildConformanceEvidence(options: {
  readonly appDir: string;
  readonly report: ConformanceReport;
  readonly deployedRevision: string;
  readonly runnerIdentity: string;
  readonly submissionValid: boolean;
}): ConformanceEvidence {
  if (options.report.level !== "L2" || options.report.partial) {
    throw new Error("Refusing --attest: full L2 conformance (@atum-platform/app-protocol >= 0.2.0) is required.");
  }
  if (!options.submissionValid) {
    throw new Error("Refusing --attest: submission did not pass strict AppSubmissionSchema validation.");
  }
  const failed = options.report.checks.filter((c) => c.status === "fail" || c.status === "unavailable");
  if (failed.length > 0) {
    throw new Error(
      `Refusing --attest: every required probe must pass (found ${failed.map((c) => `${c.id}=${c.status}`).join(", ")}).`,
    );
  }
  if (!options.deployedRevision.trim()) {
    throw new Error("Refusing --attest: --deployed-revision (or clean git HEAD) is required.");
  }
  if (!options.runnerIdentity.trim()) {
    throw new Error("Refusing --attest: runner identity must be non-empty.");
  }

  const devkitIntegrity =
    resolvePackageLockIntegrity(options.appDir, DEVKIT_PACKAGE_NAME) ??
    `sha256-${sha256Hex(readFileSync(resolve(import.meta.dirname, "..", "package.json")))}`;

  return {
    profile: "atum.app-conformance-evidence/1",
    generated_at: new Date().toISOString(),
    deployed_revision: options.deployedRevision.trim(),
    submission_digest: options.report.submission_digest,
    runner: {
      identity: options.runnerIdentity.trim(),
      devkit: {
        name: options.report.devkit.name,
        version: options.report.devkit.version,
        integrity: devkitIntegrity,
      },
      node_version: process.version,
    },
    protocol: options.report.protocol,
    files: options.report.files,
    vectors: options.report.vectors,
    checks: options.report.checks,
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

export function writeConformanceEvidence(outPath: string, evidence: ConformanceEvidence): { path: string; sha256: string } {
  const resolved = resolve(outPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const content = `${JSON.stringify(evidence, null, 2)}\n`;
  writeFileSync(resolved, content, "utf8");
  return { path: resolved, sha256: sha256Hex(Buffer.from(content, "utf8")) };
}
