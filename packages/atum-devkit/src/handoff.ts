import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import {
  resolveProtocolProvenance,
  sha256Hex,
  verifyInstalledProtocolIntegrity,
} from "./bootstrap.js";
import { inspectAtumInputs, readSafeAtumFile } from "./inputs.js";
import {
  canonicalizePath,
  isPathInside,
  NEEDS_PROTOCOL_020_REASON,
  readRunningDevkitIdentity,
  resolveAppProtocol,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";
import {
  readGitState,
  requiredL2PassCheckIds,
  type ConformanceReport,
} from "./report.js";
import { assertNoSymlinksInPathChain, replaceDirectoryAtomicSafe } from "./safe-io.js";
import { assembleAppSubmission, type AssembledLookAsset } from "./submission.js";

export interface HandoffOptions {
  readonly appDir: string;
  readonly outDir?: string | undefined;
  readonly beforeSwap?: ((stageDir: string) => void) | undefined;
  readonly afterBackupBeforeSwap?: ((info: { readonly stageDir: string; readonly backupDir: string | null }) => void) | undefined;
}

export interface HandoffSuccessResult {
  readonly ok: true;
  readonly blocked: false;
  readonly submissionVersion: 1 | 2;
  readonly bundleDir: string;
  readonly bundleId?: string | undefined;
  readonly submissionPath: string;
  readonly submissionDigest: string;
  readonly reportSha256: string;
  readonly sourceSha256?: string | undefined;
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

const HANDOFF_MARKER_FILE = ".atum-handoff-bundle";
const HANDOFF_MARKER_CONTENT = "atum.app-submission-bundle/1\n";
const ALLOWED_V1_BUNDLE_ENTRIES = new Set([
  HANDOFF_MARKER_FILE,
  "MANIFEST.json",
  "submission.json",
  "conformance-report.json",
  "SUMMARY.md",
  "assets",
  "atum",
]);
const ALLOWED_V2_BUNDLE_ENTRIES = new Set([
  "MANIFEST.json",
  "submission.json",
  "conformance-report.json",
  "source.tar",
  "assets",
  "atum",
]);

function refuse(reason: string, message: string, blocked = false): HandoffRefusedResult {
  return { ok: false, blocked, reason, message };
}

function validateSafeBundleDestination(appDir: string, bundleDir: string): string | null {
  try {
    assertNoSymlinksInPathChain(bundleDir);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  const canonicalApp = canonicalizePath(appDir);
  const canonicalOut = canonicalizePath(bundleDir);
  const canonicalHome = canonicalizePath(homedir());
  const root = parse(canonicalOut).root;
  if (canonicalOut === root || canonicalOut === canonicalHome) {
    return `Refusing handoff: ${canonicalOut} is a protected root/home directory.`;
  }

  if (canonicalOut === canonicalApp || isPathInside(canonicalApp, canonicalOut)) {
    return `Refusing handoff: output directory ${canonicalOut} overlaps or contains the app checkout root ${canonicalApp}.`;
  }

  const canonicalAtum = canonicalizePath(join(canonicalApp, "atum"));
  const canonicalAtumLook = canonicalizePath(join(canonicalApp, "atum", "look"));
  const forbiddenDirs = [
    canonicalAtum,
    canonicalAtumLook,
    canonicalizePath(join(canonicalApp, "src")),
    canonicalizePath(join(canonicalApp, "test")),
    canonicalizePath(join(canonicalApp, "vendor")),
    canonicalizePath(join(canonicalApp, "node_modules")),
    canonicalizePath(join(canonicalApp, ".git")),
  ];
  for (const forbidden of forbiddenDirs) {
    if (
      canonicalOut === forbidden ||
      isPathInside(forbidden, canonicalOut) ||
      (forbidden !== canonicalAtum && isPathInside(canonicalOut, forbidden))
    ) {
      return `Refusing handoff: output directory ${canonicalOut} overlaps protected app directory ${forbidden}.`;
    }
  }
  if (isPathInside(canonicalOut, canonicalAtumLook)) {
    return `Refusing handoff: output directory ${canonicalOut} overlaps atum/look/.`;
  }

  return null;
}

function assertOwnedExistingBundleDir(existingDir: string): void {
  const entries = readdirSync(existingDir);
  if (entries.length === 0) return;

  const manifestPath = join(existingDir, "MANIFEST.json");
  const submissionPath = join(existingDir, "submission.json");
  let manifestStat;
  let submissionStat;
  try {
    manifestStat = lstatSync(manifestPath);
    submissionStat = lstatSync(submissionPath);
  } catch {
    throw new Error(
      `Refusing handoff: existing non-empty directory ${existingDir} is not an Atum handoff bundle (missing MANIFEST.json or submission.json).`,
    );
  }
  if (
    manifestStat.isSymbolicLink() ||
    !manifestStat.isFile() ||
    submissionStat.isSymbolicLink() ||
    !submissionStat.isFile()
  ) {
    throw new Error(
      `Refusing handoff: existing directory ${existingDir} has non-regular MANIFEST.json or submission.json.`,
    );
  }

  let manifestJson: { profile?: unknown; files?: unknown; assets?: unknown; bundle_files?: unknown };
  let submissionJson: { profile?: unknown };
  try {
    manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifestJson;
    submissionJson = JSON.parse(readFileSync(submissionPath, "utf8")) as { profile?: unknown };
  } catch {
    throw new Error(
      `Refusing handoff: existing directory ${existingDir} contains unreadable MANIFEST.json or submission.json.`,
    );
  }

  const isV2Bundle =
    manifestJson.profile === "atum.app-submission-bundle/2" &&
    submissionJson.profile === "atum.app-submission/2";
  const isV1Bundle =
    manifestJson.profile === "atum.app-submission-bundle/1" &&
    submissionJson.profile === "atum.app-submission/1";

  if (!isV1Bundle && !isV2Bundle) {
    throw new Error(
      `Refusing handoff: existing non-empty directory ${existingDir} does not carry valid Atum handoff ownership proof.`,
    );
  }

  const allowedTop = isV2Bundle ? ALLOWED_V2_BUNDLE_ENTRIES : ALLOWED_V1_BUNDLE_ENTRIES;
  const unexpectedEntries = entries.filter((entry) => !allowedTop.has(entry));
  if (unexpectedEntries.length > 0) {
    throw new Error(
      `Refusing handoff: existing directory ${existingDir} contains unexpected unowned entry(ies): ${unexpectedEntries.join(", ")}.`,
    );
  }

  const ownedFiles = new Set<string>(
    isV2Bundle
      ? ["MANIFEST.json"]
      : [HANDOFF_MARKER_FILE, "MANIFEST.json", "submission.json", "conformance-report.json", "SUMMARY.md"],
  );

  if (isV1Bundle) {
    const markerPath = join(existingDir, HANDOFF_MARKER_FILE);
    let markerStat;
    try {
      markerStat = lstatSync(markerPath);
    } catch {
      throw new Error(
        `Refusing handoff: existing v1 bundle directory ${existingDir} is missing ${HANDOFF_MARKER_FILE}.`,
      );
    }
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      throw new Error(`Refusing handoff: existing directory ${existingDir} has non-regular ${HANDOFF_MARKER_FILE}.`);
    }
    if (readFileSync(markerPath, "utf8") !== HANDOFF_MARKER_CONTENT) {
      throw new Error(`Refusing handoff: existing directory ${existingDir} has invalid ${HANDOFF_MARKER_FILE}.`);
    }
    if (!Array.isArray(manifestJson.files) || !Array.isArray(manifestJson.assets)) {
      throw new Error(`Refusing handoff: existing MANIFEST.json in ${existingDir} is missing files/assets lists.`);
    }
    for (const entry of [...manifestJson.files, ...manifestJson.assets]) {
      if (!entry || typeof entry !== "object" || typeof (entry as { path?: unknown }).path !== "string") {
        throw new Error(`Refusing handoff: existing MANIFEST.json in ${existingDir} has malformed owned path entry.`);
      }
      const relPath = (entry as { path: string }).path;
      if (relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\") || relPath.split("/").includes("..")) {
        throw new Error(`Refusing handoff: existing MANIFEST.json in ${existingDir} contains unsafe owned path "${relPath}".`);
      }
      ownedFiles.add(relPath);
    }
  } else {
    if (!Array.isArray(manifestJson.bundle_files)) {
      throw new Error(`Refusing handoff: existing v2 MANIFEST.json in ${existingDir} is missing bundle_files.`);
    }
    for (const entry of manifestJson.bundle_files) {
      if (!entry || typeof entry !== "object" || typeof (entry as { path?: unknown }).path !== "string") {
        throw new Error(`Refusing handoff: existing v2 MANIFEST.json in ${existingDir} has malformed bundle_files entry.`);
      }
      const relPath = (entry as { path: string }).path;
      if (relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\") || relPath.split("/").includes("..")) {
        throw new Error(`Refusing handoff: existing v2 MANIFEST.json in ${existingDir} contains unsafe path "${relPath}".`);
      }
      ownedFiles.add(relPath);
    }
  }

  const ownedDirs = new Set<string>();
  for (const relPath of ownedFiles) {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      ownedDirs.add(parts.slice(0, i).join("/"));
    }
  }

  function walkExistingOwned(dir: string, relPrefix: string): void {
    for (const name of readdirSync(dir)) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const fullPath = join(dir, name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing handoff: existing directory ${existingDir} contains symlink "${rel}".`);
      }
      if (st.isDirectory()) {
        if (!ownedDirs.has(rel)) {
          throw new Error(`Refusing handoff: existing directory ${existingDir} contains unexpected unowned subdirectory "${rel}".`);
        }
        walkExistingOwned(fullPath, rel);
      } else if (st.isFile()) {
        if (!ownedFiles.has(rel)) {
          throw new Error(`Refusing handoff: existing directory ${existingDir} contains unexpected unowned file "${rel}".`);
        }
      } else {
        throw new Error(`Refusing handoff: existing directory ${existingDir} contains non-regular entry "${rel}".`);
      }
    }
  }
  walkExistingOwned(existingDir, "");
}

const byPathAsc = (left: { path: string }, right: { path: string }): number =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

/**
 * Version-aware `atum-app handoff`:
 * - For `/2` projects (`atum/app.json`): hashes icon + look assets, writes uncompressed
 *   `source.tar` via `git archive --format=tar <app_revision>`, emits canonical `submission.json`
 *   and strict `atum.app-submission-bundle/2` `MANIFEST.json` with `bundle_id` and every file.
 * - For `/1` projects: keeps `atum.app-submission-bundle/1` behavior unchanged.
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
  // H9 is reported exactly when the app subscribed to chip_refresh, and is then required like the rest.
  for (const requiredId of requiredL2PassCheckIds(checkById.has("H9"))) {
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
    return refuse("git_required", "Refusing handoff: app directory must be a committed git repository.");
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

  // 4. Recompute EXECUTING devkit version & protocol archive + installed module bytes integrity.
  const runningDevkit = readRunningDevkitIdentity();
  if (report.devkit.version !== runningDevkit.version) {
    return refuse(
      "devkit_version_mismatch",
      `Refusing handoff: report devkit version (${report.devkit.version}) differs from executing devkit (${runningDevkit.version}).`,
    );
  }

  const provenance = resolveProtocolProvenance(appDir);
  if (provenance.lockIntegrityMismatch) {
    return refuse(
      "protocol_archive_mismatch",
      "Refusing handoff: on-disk protocol archive bytes do not match package-lock.json integrity.",
    );
  }
  const currentMode: "release" | "local-pack" | "registry" =
    provenance.mode === "release" || provenance.mode === "registry" ? provenance.mode : "local-pack";
  let installedProtocol: ReturnType<typeof verifyInstalledProtocolIntegrity>;
  try {
    installedProtocol = verifyInstalledProtocolIntegrity({
      protocolPackageDir: protocol.packageDir,
      protocolVersion: protocol.version,
      mode: currentMode,
      archivePath: provenance.archivePath,
    });
  } catch (error) {
    return refuse(
      "protocol_installed_integrity_mismatch",
      `Refusing handoff: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (installedProtocol.treeSha256 !== protocol.installedTreeSha256) {
    return refuse(
      "protocol_installed_integrity_mismatch",
      "Refusing handoff: installed @atum-platform/app-protocol tree changed during handoff.",
    );
  }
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
      `Refusing handoff: report protocol integrity (${report.protocol.integrity}) does not match recomputed protocol integrity (${provenance.integrity ?? "missing"}).`,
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

  // 7. Re-assemble and strictly validate submission (/1 or /2) + recompute submission_digest.
  const assembled = assembleAppSubmission(appDir, protocol, { appRevision: git.commit });
  if (!assembled.ok || !assembled.submission || !assembled.submissionDigest) {
    return refuse(
      "submission_invalid",
      `Refusing handoff: submission failed strict schema: ${assembled.errors[0] ?? "unknown error"}`,
    );
  }
  if (assembled.submissionDigest !== report.submission_digest) {
    return refuse(
      "submission_digest_mismatch",
      `Refusing handoff: recomputed submission_digest (${assembled.submissionDigest}) differs from report (${report.submission_digest}).`,
    );
  }

  // 7b. Pin exact bytes of every checked `atum/*` input file listed in report.files.
  const bundledInputs: { path: string; bytes: Buffer; sha256: string }[] = [];
  for (const inputFile of inputInspection.files) {
    if (!inputFile.path.startsWith("atum/")) {
      return refuse("input_violation", `Refusing handoff: unexpected non-atum input path "${inputFile.path}".`);
    }
    const relUnderAtum = inputFile.path.slice("atum/".length);
    const snap = readSafeAtumFile(appDir, relUnderAtum);
    if (!snap.ok) {
      return refuse("input_violation", `Refusing handoff: cannot read "${inputFile.path}": ${snap.error}`);
    }
    if (snap.sha256 !== inputFile.sha256 || snap.bytes.byteLength !== inputFile.bytes) {
      return refuse(
        "input_hash_mismatch",
        `Refusing handoff: "${inputFile.path}" changed during handoff. Re-run \`npm run atum:verify\`.`,
      );
    }
    bundledInputs.push({ path: inputFile.path, bytes: snap.bytes, sha256: snap.sha256 });
  }

  // 8. Validate destination safety & ownership.
  const bundleDir = options.outDir ? resolve(options.outDir) : join(appDir, "atum", "submission");
  const destinationError = validateSafeBundleDestination(appDir, bundleDir);
  if (destinationError) {
    return refuse("unsafe_output_dir", destinationError);
  }

  // --- Version 2 bundle (`atum.app-submission-bundle/2`) ---
  if (assembled.submissionVersion === 2) {
    if (
      !protocol.supportsV2Submission ||
      !protocol.api.AppSubmissionBundleV2Schema ||
      !protocol.api.appSubmissionBundleV2Id ||
      !protocol.api.appSubmissionV2FileText ||
      !protocol.api.appSubmissionBundleV2ManifestText ||
      !protocol.api.appSubmissionBundleV2Issues
    ) {
      return refuse(
        "needs_protocol_030",
        "Refusing /2 handoff: @atum-platform/app-protocol >= 0.3.0 is required for atum.app-submission-bundle/2.",
        true,
      );
    }
    if (!/^[0-9a-f]{40}$/u.test(git.commit)) {
      return refuse("git_revision_invalid", `Refusing /2 handoff: git commit ${git.commit} is not a 40-char SHA-1.`);
    }

    let sourceTarBytes: Buffer;
    try {
      sourceTarBytes = execFileSync("git", ["archive", "--format=tar", git.commit], {
        cwd: appDir,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      return refuse(
        "source_archive_failed",
        `Refusing /2 handoff: git archive failed for ${git.commit}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const maxSourceBytes = protocol.api.APP_SUBMISSION_V2_LIMITS?.sourceBytes ?? 4 * 1024 * 1024;
    if (sourceTarBytes.byteLength === 0 || sourceTarBytes.byteLength > maxSourceBytes) {
      return refuse(
        "source_archive_too_large",
        `Refusing /2 handoff: uncompressed source.tar is ${sourceTarBytes.byteLength} bytes (limit ${maxSourceBytes} bytes).`,
      );
    }
    const sourceSha256 = sha256Hex(sourceTarBytes);

    const submissionText = protocol.api.appSubmissionV2FileText!(assembled.submission);
    const submissionBytes = Buffer.from(submissionText, "utf8");
    const submissionSha256 = sha256Hex(submissionBytes);

    // Combine icon + look assets (deduplicated by filename).
    const assetsByFile = new Map<string, AssembledLookAsset>();
    if (assembled.iconAsset) {
      assetsByFile.set(assembled.iconAsset.file, assembled.iconAsset);
    }
    for (const lookAsset of assembled.lookAssets) {
      if (!assetsByFile.has(lookAsset.file)) {
        assetsByFile.set(lookAsset.file, lookAsset);
      }
    }
    const allAssets = [...assetsByFile.values()]
      .map((a) => ({
        file: a.file,
        path: `assets/${a.file}`,
        sha256: a.sha256,
        bytes: a.bytes,
        rawBytes: a.rawBytes,
      }))
      .sort(byPathAsc);

    const filesMeta = bundledInputs
      .map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes.byteLength }))
      .sort(byPathAsc);
    const assetsMeta = allAssets.map(({ file, path, sha256, bytes }) => ({ file, path, sha256, bytes }));
    const sourceMeta = { path: "source.tar" as const, sha256: sourceSha256, bytes: sourceTarBytes.byteLength };

    const bundleFiles = [
      {
        role: "submission" as const,
        path: "submission.json",
        sha256: submissionSha256,
        bytes: submissionBytes.byteLength,
      },
      {
        role: "report" as const,
        path: "conformance-report.json",
        sha256: reportFile.sha256,
        bytes: reportFile.bytes.byteLength,
      },
      ...filesMeta.map((f) => ({ role: "input" as const, ...f })),
      ...assetsMeta.map((a) => ({ role: "asset" as const, path: a.path, sha256: a.sha256, bytes: a.bytes })),
      { role: "source" as const, ...sourceMeta },
    ].sort(byPathAsc);

    const bundleId = protocol.api.appSubmissionBundleV2Id({
      submission_digest: assembled.submissionDigest,
      submission_sha256: submissionSha256,
      app_revision: git.commit,
      files: filesMeta,
      assets: assetsMeta,
      source: sourceMeta,
      protocol_installed_tree_sha256: installedProtocol.treeSha256,
    });

    const manifestCandidate = {
      profile: protocol.api.APP_SUBMISSION_BUNDLE_V2_PROFILE ?? "atum.app-submission-bundle/2",
      bundle_id: bundleId,
      submission_digest: assembled.submissionDigest,
      submission_sha256: submissionSha256,
      app_revision: git.commit,
      files: filesMeta,
      assets: assetsMeta,
      source: sourceMeta,
      protocol_installed_tree_sha256: installedProtocol.treeSha256,
      bundle_files: bundleFiles,
      generated_at: new Date().toISOString(),
      devkit: {
        name: report.devkit.name,
        version: report.devkit.version,
      },
    };

    const parsedManifest = protocol.api.AppSubmissionBundleV2Schema.safeParse(manifestCandidate);
    if (!parsedManifest.success) {
      return refuse(
        "manifest_v2_invalid",
        `Refusing /2 handoff: MANIFEST.json failed AppSubmissionBundleV2Schema: ${String(parsedManifest.error)}`,
      );
    }
    const agreementIssues = protocol.api.appSubmissionBundleV2Issues(assembled.submission, parsedManifest.data);
    if (agreementIssues.length > 0) {
      return refuse(
        "manifest_v2_mismatch",
        `Refusing /2 handoff: MANIFEST.json disagrees with submission: ${agreementIssues[0]!.message}`,
      );
    }
    const manifestText = protocol.api.appSubmissionBundleV2ManifestText(parsedManifest.data);

    try {
      replaceDirectoryAtomicSafe({
        destDir: bundleDir,
        validateExisting: assertOwnedExistingBundleDir,
        beforeSwap: options.beforeSwap,
        afterBackupBeforeSwap: options.afterBackupBeforeSwap,
        populateStage: (stageDir) => {
          writeFileSync(join(stageDir, "submission.json"), submissionBytes);
          writeFileSync(join(stageDir, "conformance-report.json"), reportFile.bytes);
          writeFileSync(join(stageDir, "source.tar"), sourceTarBytes);
          for (const bundledInput of bundledInputs) {
            const destPath = join(stageDir, bundledInput.path);
            mkdirSync(dirname(destPath), { recursive: true });
            writeFileSync(destPath, bundledInput.bytes);
          }
          const assetsDir = join(stageDir, "assets");
          mkdirSync(assetsDir, { recursive: true });
          for (const asset of allAssets) {
            writeFileSync(join(assetsDir, asset.file), asset.rawBytes);
          }
          writeFileSync(join(stageDir, "MANIFEST.json"), manifestText, "utf8");
        },
      });
    } catch (error) {
      return refuse("unsafe_output_dir", error instanceof Error ? error.message : String(error));
    }

    return {
      ok: true,
      blocked: false,
      submissionVersion: 2,
      bundleDir,
      bundleId,
      submissionPath: join(bundleDir, "submission.json"),
      submissionDigest: assembled.submissionDigest,
      reportSha256: reportFile.sha256,
      sourceSha256,
      appRevision: report.app_revision.commit,
      protocolVersion: report.protocol.version,
      protocolMode: report.protocol.mode,
      assetCount: allAssets.length,
    };
  }

  // --- Version 1 bundle (`atum.app-submission-bundle/1`, unchanged) ---
  const submissionJson = `${JSON.stringify(assembled.submission, null, 2)}\n`;
  const copiedAssets: { file: string; path: string; sha256: string; bytes: number }[] = [];

  try {
    replaceDirectoryAtomicSafe({
      destDir: bundleDir,
      validateExisting: assertOwnedExistingBundleDir,
      beforeSwap: options.beforeSwap,
      afterBackupBeforeSwap: options.afterBackupBeforeSwap,
      populateStage: (stageDir) => {
        writeFileSync(join(stageDir, HANDOFF_MARKER_FILE), HANDOFF_MARKER_CONTENT, "utf8");
        writeFileSync(join(stageDir, "submission.json"), submissionJson, "utf8");
        writeFileSync(join(stageDir, "conformance-report.json"), reportFile.bytes);

        for (const bundledInput of bundledInputs) {
          const destPath = join(stageDir, bundledInput.path);
          mkdirSync(dirname(destPath), { recursive: true });
          writeFileSync(destPath, bundledInput.bytes);
        }

        copiedAssets.length = 0;
        if (assembled.lookAssets.length > 0) {
          const assetsDir = join(stageDir, "assets");
          mkdirSync(assetsDir, { recursive: true });
          for (const asset of assembled.lookAssets) {
            writeFileSync(join(assetsDir, asset.file), asset.rawBytes);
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
          protocol_installed_tree_sha256: installedProtocol.treeSha256,
          files: report.files,
          assets: copiedAssets,
        };
        writeFileSync(join(stageDir, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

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
          "pnpm app:promote plan <slug> --submission <path-to-bundle> ...",
          "```",
          "",
          "> **Evidence boundary:** `conformance-report.json` in this bundle is a developer attachment only.",
          "> It is never `conformance_evidence_digest`. Generate official evidence via an independent operator",
          "> or trusted-CI rerun of `atum-app verify --attest` against the deployed app revision.",
          "",
        ].join("\n");
        writeFileSync(join(stageDir, "SUMMARY.md"), summaryMd, "utf8");
      },
    });
  } catch (error) {
    return refuse("unsafe_output_dir", error instanceof Error ? error.message : String(error));
  }

  return {
    ok: true,
    blocked: false,
    submissionVersion: 1,
    bundleDir,
    submissionPath: join(bundleDir, "submission.json"),
    submissionDigest: assembled.submissionDigest,
    reportSha256: reportFile.sha256,
    appRevision: report.app_revision.commit,
    protocolVersion: report.protocol.version,
    protocolMode: report.protocol.mode,
    assetCount: copiedAssets.length,
  };
}
