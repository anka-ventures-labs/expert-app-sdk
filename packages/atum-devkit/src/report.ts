import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  resolveProtocolProvenance,
  sha256Hex,
  verifyInstalledProtocolIntegrity,
  type ProtocolProvenance,
} from "./bootstrap.js";
import type { CheckResult, CheckStatus } from "./checks/static.js";
import { inspectAtumInputs, type AtumInputInspection } from "./inputs.js";
import {
  readRunningDevkitIdentity,
  type ResolvedProtocolInfo,
  type RunningDevkitIdentity,
} from "./protocol.js";
import { writeFileAtomicSafe } from "./safe-io.js";

export const REQUIRED_L2_PASS_CHECK_IDS = [
  "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10",
  "H1", "H2", "H3", "H4", "H5", "H6", "H7", "H8",
] as const;

/** H9 joins the required set only for an app that subscribes to `chip_refresh`. */
export function requiredL2PassCheckIds(chipRefreshSubscribed: boolean): readonly string[] {
  return chipRefreshSubscribed ? [...REQUIRED_L2_PASS_CHECK_IDS, "H9"] : REQUIRED_L2_PASS_CHECK_IDS;
}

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

export interface CorrelatedMockInteractions {
  readonly launchRedeems: number;
  readonly launchAuthorizes: number;
  readonly webhookReplies: number;
}

/**
 * Independent operator or trusted-CI rerun evidence (`atum.app-conformance-evidence/1`, §4.6).
 */
export interface ConformanceEvidence {
  readonly profile: "atum.app-conformance-evidence/1";
  readonly generated_at: string;
  readonly deployed_revision: string;
  readonly submission_digest: string;
  readonly live_target: {
    readonly url: string;
    readonly verified_revision: string;
    readonly mock_interactions: {
      readonly launch_redeems: number;
      readonly launch_authorizes: number;
      readonly webhook_replies: number;
    };
  };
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
    readonly trusted_external: boolean;
    readonly installed_tree_sha256: string;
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

export interface VerifyInputSnapshot {
  readonly git: GitState;
  readonly inputs: AtumInputInspection;
  readonly protocolProvenance: ProtocolProvenance;
  readonly installedProtocolTreeSha256: string;
  readonly installedProtocolTreeIntegrity: string;
  readonly vectors: readonly ReportFileHash[];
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
  return readRunningDevkitIdentity().version;
}

/**
 * Captures a single complete snapshot of git state, all `atum/` input file hashes,
 * rehashed protocol archive provenance, verified installed protocol module bytes, and vector hashes.
 * Used before AND after verification runs so any concurrent modification is refused.
 */
export function captureVerifySnapshot(
  appDir: string,
  protocol: ResolvedProtocolInfo,
): VerifyInputSnapshot {
  const resolvedAppDir = resolve(appDir);
  const git = readGitState(resolvedAppDir);
  const inputs = inspectAtumInputs(resolvedAppDir);

  let protocolProvenance: ProtocolProvenance;
  if (protocol.trustedExternal) {
    protocolProvenance = {
      integrity: protocol.installedTreeIntegrity,
      archiveSha256: null,
      tarSha256: null,
      archivePath: null,
      lockIntegrityMismatch: false,
      mode: "local-pack",
      resolved: protocol.packageDir,
    };
  } else {
    protocolProvenance = resolveProtocolProvenance(resolvedAppDir);
    if (protocolProvenance.lockIntegrityMismatch) {
      throw new Error(
        `Protocol archive integrity mismatch: on-disk ${protocolProvenance.resolved ?? "archive"} does not match package-lock.json.`,
      );
    }
  }

  const installed = verifyInstalledProtocolIntegrity({
    protocolPackageDir: protocol.packageDir,
    protocolVersion: protocol.version,
    mode: protocolProvenance.mode,
    archivePath: protocol.trustedExternal ? null : protocolProvenance.archivePath,
    trustedExternal: protocol.trustedExternal,
  });

  const vectors: ReportFileHash[] = protocol.vectorFiles.map((v) => ({
    path: v.path,
    sha256: v.sha256,
    bytes: v.bytes,
  }));

  return {
    git,
    inputs,
    protocolProvenance,
    installedProtocolTreeSha256: installed.treeSha256,
    installedProtocolTreeIntegrity: installed.treeIntegrity,
    vectors,
  };
}

export function assertVerifySnapshotsMatch(
  pre: VerifyInputSnapshot,
  post: VerifyInputSnapshot,
): void {
  if (
    pre.git.inRepo !== post.git.inRepo ||
    pre.git.commit !== post.git.commit ||
    pre.git.clean !== post.git.clean
  ) {
    throw new Error(
      `Refusing report: git working tree state changed during verification (before: ${pre.git.commit ?? "none"} clean=${String(pre.git.clean)}, after: ${post.git.commit ?? "none"} clean=${String(post.git.clean)}).`,
    );
  }
  if (JSON.stringify(pre.inputs.files) !== JSON.stringify(post.inputs.files)) {
    throw new Error(
      "Refusing report: files under atum/ changed during verification. Re-run `atum-app verify` on a quiescent tree.",
    );
  }
  if (
    pre.protocolProvenance.integrity !== post.protocolProvenance.integrity ||
    pre.protocolProvenance.archiveSha256 !== post.protocolProvenance.archiveSha256 ||
    pre.protocolProvenance.tarSha256 !== post.protocolProvenance.tarSha256 ||
    pre.protocolProvenance.mode !== post.protocolProvenance.mode ||
    pre.installedProtocolTreeSha256 !== post.installedProtocolTreeSha256
  ) {
    throw new Error(
      "Refusing report: @atum-platform/app-protocol archive or installed module bytes changed during verification.",
    );
  }
  if (JSON.stringify(pre.vectors) !== JSON.stringify(post.vectors)) {
    throw new Error("Refusing report: protocol vector files changed during verification.");
  }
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
  readonly snapshot?: VerifyInputSnapshot | undefined;
}): {
  readonly report: ConformanceReport;
  readonly git: GitState;
  readonly runningDevkit: RunningDevkitIdentity;
  readonly snapshot: VerifyInputSnapshot;
} {
  const appDir = resolve(options.appDir);
  const snapshot = options.snapshot ?? captureVerifySnapshot(appDir, options.protocol);
  const runningDevkit = readRunningDevkitIdentity();

  const reportChecks: ReportCheckEntry[] = options.checks.map((c) => ({
    id: c.id,
    status: c.status,
    ...(c.summary ? { detail: truncateDetail(c.summary) } : {}),
  }));

  const unavailableCount = reportChecks.filter((c) => c.status === "unavailable").length;
  const isPartial = !options.protocol.supportsL2 || unavailableCount > 0;
  const protocolMeta = snapshot.protocolProvenance;
  const protocolMode: "release" | "local-pack" | "registry" =
    protocolMeta.mode === "release" || protocolMeta.mode === "registry"
      ? protocolMeta.mode
      : "local-pack";
  const protocolIntegrity = protocolMeta.integrity ?? snapshot.installedProtocolTreeIntegrity;

  const files: ReportFileHash[] = snapshot.inputs.files.map((f) => ({
    path: f.path,
    sha256: f.sha256,
    bytes: f.bytes,
  }));

  const report: ConformanceReport = {
    profile: "atum.app-conformance-report/1",
    generated_at: new Date().toISOString(),
    level: options.protocol.supportsL2 ? "L2" : "L1",
    partial: isPartial,
    app_revision: {
      commit: snapshot.git.commit ?? "0000000",
      clean: snapshot.git.inRepo ? snapshot.git.clean : false,
    },
    // Always record the EXECUTING devkit's own identity, never the target app's copy.
    devkit: {
      name: runningDevkit.name,
      version: runningDevkit.version,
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
    vectors: snapshot.vectors,
    checks: reportChecks,
  };

  if (options.protocol.supportsL2 && options.protocol.api.AppConformanceReportSchema && files.length > 0) {
    options.protocol.api.AppConformanceReportSchema.parse(report);
  }

  return { report, git: snapshot.git, runningDevkit, snapshot };
}

export function buildConformanceEvidence(options: {
  readonly appDir: string;
  readonly report: ConformanceReport;
  readonly git: GitState;
  readonly protocol: ResolvedProtocolInfo;
  readonly runningDevkit: RunningDevkitIdentity;
  readonly deployedUrl: string;
  readonly deployedRevision: string;
  readonly verifiedLiveRevision: string;
  readonly runnerIdentity: string;
  readonly submissionValid: boolean;
  readonly mockInteractions: CorrelatedMockInteractions;
  /** When true, H9 must also be "pass". */
  readonly chipRefreshSubscribed?: boolean | undefined;
}): ConformanceEvidence {
  if (!options.protocol.trustedExternal) {
    throw new Error(
      "Refusing --attest: @atum-platform/app-protocol must be loaded from an operator-controlled installation outside the target app checkout.",
    );
  }
  if (options.report.level !== "L2" || options.report.partial) {
    throw new Error("Refusing --attest: full L2 conformance (@atum-platform/app-protocol >= 0.2.0) is required.");
  }
  if (!options.submissionValid) {
    throw new Error("Refusing --attest: submission did not pass strict AppSubmissionSchema validation.");
  }
  if (!options.git.inRepo || !options.git.commit || !options.git.clean) {
    throw new Error(
      "Refusing --attest: submission checkout must be a clean committed git tree (no uncommitted changes).",
    );
  }

  const deployedRev = options.deployedRevision.trim();
  const liveRev = options.verifiedLiveRevision.trim();
  if (!deployedRev) {
    throw new Error("Refusing --attest: explicit --deployed-revision is required.");
  }
  if (!liveRev || liveRev !== deployedRev) {
    throw new Error(
      `Refusing --attest: live deployed target revision (${JSON.stringify(liveRev || "missing")}) does not match --deployed-revision (${JSON.stringify(deployedRev)}).`,
    );
  }
  const gitCommitSpec = deployedRev.startsWith("git:")
    ? deployedRev.slice("git:".length)
    : /^[0-9a-f]{7,64}$/u.test(deployedRev)
      ? deployedRev
      : null;
  if (gitCommitSpec !== null && gitCommitSpec !== options.git.commit) {
    throw new Error(
      `Refusing --attest: --deployed-revision (${deployedRev}) does not match submission checkout HEAD (${options.git.commit}).`,
    );
  }

  if (!options.runnerIdentity.trim()) {
    throw new Error("Refusing --attest: explicit --runner identity is required.");
  }

  const badChecks = options.report.checks.filter(
    (c) => c.status === "fail" || c.status === "unavailable",
  );
  if (badChecks.length > 0) {
    throw new Error(
      `Refusing --attest: every required probe must pass (found ${badChecks.map((c) => `${c.id}=${c.status}`).join(", ")}).`,
    );
  }
  const checkById = new Map(options.report.checks.map((c) => [c.id, c]));
  for (const requiredId of requiredL2PassCheckIds(options.chipRefreshSubscribed === true)) {
    if (checkById.get(requiredId)?.status !== "pass") {
      throw new Error(
        `Refusing --attest: required check ${requiredId} is missing or not "pass".`,
      );
    }
  }

  if (
    options.mockInteractions.launchRedeems <= 0 ||
    options.mockInteractions.launchAuthorizes <= 0 ||
    options.mockInteractions.webhookReplies <= 0
  ) {
    throw new Error(
      `Refusing --attest: deployed target did not exercise this run's ephemeral mock platform (redeems=${options.mockInteractions.launchRedeems}, authorizes=${options.mockInteractions.launchAuthorizes}, webhookReplies=${options.mockInteractions.webhookReplies}).`,
    );
  }

  return {
    profile: "atum.app-conformance-evidence/1",
    generated_at: new Date().toISOString(),
    deployed_revision: deployedRev,
    submission_digest: options.report.submission_digest,
    live_target: {
      url: options.deployedUrl,
      verified_revision: liveRev,
      mock_interactions: {
        launch_redeems: options.mockInteractions.launchRedeems,
        launch_authorizes: options.mockInteractions.launchAuthorizes,
        webhook_replies: options.mockInteractions.webhookReplies,
      },
    },
    runner: {
      identity: options.runnerIdentity.trim(),
      devkit: {
        name: options.runningDevkit.name,
        version: options.runningDevkit.version,
        integrity: options.runningDevkit.integrity,
      },
      node_version: process.version,
    },
    protocol: {
      ...options.report.protocol,
      trusted_external: true,
      installed_tree_sha256: options.protocol.installedTreeSha256,
    },
    files: options.report.files,
    vectors: options.report.vectors,
    checks: options.report.checks,
  };
}

export function writeConformanceReport(appDir: string, report: ConformanceReport): string {
  const outPath = join(resolve(appDir), "atum", "conformance-report.json");
  return writeFileAtomicSafe(outPath, `${JSON.stringify(report, null, 2)}\n`);
}

export function writeConformanceEvidence(
  outPath: string,
  evidence: ConformanceEvidence,
): { path: string; sha256: string } {
  const content = `${JSON.stringify(evidence, null, 2)}\n`;
  const writtenPath = writeFileAtomicSafe(outPath, content);
  return { path: writtenPath, sha256: sha256Hex(Buffer.from(content, "utf8")) };
}
