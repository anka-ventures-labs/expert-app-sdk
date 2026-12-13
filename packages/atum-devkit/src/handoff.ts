import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveProtocolProvenance, sha256Hex } from "./bootstrap.js";
import { inspectAtumInputs, readSafeAtumFile } from "./inputs.js";
import {
  DEVKIT_PACKAGE_NAME,
  NEEDS_PROTOCOL_020_REASON,
  resolveAppLocalPackage,
  resolveAppProtocol,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";
import {
  readGitState,
  readRunningDevkitVersion,
  type ConformanceReport,
} from "./report.js";
import { assembleAppSubmission } from "./submission.js";

export interface HandoffOptions {
  readonly appDir: string;
  readonly outDir?: string | undefined;
}

export interface HandoffSuccessResult {
  readonly ok: true;
  readonly blocked: false;
  readonly bundleDir: string;
  readonly submissionPath: string;
  readonly submissionDigest: string;
  readonly reportSha256: string;
  readonly appRevision: string;
  readonly protocolVersion: string;
  readonly protocolMode: string;
  readonly assetCount: number;
}

export interface HandoffRefusedResult {
  readonly ok: false;
  readonly blocked: boolean;
  readonly reason: string;
  readonly message: string;
}

export type HandoffResult = HandoffSuccessResult | HandoffRefusedResult;

const REQUIRED_PASS_CHECK_IDS = [
  "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10",
  "H1", "H2", "H3", "H4", "H5", "H6", "H7", "H8",
] as const;

function refuse(reason: string, message: string, blocked = false): HandoffRefusedResult {
  return { ok: false, blocked, reason, message };
}

/**
 * S2 `atum-app handoff` (§4.2 & §4.6):
 * Recomputes EVERY submission input hash, asset hash, vector hash, git revision/cleanliness,
 * devkit version, and installed protocol version/integrity against `atum/conformance-report.json`.
 * Refuses on ANY mismatch, dirty tree, different revision, or fail/unavailable check.
 */
export function runHandoff(options: HandoffOptions): HandoffResult {
  const appDir = resolve(options.appDir);
  const protocol = resolveAppProtocol(appDir);

  if (!protocol.supportsL2 || !protocol.api.AppConformanceReportSchema || !protocol.api.AppSubmissionSchema) {
    return refuse(
      NEEDS_PROTOCOL_020_REASON,
      `atum-app handoff is blocked (${NEEDS_PROTOCOL_020_REASON}; ${S1_PARTIAL_NOTICE}).`,
      true,
    );
  }

  // 1. Read and strictly parse atum/conformance-report.json (rejecting symlinks).
  const reportFile = readSafeAtumFile(appDir, "conformance-report.json");
  if (!reportFile.ok) {
    return refuse(
      "report_missing",
      `Cannot run handoff: ${reportFile.error}. Run "npm run atum:verify" first.`,
    );
  }
  let reportRaw: unknown;
  try {
    reportRaw = JSON.parse(reportFile.content);
  } catch (error) {
    return refuse(
      "report_invalid_json",
      `atum/conformance-report.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsedReport = protocol.api.AppConformanceReportSchema.safeParse(reportRaw);
  if (!parsedReport.success) {
    return refuse(
      "report_schema_invalid",
      `atum/conformance-report.json failed AppConformanceReportSchema: ${String(parsedReport.error)}`,
    );
  }
  const report = parsedReport.data as ConformanceReport;

  // 2. Require complete L2 report with zero fail/unavailable and all required checks passed.
  if (report.level !== "L2" || report.partial) {
    return refuse(
      "report_partial",
      "Refusing handoff: conformance report is partial or below L2. Re-run `npm run atum:verify`.",
    );
  }
  const badChecks = report.checks.filter((c) => c.status === "fail" || c.status === "unavailable");
  if (badChecks.length > 0) {
    return refuse(
      "checks_not_passed",
      `Refusing handoff: conformance report has non-passing check(s): ${badChecks.map((c) => `${c.id}=${c.status}`).join(", ")}.`,
    );
  }
  const checkById = new Map(report.checks.map((c) => [c.id, c]));
  for (const requiredId of REQUIRED_PASS_CHECK_IDS) {
    if (checkById.get(requiredId)?.status !== "pass") {
      return refuse(
        "required_check_missing",
        `Refusing handoff: required check ${requiredId} is not "pass" in atum/conformance-report.json.`,
      );
    }
  }

  // 3. Recompute git revision & cleanliness (must be inside a clean git tree matching report!).
  const git = readGitState(appDir);
  if (!git.inRepo || !git.commit) {
    return refuse(
      "git_required",
      "Refusing handoff: app directory must be a committed git repository.",
    );
  }
  if (!git.clean) {
    return refuse(
      "git_dirty",
      "Refusing handoff: git working tree has uncommitted changes. Commit all changes and re-run `npm run atum:verify`.",
    );
  }
  if (!report.app_revision.clean || report.app_revision.commit !== git.commit) {
    return refuse(
      "git_revision_mismatch",
      `Refusing handoff: report revision (${report.app_revision.commit}, clean=${String(report.app_revision.clean)}) does not match current clean HEAD (${git.commit}). Re-run \`npm run atum:verify\`.`,
    );
  }

  // 4. Recompute installed devkit version & protocol version/mode/integrity/tar_sha256.
  const installedDevkitVersion =
    resolveAppLocalPackage(appDir, DEVKIT_PACKAGE_NAME)?.version ?? readRunningDevkitVersion();
  if (report.devkit.version !== installedDevkitVersion) {
    return refuse(
      "devkit_version_mismatch",
      `Refusing handoff: report devkit version (${report.devkit.version}) differs from installed (${installedDevkitVersion}).`,
    );
  }

  const provenance = resolveProtocolProvenance(appDir);
  const currentMode: "release" | "local-pack" | "registry" =
    provenance.mode === "release" || provenance.mode === "registry" ? provenance.mode : "local-pack";
  if (report.protocol.version !== protocol.version) {
    return refuse(
      "protocol_version_mismatch",
      `Refusing handoff: report protocol version (${report.protocol.version}) differs from installed (${protocol.version}).`,
    );
  }
  if (report.protocol.mode !== currentMode) {
    return refuse(
      "protocol_mode_mismatch",
      `Refusing handoff: report protocol mode (${report.protocol.mode}) differs from current (${currentMode}).`,
    );
  }
  if (!provenance.integrity || report.protocol.integrity !== provenance.integrity) {
    return refuse(
      "protocol_integrity_mismatch",
      `Refusing handoff: report protocol integrity (${report.protocol.integrity}) does not match installed lockfile integrity (${provenance.integrity ?? "missing"}).`,
    );
  }
  if ((report.protocol.tar_sha256 ?? null) !== (provenance.tarSha256 ?? null)) {
    return refuse(
      "protocol_tar_mismatch",
      "Refusing handoff: report protocol tar_sha256 does not match installed archive.",
    );
  }

  // 5. Recompute EVERY vector file hash and compare against report.vectors.
  const actualVectors = protocol.vectorFiles.map((v) => ({
    path: v.path,
    sha256: v.sha256,
    bytes: v.bytes,
  }));
  if (JSON.stringify(actualVectors) !== JSON.stringify(report.vectors)) {
    return refuse(
      "vector_hash_mismatch",
      "Refusing handoff: installed protocol vector file hashes differ from atum/conformance-report.json.",
    );
  }

  // 6. Recompute EVERY input file hash under atum/ (regular files only!) and compare against report.files.
  const inputInspection = inspectAtumInputs(appDir);
  if (inputInspection.violations.length > 0) {
    return refuse(
      "input_violation",
      `Refusing handoff: forbidden symlink or non-regular file under atum/: ${inputInspection.violations[0]!.detail}`,
    );
  }
  const actualFiles = inputInspection.files.map((f) => ({
    path: f.path,
    sha256: f.sha256,
    bytes: f.bytes,
  }));
  if (JSON.stringify(actualFiles) !== JSON.stringify(report.files)) {
    return refuse(
      "input_hash_mismatch",
      "Refusing handoff: atum/ input files changed since atum/conformance-report.json was produced. Re-run `npm run atum:verify`.",
    );
  }

  // 7. Re-assemble and strictly validate AppSubmissionSchema + recompute submission_digest.
  const assembled = assembleAppSubmission(appDir, protocol);
  if (!assembled.ok || !assembled.submission || !assembled.submissionDigest) {
    return refuse(
      "submission_invalid",
      `Refusing handoff: submission failed strict AppSubmissionSchema: ${assembled.errors[0] ?? "unknown error"}`,
    );
  }
  if (assembled.submissionDigest !== report.submission_digest) {
    return refuse(
      "submission_digest_mismatch",
      `Refusing handoff: recomputed submission_digest (${assembled.submissionDigest}) differs from report (${report.submission_digest}).`,
    );
  }

  // 8. Emit self-contained bundle under atum/submission/ (or custom --out).
  const bundleDir = options.outDir ? resolve(options.outDir) : join(appDir, "atum", "submission");
  try {
    const existingStat = lstatSync(bundleDir);
    if (existingStat.isSymbolicLink()) {
      return refuse("unsafe_output_dir", `Refusing handoff: ${bundleDir} is a symbolic link.`);
    }
    rmSync(bundleDir, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }

  mkdirSync(bundleDir, { recursive: true });
  const submissionPath = join(bundleDir, "submission.json");
  const submissionJson = `${JSON.stringify(assembled.submission, null, 2)}\n`;
  writeFileSync(submissionPath, submissionJson, "utf8");

  const reportOutPath = join(bundleDir, "conformance-report.json");
  writeFileSync(reportOutPath, reportFile.bytes);

  const copiedAssets: { file: string; path: string; sha256: string; bytes: number }[] = [];
  if (assembled.lookAssets.length > 0) {
    const assetsDir = join(bundleDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    for (const asset of assembled.lookAssets) {
      const dest = join(assetsDir, asset.file);
      writeFileSync(dest, asset.rawBytes);
      copiedAssets.push({
        file: asset.file,
        path: `assets/${asset.file}`,
        sha256: asset.sha256,
        bytes: asset.bytes,
      });
    }
  }

  const manifest = {
    profile: "atum.app-submission-bundle/1",
    generated_at: new Date().toISOString(),
    submission_digest: assembled.submissionDigest,
    submission_sha256: sha256Hex(Buffer.from(submissionJson, "utf8")),
    report_sha256: reportFile.sha256,
    app_revision: report.app_revision,
    devkit: report.devkit,
    protocol: report.protocol,
    files: report.files,
    assets: copiedAssets,
  };
  writeFileSync(join(bundleDir, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const summaryMd = [
    "# Atum App Submission Bundle",
    "",
    `- **Submission digest:** \`${assembled.submissionDigest}\``,
    `- **App revision:** \`${report.app_revision.commit}\` (clean: \`${String(report.app_revision.clean)}\`)`,
    `- **Protocol:** \`${report.protocol.name}@${report.protocol.version}\` (mode: \`${report.protocol.mode}\`)`,
    `- **Report SHA-256:** \`${reportFile.sha256}\``,
    `- **Look assets:** ${copiedAssets.length}`,
    "",
    "## Next step for the Atum operator",
    "",
    "Import this bundle in `atum-platform` with:",
    "",
    "```sh",
    "pnpm app:promote plan <slug> --submission <path-to-bundle>/submission.json ...",
    "```",
    "",
    "> **Evidence boundary:** `conformance-report.json` in this bundle is a developer attachment only.",
    "> It is never `conformance_evidence_digest`. Generate official evidence via an independent operator",
    "> or trusted-CI rerun of `atum-app verify --attest` against the deployed app revision.",
    "",
  ].join("\n");
  writeFileSync(join(bundleDir, "SUMMARY.md"), summaryMd, "utf8");

  return {
    ok: true,
    blocked: false,
    bundleDir,
    submissionPath,
    submissionDigest: assembled.submissionDigest,
    reportSha256: reportFile.sha256,
    appRevision: report.app_revision.commit,
    protocolVersion: report.protocol.version,
    protocolMode: report.protocol.mode,
    assetCount: copiedAssets.length,
  };
}
