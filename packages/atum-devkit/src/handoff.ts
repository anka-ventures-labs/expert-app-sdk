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
  isPathInside,
  NEEDS_PROTOCOL_020_REASON,
  readRunningDevkitIdentity,
  resolveAppProtocol,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";
import {
  readGitState,
  REQUIRED_L2_PASS_CHECK_IDS,
  type ConformanceReport,
} from "./report.js";
import { assertNoSymlinksInPathChain, replaceDirectoryAtomicSafe } from "./safe-io.js";
import { assembleAppSubmission } from "./submission.js";

export interface HandoffOptions {
  readonly appDir: string;
  readonly outDir?: string | undefined;
  readonly beforeSwap?: ((stageDir: string) => void) | undefined;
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

const HANDOFF_MARKER_FILE = ".atum-handoff-bundle";
const HANDOFF_MARKER_CONTENT = "atum.app-submission-bundle/1\n";

function refuse(reason: string, message: string, blocked = false): HandoffRefusedResult {
  return { ok: false, blocked, reason, message };
}

function validateSafeBundleDestination(appDir: string, bundleDir: string): string | null {
  try {
    assertNoSymlinksInPathChain(bundleDir);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  const resolvedApp = resolve(appDir);
  const resolvedOut = resolve(bundleDir);
  const root = parse(resolvedOut).root;
  if (resolvedOut === root || resolvedOut === resolve(homedir())) {
    return `Refusing handoff: ${resolvedOut} is a protected root/home directory.`;
  }

  // Never allow writing over checkout root or any ancestor of the checkout.
  if (resolvedOut === resolvedApp || isPathInside(resolvedApp, resolvedOut)) {
    return `Refusing handoff: output directory ${resolvedOut} overlaps or contains the app checkout root ${resolvedApp}.`;
  }

  // Never allow overlapping protected app directories.
  const forbiddenDirs = [
    join(resolvedApp, "atum"),
    join(resolvedApp, "atum", "look"),
    join(resolvedApp, "src"),
    join(resolvedApp, "test"),
    join(resolvedApp, "vendor"),
    join(resolvedApp, "node_modules"),
    join(resolvedApp, ".git"),
  ];
  for (const forbidden of forbiddenDirs) {
    if (
      resolvedOut === forbidden ||
      (forbidden !== join(resolvedApp, "atum") && isPathInside(resolvedOut, forbidden))
    ) {
      return `Refusing handoff: output directory ${resolvedOut} overlaps protected app directory ${forbidden}.`;
    }
  }
  if (isPathInside(resolvedOut, join(resolvedApp, "atum", "look"))) {
    return `Refusing handoff: output directory ${resolvedOut} overlaps atum/look/.`;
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
  let manifestJson: { profile?: unknown };
  let submissionJson: { profile?: unknown };
  try {
    manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as { profile?: unknown };
    submissionJson = JSON.parse(readFileSync(submissionPath, "utf8")) as { profile?: unknown };
  } catch {
    throw new Error(
      `Refusing handoff: existing directory ${existingDir} contains unreadable MANIFEST.json or submission.json.`,
    );
  }
  if (
    manifestJson.profile !== "atum.app-submission-bundle/1" ||
    submissionJson.profile !== "atum.app-submission/1"
  ) {
    throw new Error(
      `Refusing handoff: existing non-empty directory ${existingDir} does not carry Atum handoff ownership proof.`,
    );
  }
}

/**
 * S2 `atum-app handoff` (§4.2 & §4.6):
 * Recomputes EVERY submission input hash, asset hash, vector hash, git revision/cleanliness,
 * executing devkit version, and installed protocol archive + module integrity against
 * `atum/conformance-report.json`. Publishes atomically via sibling staging + backup + rollback.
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
  for (const requiredId of REQUIRED_L2_PASS_CHECK_IDS) {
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
  try {
    verifyInstalledProtocolIntegrity({
      protocolPackageDir: protocol.packageDir,
      archivePath: provenance.archivePath,
    });
  } catch (error) {
    return refuse(
      "protocol_installed_integrity_mismatch",
      `Refusing handoff: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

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

  // 7b. Read and pin exact bytes of every checked `atum/*` input file listed in report.files
  //     so downstream `app-promote plan --submission <bundleDir>` can recompute every reported hash (§4.2).
  const bundledInputs: { path: string; bytes: Buffer }[] = [];
  for (const inputFile of inputInspection.files) {
    if (!inputFile.path.startsWith("atum/")) {
      return refuse(
        "input_violation",
        `Refusing handoff: unexpected non-atum input path "${inputFile.path}".`,
      );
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
    bundledInputs.push({ path: inputFile.path, bytes: snap.bytes });
  }

  // 8. Validate destination safety & ownership, then publish atomically via sibling staging + rollback.
  const bundleDir = options.outDir ? resolve(options.outDir) : join(appDir, "atum", "submission");
  const destinationError = validateSafeBundleDestination(appDir, bundleDir);
  if (destinationError) {
    return refuse("unsafe_output_dir", destinationError);
  }

  const submissionJson = `${JSON.stringify(assembled.submission, null, 2)}\n`;
  const copiedAssets: { file: string; path: string; sha256: string; bytes: number }[] = [];

  try {
    replaceDirectoryAtomicSafe({
      destDir: bundleDir,
      validateExisting: assertOwnedExistingBundleDir,
      beforeSwap: options.beforeSwap,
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
          files: report.files,
          assets: copiedAssets,
        };
        writeFileSync(
          join(stageDir, "MANIFEST.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          "utf8",
        );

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
    return refuse(
      "unsafe_output_dir",
      error instanceof Error ? error.message : String(error),
    );
  }

  return {
    ok: true,
    blocked: false,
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
