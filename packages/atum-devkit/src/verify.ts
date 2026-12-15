import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { hashInstalledPackageTree, sha256Hex } from "./bootstrap.js";
import { runHttpChecks, type HttpChecksContext } from "./checks/http.js";
import { runStaticChecks, type BotTransportMode, type CheckResult, type ParsedRouteDecl } from "./checks/static.js";
import { computeDeclarationsSha256, inspectAtumInputs } from "./inputs.js";
import { startMockAtumPlatform } from "./mock-atum.js";
import {
  buildSameOriginUrl,
  guardedFetch,
  isExplicitLoopbackHost,
  type GuardedLookupFn,
} from "./net/guarded-fetch.js";
import {
  readRunningDevkitIdentity,
  resolveAppProtocol,
  resolveTrustedAppProtocol,
  S1_PARTIAL_NOTICE,
  type ResolvedProtocolInfo,
} from "./protocol.js";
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

export interface VettedV2Bundle {
  readonly bundleDir: string;
  readonly bundleId: string;
  readonly submissionDigest: string;
  readonly submissionSha256: string;
  readonly appRevision: string;
  readonly declarationsSha256: string;
  readonly declaredOrigin: string;
  readonly sourceSha256: string;
  readonly sourceBytes: Buffer;
  readonly routes: readonly ParsedRouteDecl[];
  readonly manifest: Record<string, unknown>;
  readonly submission: Record<string, unknown>;
}

export interface AttestLocalBundleOptions {
  readonly bundleDir: string;
  readonly expectedBundleId?: string | undefined;
  readonly expectedSubmissionDigest?: string | undefined;
  readonly expectedOrigin?: string | undefined;
  readonly trustedProtocolPath?: string | undefined;
  readonly protocolReferencePath?: string | undefined;
  readonly nodeModulesDir?: string | undefined;
  readonly outPath?: string | undefined;
  readonly sessionTtlMs?: number | undefined;
}

export interface LocalAttestationEvidence {
  readonly profile: "atum.app-local-conformance/1";
  readonly generated_at: string;
  readonly ok: boolean;
  readonly bundle_id: string;
  readonly submission_digest: string;
  readonly source_sha256: string;
  readonly app_revision: string;
  readonly declarations_sha256: string;
  readonly accepted_origin: string;
  readonly protocol_installed_tree_sha256: string;
  readonly devkit: { readonly name: string; readonly version: string; readonly integrity: string };
  readonly node_version: string;
  readonly checks: readonly { readonly id: string; readonly status: string; readonly detail?: string | undefined }[];
  readonly mock_interactions: {
    readonly launch_redeems: number;
    readonly launch_authorizes: number;
    readonly webhook_replies: number;
  };
}

export interface AttestLocalBundleResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly evidence: LocalAttestationEvidence;
  readonly evidencePath: string | null;
  readonly evidenceSha256: string | null;
}

export interface LiveProbeOptions {
  readonly bundleDir: string;
  readonly url: string;
  readonly trustedProtocolPath?: string | undefined;
  readonly protocolReferencePath?: string | undefined;
  readonly expectedBundleId?: string | undefined;
  readonly expectedSubmissionDigest?: string | undefined;
  readonly outPath?: string | undefined;
  readonly allowLoopbackProbe?: boolean | undefined;
  readonly rejectUnauthorized?: boolean | undefined;
  readonly lookupImpl?: GuardedLookupFn | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface LiveProbeCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface LiveProbeEvidence {
  readonly profile: "atum.app-live-probes/1";
  readonly generated_at: string;
  readonly ok: boolean;
  readonly target_origin: string;
  readonly bundle_id: string;
  readonly submission_digest: string;
  readonly source_sha256: string;
  readonly expected_revision: string;
  readonly observed_revision: string | null;
  readonly expected_declarations_sha256: string;
  readonly observed_declarations_sha256: string | null;
  readonly protocol_installed_tree_sha256: string;
  readonly devkit: { readonly name: string; readonly version: string; readonly integrity: string };
  readonly checks: readonly LiveProbeCheck[];
}

export interface LiveProbeResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly evidence: LiveProbeEvidence;
  readonly evidencePath: string | null;
  readonly evidenceSha256: string | null;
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
  const origin = new URL(baseUrl).origin;
  const healthUrl = buildSameOriginUrl(origin, "/healthz");
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`App process exited early with code ${child.exitCode}.\n${stderrBuffer.join("")}`);
    }
    try {
      const res = await guardedFetch(healthUrl, {
        allowLoopbackHttp: isExplicitLoopbackHost(healthUrl.hostname),
        expectedOrigin: origin,
        rejectRedirects: true,
        timeoutMs: 1_000,
      });
      if (res.ok) return;
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for app server at ${baseUrl}/healthz.\n${stderrBuffer.join("")}`);
}

async function probeLiveDeploymentHealth(options: {
  readonly baseUrl: string;
  readonly expectedRevision: string;
  readonly expectedDeclarationsSha256?: string | undefined;
  readonly waitMs: number;
  readonly allowLoopbackHttp: boolean;
  readonly rejectUnauthorized?: boolean | undefined;
  readonly lookupImpl?: GuardedLookupFn | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<{ readonly revision: string; readonly declarationsSha256: string | null }> {
  const deadline = Date.now() + Math.max(0, options.waitMs);
  let lastError = "health endpoint unreachable";
  const expectedOrigin = new URL(options.baseUrl).origin;

  while (true) {
    for (const healthPath of ["/healthz", "/api/atum/health"]) {
      try {
        const probeUrl = buildSameOriginUrl(expectedOrigin, healthPath);
        const res = await guardedFetch(probeUrl, {
          allowLoopbackHttp: options.allowLoopbackHttp,
          expectedOrigin,
          rejectRedirects: true,
          rejectUnauthorized: options.rejectUnauthorized,
          lookupImpl: options.lookupImpl,
          timeoutMs: options.timeoutMs ?? 10_000,
        });
        if (res.status === 404) continue;
        if (res.status !== 200) {
          if (options.expectedDeclarationsSha256) throw new Error(`${healthPath} returned HTTP ${res.status}`);
          lastError = `${healthPath} returned HTTP ${res.status}`;
          continue;
        }
        const headerRev = res.headers.get("x-atum-app-revision")?.trim() || null;
        const headerDecl = res.headers.get("x-atum-declarations-sha256")?.trim() || null;
        let bodyRev: string | null = null;
        let bodyDecl: string | null = null;
        let bodyOk = false;
        try {
          const parsed = (await res.json()) as {
            ok?: unknown;
            revision?: unknown;
            declarations_sha256?: unknown;
          };
          bodyOk = parsed.ok === true;
          bodyRev =
            typeof parsed.revision === "string" && parsed.revision.trim().length > 0
              ? parsed.revision.trim()
              : null;
          bodyDecl =
            typeof parsed.declarations_sha256 === "string" && parsed.declarations_sha256.trim().length > 0
              ? parsed.declarations_sha256.trim()
              : null;
        } catch {
          bodyOk = false;
        }
        if (!bodyOk) {
          if (options.expectedDeclarationsSha256) throw new Error(`${healthPath} did not return { ok: true }`);
          lastError = `${healthPath} did not return { ok: true }`;
          continue;
        }
        if (headerRev && bodyRev && headerRev !== bodyRev) {
          throw new Error(
            `Refusing --attest: ${healthPath} header X-Atum-App-Revision (${headerRev}) disagrees with body revision (${bodyRev}).`,
          );
        }
        if (headerDecl && bodyDecl && headerDecl !== bodyDecl) {
          throw new Error(
            `Refusing --attest: ${healthPath} header X-Atum-Declarations-Sha256 (${headerDecl}) disagrees with body declarations_sha256 (${bodyDecl}).`,
          );
        }
        const liveRevision = bodyRev ?? headerRev;
        if (!liveRevision) {
          throw new Error(
            `Refusing --attest: deployed target at ${options.baseUrl}${healthPath} did not advertise its live revision (missing JSON "revision" and X-Atum-App-Revision header).`,
          );
        }
        if (liveRevision !== options.expectedRevision) {
          throw new Error(
            `Refusing --attest: deployed target at ${options.baseUrl}${healthPath} reported revision ${JSON.stringify(liveRevision)}, expected ${JSON.stringify(options.expectedRevision)}.`,
          );
        }
        const liveDecl = bodyDecl ?? headerDecl;
        if (options.expectedDeclarationsSha256) {
          if (!liveDecl) {
            throw new Error(
              `Refusing --attest: deployed target at ${options.baseUrl}${healthPath} did not advertise declarations_sha256.`,
            );
          }
          if (liveDecl !== options.expectedDeclarationsSha256) {
            throw new Error(
              `Refusing --attest: deployed target at ${options.baseUrl}${healthPath} reported declarations_sha256 ${JSON.stringify(liveDecl)}, expected ${JSON.stringify(options.expectedDeclarationsSha256)}.`,
            );
          }
        }
        return { revision: liveRevision, declarationsSha256: liveDecl };
      } catch (error) {
        // Live parity permits the alternate path only when the first is absent.
        if (options.expectedDeclarationsSha256) throw error;
        if (error instanceof Error && error.message.startsWith("Refusing --attest:")) {
          throw error;
        }
        if (error instanceof Error && error.message.includes("redirect HTTP")) {
          throw new Error(`Refusing --attest: ${error.message}`);
        }
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Refusing --attest: could not verify deployed target health at ${options.baseUrl}/healthz (${lastError}).`,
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

/**
 * Recomputes `bundle_id`, `submission_digest`, `submission_sha256`, and every single file hash
 * inside a vetted `/2` bundle directory strictly from the bytes on disk.
 */
export function verifyVettedV2BundleDir(
  bundleDir: string,
  protocol: ResolvedProtocolInfo,
  expected: {
    readonly bundleId?: string | undefined;
    readonly submissionDigest?: string | undefined;
    readonly origin?: string | undefined;
  } = {},
): VettedV2Bundle {
  if (
    !protocol.supportsV2Submission ||
    !protocol.api.AppSubmissionV2Schema ||
    !protocol.api.AppSubmissionBundleV2Schema ||
    !protocol.api.appSubmissionBundleV2Id ||
    !protocol.api.appSubmissionV2Digest ||
    !protocol.api.appSubmissionBundleV2Issues ||
    !protocol.api.appSubmissionBundleV2ManifestText
  ) {
    throw new Error("Verifying a /2 bundle requires @atum-platform/app-protocol >= 0.3.0.");
  }

  const root = resolve(bundleDir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    throw new Error(`Vetted bundle directory does not exist: ${root}`);
  }

  const manifestPath = join(root, "MANIFEST.json");
  const submissionPath = join(root, "submission.json");
  if (!existsSync(manifestPath) || !existsSync(submissionPath)) {
    throw new Error(`Bundle directory ${root} is missing MANIFEST.json or submission.json.`);
  }
  const manifestRawBytes = readFileSync(manifestPath);
  const submissionRawBytes = readFileSync(submissionPath);

  const manifestParsed = protocol.api.AppSubmissionBundleV2Schema.safeParse(
    JSON.parse(manifestRawBytes.toString("utf8")),
  );
  if (!manifestParsed.success) {
    throw new Error(`Bundle MANIFEST.json failed AppSubmissionBundleV2Schema: ${String(manifestParsed.error)}`);
  }
  const manifest = manifestParsed.data as {
    protocol_installed_tree_sha256: string;
    bundle_id: string;
    submission_digest: string;
    submission_sha256: string;
    app_revision: string;
    files: { path: string; sha256: string; bytes: number }[];
    assets: { file: string; path: string; sha256: string; bytes: number }[];
    source: { path: string; sha256: string; bytes: number };
    bundle_files: { role: string; path: string; sha256: string; bytes: number }[];
  };
  if (!manifestRawBytes.equals(Buffer.from(protocol.api.appSubmissionBundleV2ManifestText(manifest)))) {
    throw new Error("MANIFEST.json must match the canonical intake manifest bytes.");
  }
  if (manifest.protocol_installed_tree_sha256 !== protocol.installedTreeSha256) {
    throw new Error("Bundle protocol tree does not match the installed app-protocol archive.");
  }

  const submissionParsed = protocol.api.AppSubmissionV2Schema.safeParse(
    JSON.parse(submissionRawBytes.toString("utf8")),
  );
  if (!submissionParsed.success) {
    throw new Error(`Bundle submission.json failed AppSubmissionV2Schema: ${String(submissionParsed.error)}`);
  }
  const submission = submissionParsed.data as { declared_origin: string; app_revision: string } & Record<string, unknown>;

  const issues = protocol.api.appSubmissionBundleV2Issues(submission, manifest);
  if (issues.length > 0) {
    throw new Error(`Bundle MANIFEST.json disagrees with submission.json: ${issues[0]!.message}`);
  }

  const recomputedDigest = protocol.api.appSubmissionV2Digest(submission);
  const recomputedBundleId = protocol.api.appSubmissionBundleV2Id(manifest);
  const recomputedSubSha = sha256Hex(submissionRawBytes);

  if (recomputedDigest !== manifest.submission_digest) {
    throw new Error(`Bundle submission_digest mismatch: expected ${manifest.submission_digest}, got ${recomputedDigest}`);
  }
  if (recomputedBundleId !== manifest.bundle_id) {
    throw new Error(`Bundle bundle_id mismatch: expected ${manifest.bundle_id}, got ${recomputedBundleId}`);
  }
  if (recomputedSubSha !== manifest.submission_sha256) {
    throw new Error(`Bundle submission.json hash mismatch: expected ${manifest.submission_sha256}, got ${recomputedSubSha}`);
  }
  if (expected.bundleId && recomputedBundleId !== expected.bundleId) {
    throw new Error(`Bundle id ${recomputedBundleId} does not match expected ${expected.bundleId}`);
  }
  if (expected.submissionDigest && recomputedDigest !== expected.submissionDigest) {
    throw new Error(`Bundle submission_digest ${recomputedDigest} does not match expected ${expected.submissionDigest}`);
  }
  if (expected.origin && submission.declared_origin !== expected.origin) {
    throw new Error(`Bundle declared_origin ${submission.declared_origin} does not match expected ${expected.origin}`);
  }

  // Recompute EVERY file in bundle_files on disk AND verify no unexpected files or symlinks exist.
  const expectedFiles = new Map<string, { sha256: string; bytes: number }>();
  expectedFiles.set("MANIFEST.json", {
    sha256: sha256Hex(manifestRawBytes),
    bytes: manifestRawBytes.byteLength,
  });
  for (const entry of manifest.bundle_files) {
    expectedFiles.set(entry.path, { sha256: entry.sha256, bytes: entry.bytes });
  }

  const foundFiles = new Set<string>();
  function walkBundle(dir: string): void {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(root, full).split("\\").join("/");
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Bundle contains forbidden symlink: ${rel}`);
      }
      if (st.isDirectory()) {
        walkBundle(full);
      } else if (st.isFile()) {
        foundFiles.add(rel);
        const pin = expectedFiles.get(rel);
        if (!pin) {
          throw new Error(`Bundle contains unexpected file not listed in MANIFEST.json: ${rel}`);
        }
        const bytes = readFileSync(full);
        const actualSha = sha256Hex(bytes);
        if (bytes.byteLength !== pin.bytes || actualSha !== pin.sha256) {
          throw new Error(
            `Bundle file ${rel} digest/size mismatch (expected ${pin.sha256}/${pin.bytes}, got ${actualSha}/${bytes.byteLength})`,
          );
        }
      } else {
        throw new Error(`Bundle contains non-regular entry: ${rel}`);
      }
    }
  }
  walkBundle(root);

  for (const rel of expectedFiles.keys()) {
    if (!foundFiles.has(rel)) {
      throw new Error(`Bundle is missing expected file: ${rel}`);
    }
  }

  const sourceBytes = readFileSync(join(root, manifest.source.path));
  const declarationsSha256 = computeDeclarationsSha256(
    manifest.files,
    protocol.api.lookPackCanonicalJson,
  );
  // The schema alone does not bind the declared endpoints and surface to
  // the checked input files. Use the same assembler and routes as local L2.
  const declared = runStaticChecks({
    appDir: root,
    configuredOrigin: submission.declared_origin,
    appRevision: manifest.app_revision,
    transportMode: "bot_api",
    protocol,
  });
  if (declared.assembledSubmission?.submissionDigest !== recomputedDigest ||
      (submission.surface && !declared.surface?.routes.length) ||
      (declared.launch?.path ?? null) !== declared.assembledSubmission.endpoints?.launch_path ||
      declared.checks.some((check) => check.id === "S7" && check.status !== "pass")) {
    throw new Error("Bundle inputs or launch routes disagree with the vetted submission.");
  }

  return {
    bundleDir: root,
    bundleId: recomputedBundleId,
    submissionDigest: recomputedDigest,
    submissionSha256: recomputedSubSha,
    appRevision: manifest.app_revision,
    declarationsSha256,
    declaredOrigin: submission.declared_origin,
    sourceSha256: manifest.source.sha256,
    sourceBytes,
    routes: declared.surface?.routes ?? [],
    manifest: manifest as unknown as Record<string, unknown>,
    submission,
  };
}

/**
 * Minimal safe ustar/PAX reader that extracts ONLY regular files from an uncompressed tar archive
 * into `destDir`, refusing symlinks, device nodes, absolute paths, and `..` traversal.
 */
function extractUncompressedTarSafe(tarBytes: Buffer, destDir: string): void {
  const field = (header: Buffer, start: number, length: number): string =>
    header.subarray(start, start + length).toString("utf8").replace(/\0.*$/su, "");

  let paxPath: string | null = null;
  for (let offset = 0; offset + 512 <= tarBytes.length;) {
    const header = tarBytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = field(header, 345, 155);
    const nameField = field(header, 0, 100);
    const rawName = paxPath ?? (prefix ? `${prefix}/${nameField}` : nameField);
    paxPath = null;
    const type = field(header, 156, 1);
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tarBytes.length) {
      throw new Error("Malformed source.tar archive entry size.");
    }
    const content = tarBytes.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === "g" || type === "x") {
      // PAX global/extended header: parse `path` if present for next entry.
      if (type === "x") {
        const text = content.toString("utf8");
        for (const line of text.split("\n")) {
          const sp = line.indexOf(" ");
          if (sp > 0) {
            const kv = line.slice(sp + 1);
            if (kv.startsWith("path=")) {
              paxPath = kv.slice("path=".length);
            }
          }
        }
      }
      continue;
    }

    const cleaned = rawName.replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (!cleaned || cleaned === ".") continue;
    if (cleaned.startsWith("/") || cleaned.includes("\\") || cleaned.split("/").includes("..")) {
      throw new Error(`Refusing unsafe path in source.tar: ${rawName}`);
    }
    if (cleaned.toLowerCase().split("/").includes("node_modules")) {
      throw new Error("Refusing node_modules from source.tar; use the runner's preinstalled dependencies.");
    }

    if (type === "5") {
      mkdirSync(join(destDir, cleaned), { recursive: true });
      continue;
    }
    if (type !== "0" && type !== "") {
      throw new Error(`Refusing non-regular entry in source.tar: ${rawName} (type ${JSON.stringify(type)})`);
    }
    const outPath = join(destDir, cleaned);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, content);
  }
}

export async function runAttestLocalBundle(
  options: AttestLocalBundleOptions,
): Promise<AttestLocalBundleResult> {
  const bundleDir = resolve(options.bundleDir);
  const protocol = resolveTrustedAppProtocol({
    appDir: bundleDir,
    trustedProtocolPath: options.trustedProtocolPath,
    referencePath: options.protocolReferencePath,
  });

  const vetted = verifyVettedV2BundleDir(bundleDir, protocol, {
    bundleId: options.expectedBundleId,
    submissionDigest: options.expectedSubmissionDigest,
    origin: options.expectedOrigin,
  });

  const workDir = mkdtempSync(join(tmpdir(), "atum-attest-local-"));
  const unpackedDir = join(workDir, "app");
  mkdirSync(unpackedDir, { recursive: true });

  try {
    extractUncompressedTarSafe(vetted.sourceBytes, unpackedDir);

    const inputs = inspectAtumInputs(unpackedDir);
    if (inputs.violations.length ||
        computeDeclarationsSha256(inputs.files, protocol.api.lookPackCanonicalJson) !== vetted.declarationsSha256) {
      throw new Error("Unpacked source.tar inputs differ from the complete vetted declaration list.");
    }

    if (options.nodeModulesDir) {
      const installed = join(options.nodeModulesDir, "@atum-platform", "app-protocol");
      if (hashInstalledPackageTree(installed).treeSha256 !== protocol.installedTreeSha256) {
        throw new Error("Runner app-protocol dependency differs from the trusted installation.");
      }
      symlinkSync(resolve(options.nodeModulesDir), join(unpackedDir, "node_modules"), "dir");
    }

    const staticOut = runStaticChecks({
      appDir: unpackedDir,
      configuredOrigin: vetted.declaredOrigin,
      transportMode: "bot_api",
      appRevision: vetted.appRevision,
      protocol,
    });

    const issuer = "https://platform.attest.atum.test";
    const appId = "00000000-0000-4000-8000-000000000001";
    const appVersionId = "00000000-0000-4000-8000-000000000010";
    const priorAppVersionId = "00000000-0000-4000-8000-000000000009";
    const botId = "00000000-0000-4000-8000-000000000002";
    const botToken = `atum_ATTEST_${randomBytes(16).toString("hex")}`;
    const webhookSecret = `whsec_attest_${randomBytes(16).toString("hex")}`;
    const launchV1BearerToken = `atum_v1_attest_${randomBytes(16).toString("hex")}`;
    const lifecycleBearer = `lc_attest_${randomBytes(16).toString("hex")}`;
    const claimBearer = `claim_attest_${randomBytes(16).toString("hex")}`;
    const sessionTtlMs = options.sessionTtlMs ?? 2_000;

    const mock = await startMockAtumPlatform({
      protocol,
      botToken,
      launchV1BearerToken,
      claimBearer,
      issuer,
      activeVersionId: appVersionId,
    });

    const primaryUserId = 1303270313484364;
    const primaryBindingRevision = 3;
    const primaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
    const primaryAccountId = "acct_attest_primary";
    const primaryDisplayLabel = "Attest Linked User";
    const primaryProtectedMarker = `attest-note-${randomBytes(8).toString("hex")}`;

    const secondaryUserId = 1303270313484365;
    const secondaryBindingRevision = 1;
    const secondaryPairwiseSubject = `ps_${randomBytes(32).toString("base64url")}`;
    const secondaryAccountId = "acct_attest_secondary";
    const secondaryDisplayLabel = "Attest Secondary User";
    const secondaryProtectedMarker = `attest-secondary-${randomBytes(8).toString("hex")}`;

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

    const appPort = await allocateFreePort();
    const appBaseUrl = `http://127.0.0.1:${appPort}`;
    const serverEntry = existsSync(join(unpackedDir, "src", "server.ts"))
      ? join(unpackedDir, "src", "server.ts")
      : join(unpackedDir, "dist", "server.js");
    if (!existsSync(serverEntry)) {
      await mock.close();
      throw new Error(
        `local_conformance_unsupported: unpacked bundle has neither src/server.ts nor dist/server.js`,
      );
    }

    const probeEnv: Record<string, string> = {
      PORT: String(appPort),
      ATUM_APP_ORIGIN: vetted.declaredOrigin,
      ATUM_APP_REVISION: vetted.appRevision,
      ATUM_DECLARATIONS_SHA256: vetted.declarationsSha256,
      ATUM_ISSUER: issuer,
      ATUM_APP_ID: appId,
      ATUM_APP_VERSION_ID: appVersionId,
      ATUM_BOT_ID: botId,
      ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS: priorAppVersionId,
      ...(staticOut.endpointProfile === "account_linking"
        ? {
            ATUM_LIFECYCLE_BEARER: lifecycleBearer,
            ATUM_CLAIM_BEARER: claimBearer,
            ATUM_CLAIM_TRANSPORT_URL: mock.origin,
          }
        : {}),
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

    const stderrBuffer: string[] = [];
    const child = spawn(process.execPath, [serverEntry], {
      cwd: unpackedDir,
      env: probeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer) => stderrBuffer.push(chunk.toString("utf8")));

    try {
      await waitForHealth(appBaseUrl, child, stderrBuffer);
      const httpOut = await runHttpChecks({
        appBaseUrl,
        webhookSecret,
        lifecycleBearer: staticOut.endpointProfile === "account_linking" ? lifecycleBearer : undefined,
        lifecyclePath: staticOut.lifecyclePath,
        endpointProfile: staticOut.endpointProfile,
        allowLoopbackHttp: true,
        surface: staticOut.surface,
        launch: staticOut.launch,
        manage: staticOut.manage,
        inventoryRoutes: staticOut.inventoryRoutes,
        protocol,
        mock,
        context: {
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
        },
      });

      const allChecks = [...staticOut.checks, ...httpOut.checks];
      const ok = allChecks.every((c) => c.status === "pass" || c.status === "platform_side");
      const devkit = readRunningDevkitIdentity();
      const evidence: LocalAttestationEvidence = {
        profile: "atum.app-local-conformance/1",
        generated_at: new Date().toISOString(),
        ok,
        bundle_id: vetted.bundleId,
        submission_digest: vetted.submissionDigest,
        source_sha256: vetted.sourceSha256,
        app_revision: vetted.appRevision,
        declarations_sha256: vetted.declarationsSha256,
        accepted_origin: vetted.declaredOrigin,
        protocol_installed_tree_sha256: protocol.installedTreeSha256,
        devkit: { name: devkit.name, version: devkit.version, integrity: devkit.integrity },
        node_version: process.version,
        checks: allChecks.map((c) => ({ id: c.id, status: c.status, detail: c.summary })),
        mock_interactions: {
          launch_redeems: httpOut.mockInteractions.launchRedeems,
          launch_authorizes: httpOut.mockInteractions.launchAuthorizes,
          webhook_replies: httpOut.mockInteractions.webhookReplies,
        },
      };

      let evidencePath: string | null = null;
      let evidenceSha256: string | null = null;
      if (options.outPath) {
        const content = `${JSON.stringify(evidence, null, 2)}\n`;
        evidencePath = writeFileAtomicSafe(options.outPath, content);
        evidenceSha256 = sha256Hex(Buffer.from(content, "utf8"));
      }
      return {
        ok,
        exitCode: ok ? 0 : 1,
        evidence,
        evidencePath,
        evidenceSha256,
      };
    } finally {
      await stopChild(child);
      await mock.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * §2.13 Phase (b): Credential-free live probes of the deployed HTTPS origin against a vetted `/2` bundle.
 * Checks health `revision` + `declarations_sha256` parity before and after, surface route behavior,
 * authorize redirect origin, and rejection of unauthorized lifecycle & webhook requests.
 */
export async function runLiveProbes(options: LiveProbeOptions): Promise<LiveProbeResult> {
  const bundleDir = resolve(options.bundleDir);
  const protocol = resolveTrustedAppProtocol({
    appDir: bundleDir,
    trustedProtocolPath: options.trustedProtocolPath,
    referencePath: options.protocolReferencePath,
  });

  const vetted = verifyVettedV2BundleDir(bundleDir, protocol, {
    bundleId: options.expectedBundleId,
    submissionDigest: options.expectedSubmissionDigest,
  });

  const targetUrl = new URL(options.url.trim());
  const allowLoopback = options.allowLoopbackProbe === true && isExplicitLoopbackHost(targetUrl.hostname);
  if (targetUrl.protocol !== "https:" && !allowLoopback) {
    throw new Error(`Refusing live-probe: target URL must be HTTPS (got ${targetUrl.href}).`);
  }
  const targetOrigin = targetUrl.origin;
  if (!allowLoopback && targetOrigin !== vetted.declaredOrigin) {
    throw new Error(
      `Refusing live-probe: target origin ${targetOrigin} does not match bundle declared_origin ${vetted.declaredOrigin}.`,
    );
  }

  const checks: LiveProbeCheck[] = [];
  let observedRevision: string | null = null;
  let observedDeclarationsSha256: string | null = null;

  const probe = (
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      rejectRedirects?: boolean;
    } = {},
  ) =>
    guardedFetch(buildSameOriginUrl(targetOrigin, path), {
      method: init.method,
      headers: init.headers,
      body: init.body,
      rejectRedirects: init.rejectRedirects ?? false,
      allowLoopbackHttp: allowLoopback,
      expectedOrigin: targetOrigin,
      rejectUnauthorized: options.rejectUnauthorized,
      lookupImpl: options.lookupImpl,
      timeoutMs: options.timeoutMs ?? 10_000,
    });

  // 1. Pre-probe health parity (revision + declarations_sha256, no redirects)
  try {
    const preHealth = await probeLiveDeploymentHealth({
      baseUrl: targetOrigin,
      expectedRevision: vetted.appRevision,
      expectedDeclarationsSha256: vetted.declarationsSha256,
      waitMs: 0,
      allowLoopbackHttp: allowLoopback,
      rejectUnauthorized: options.rejectUnauthorized,
      lookupImpl: options.lookupImpl,
      timeoutMs: options.timeoutMs,
    });
    observedRevision = preHealth.revision;
    observedDeclarationsSha256 = preHealth.declarationsSha256;
    checks.push({
      name: "health_pre",
      passed: true,
      detail: `revision=${preHealth.revision} declarations_sha256=${preHealth.declarationsSha256}`,
    });
  } catch (error) {
    checks.push({
      name: "health_pre",
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // 2. Surface & launch probes
  const endpoints = vetted.submission.endpoints as {
    authorize_path: string | null;
    lifecycle_path: string | null;
    launch_path: string | null;
    return_paths: string[];
  };
  if (endpoints.launch_path) {
    try {
      const launchRes = await probe(`${endpoints.launch_path}?code=${randomBytes(32).toString("base64url")}`);
      const ok = [400, 401, 403, 410].includes(launchRes.status) && !launchRes.headers.get("set-cookie");
      checks.push({
        name: "launch_unknown_code",
        passed: ok,
        detail: ok
          ? `Unknown launch code rejected (HTTP ${launchRes.status})`
          : `Unknown launch code returned HTTP ${launchRes.status} or set cookie`,
      });
    } catch (error) {
      checks.push({
        name: "launch_unknown_code",
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (vetted.submission.surface) {
    for (const item of vetted.routes) {
      try {
        const res = await probe(item.path);
        const body = await res.text();
        if (!item.requires_session) {
          const ok = res.status === 200;
          checks.push({
            name: `route_${item.id}`,
            passed: ok,
            detail: `Public route ${item.path} returned HTTP ${res.status}`,
          });
        } else {
          const leaked =
            /data-atum-access=["']granted["']/iu.test(body) ||
            /data-atum-protected-content=["']true["']/iu.test(body) ||
            Boolean(res.headers.get("set-cookie"));
          const ok = !leaked && [401, 403].includes(res.status);
          checks.push({
            name: `route_${item.id}`,
            passed: ok,
            detail: ok
              ? `Unauthenticated ${item.path} safely refused/guest (HTTP ${res.status})`
              : `Unauthenticated ${item.path} leaked access or set cookie (HTTP ${res.status})`,
          });
        }
      } catch (error) {
        checks.push({
          name: `route_${item.id}`,
          passed: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } else {
    try {
      const res = await probe("/chat");
      checks.push({
        name: "route_chat",
        passed: res.status === 200,
        detail: `Public /chat returned HTTP ${res.status}`,
      });
    } catch (error) {
      checks.push({
        name: "route_chat",
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 3. Authorize path redirect policy: if 3xx, Location origin must equal targetOrigin (not followed)
  if (endpoints.authorize_path) {
    try {
      const authRes = await probe(endpoints.authorize_path);
      let ok = [200, 401, 403].includes(authRes.status);
      let detail = `Authorize path ${endpoints.authorize_path} returned HTTP ${authRes.status}`;
      if (authRes.status >= 300 && authRes.status < 400) {
        const loc = authRes.headers.get("location");
        if (!loc) {
          ok = false;
          detail = `Authorize redirect HTTP ${authRes.status} missing Location header`;
        } else {
          const parsedLoc = new URL(loc, targetOrigin);
          if (parsedLoc.origin !== targetOrigin || parsedLoc.username || parsedLoc.password) {
            ok = false;
            detail = `Authorize redirect escaped accepted origin: ${parsedLoc.origin} !== ${targetOrigin}`;
          } else {
            ok = true;
            detail = `Authorize redirect stayed on accepted origin (${parsedLoc.pathname})`;
          }
        }
      }
      checks.push({ name: "authorize_redirect_origin", passed: ok, detail });
    } catch (error) {
      checks.push({
        name: "authorize_redirect_origin",
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 4. Unauthorized lifecycle calls (no bearer, random bearer + run-generated signed envelope, malformed body)
  if (endpoints.lifecycle_path) {
    const ephemeralPair = generateKeyPairSync("ed25519");
    const eventId = randomUUID();
    const now = new Date();
    const payload = {
      profile: "atum.app-lifecycle/2",
      issuer: "https://probe.atum.example",
      audience: vetted.declaredOrigin,
      purpose: "app_lifecycle",
      operation: "link.unlinked",
      app_id: "00000000-0000-4000-8000-000000000001",
      app_version_id: "00000000-0000-4000-8000-000000000010",
      protocol_version: 0,
      key_id: "untrusted-probe-key",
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
          pairwise_subject: `ps_${randomBytes(32).toString("base64url")}`,
          external_account_ref_hash: randomBytes(32).toString("base64url"),
          link_epoch: 1,
          reason: "member_disconnected",
          assertions_revoked_at: now.toISOString(),
          data_disposition: "app_retains",
        },
      },
    };
    const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const signingInput = protocol.api.lifecycleV2SigningInput!(payloadBytes);
    const signedEnvelope = {
      profile: "atum.app-lifecycle/2",
      event_id: eventId,
      key_id: "untrusted-probe-key",
      signature: sign(null, signingInput, ephemeralPair.privateKey).toString("base64url"),
      payload_base64url: payloadBytes.toString("base64url"),
    };

    const lcCases: readonly { name: string; headers: Record<string, string>; body: string }[] = [
      {
        name: "lifecycle_no_bearer",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(signedEnvelope),
      },
      {
        name: "lifecycle_random_bearer_untrusted_key",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${randomBytes(24).toString("base64url")}`,
        },
        body: JSON.stringify(signedEnvelope),
      },
      {
        name: "lifecycle_malformed_body",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${randomBytes(24).toString("base64url")}`,
        },
        body: "{malformed",
      },
    ];
    for (const c of lcCases) {
      try {
        const res = await probe(endpoints.lifecycle_path, {
          method: "POST",
          headers: c.headers,
          body: c.body,
        });
        const ok = res.status === 401 || res.status === 403 ||
          (c.name === "lifecycle_malformed_body" && res.status === 400);
        checks.push({
          name: c.name,
          passed: ok,
          detail: ok
            ? `Unauthorized lifecycle call rejected (HTTP ${res.status})`
            : `Unauthorized lifecycle call returned unexpected HTTP ${res.status}`,
        });
      } catch (error) {
        checks.push({
          name: c.name,
          passed: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // 5. Webhook wrong secret rejected
  try {
    const whRes = await probe("/atum/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": `wrong_${randomBytes(12).toString("hex")}`,
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    const ok = whRes.status === 401 || whRes.status === 403;
    checks.push({
      name: "webhook_wrong_secret",
      passed: ok,
      detail: ok
        ? `Wrong webhook secret rejected (HTTP ${whRes.status})`
        : `Wrong webhook secret returned unexpected HTTP ${whRes.status}`,
    });
  } catch (error) {
    checks.push({
      name: "webhook_wrong_secret",
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // 6. Post-probe health parity (before-and-after rule)
  try {
    const postHealth = await probeLiveDeploymentHealth({
      baseUrl: targetOrigin,
      expectedRevision: vetted.appRevision,
      expectedDeclarationsSha256: vetted.declarationsSha256,
      waitMs: 0,
      allowLoopbackHttp: allowLoopback,
      rejectUnauthorized: options.rejectUnauthorized,
      lookupImpl: options.lookupImpl,
      timeoutMs: options.timeoutMs,
    });
    const ok =
      postHealth.revision === observedRevision &&
      postHealth.declarationsSha256 === observedDeclarationsSha256;
    checks.push({
      name: "health_post",
      passed: ok,
      detail: ok
        ? `Post-probe health matched pre-probe revision and declarations_sha256`
        : `Post-probe health drifted from pre-probe state`,
    });
  } catch (error) {
    checks.push({
      name: "health_post",
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const ok = checks.every((c) => c.passed);
  const devkit = readRunningDevkitIdentity();
  const evidence: LiveProbeEvidence = {
    profile: "atum.app-live-probes/1",
    generated_at: new Date().toISOString(),
    ok,
    target_origin: targetOrigin,
    bundle_id: vetted.bundleId,
    submission_digest: vetted.submissionDigest,
    source_sha256: vetted.sourceSha256,
    expected_revision: vetted.appRevision,
    observed_revision: observedRevision,
    expected_declarations_sha256: vetted.declarationsSha256,
    observed_declarations_sha256: observedDeclarationsSha256,
    protocol_installed_tree_sha256: protocol.installedTreeSha256,
    devkit: { name: devkit.name, version: devkit.version, integrity: devkit.integrity },
    checks,
  };

  let evidencePath: string | null = null;
  let evidenceSha256: string | null = null;
  if (options.outPath) {
    const content = `${JSON.stringify(evidence, null, 2)}\n`;
    evidencePath = writeFileAtomicSafe(options.outPath, content);
    evidenceSha256 = sha256Hex(Buffer.from(content, "utf8"));
  }

  return {
    ok,
    exitCode: ok ? 0 : 1,
    evidence,
    evidencePath,
    evidenceSha256,
  };
}

export async function runVerify(options: VerifyOptions): Promise<VerifyRunResult> {
  const appDir = resolve(options.appDir);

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
      throw new Error("Refusing --attest: explicit --runner <operator-or-ci-url> is required.");
    }
    validatedAttestRunner = options.runnerIdentity.trim();
  }

  const protocol = options.attest
    ? resolveTrustedAppProtocol({
        appDir,
        trustedProtocolPath: options.trustedProtocolPath,
        referencePath: options.protocolReferencePath,
      })
    : resolveAppProtocol(appDir);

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
  const priorVersions = (
    mergedEnv.ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS || "00000000-0000-4000-8000-000000000009"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const priorAppVersionId = priorVersions[0] ?? "00000000-0000-4000-8000-000000000009";
  const botId = mergedEnv.ATUM_BOT_ID || "00000000-0000-4000-8000-000000000002";
  const botToken =
    fileEnv.ATUM_BOT_TOKEN ||
    "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000";
  // An explicit --url must not receive credentials inherited from the operator.
  const webhookSecret = fileEnv.ATUM_WEBHOOK_SECRET || "whsec_synthetic_devkit_test_secret_0001";
  const launchV1BearerToken =
    fileEnv.ATUM_LAUNCH_V1_BEARER_TOKEN || "atum_v1_synthetic_launch_bearer_0001";
  const lifecycleBearer = fileEnv.ATUM_LIFECYCLE_BEARER || "lc_synthetic_devkit_test_bearer_0001";
  const claimBearer = fileEnv.ATUM_CLAIM_BEARER || "claim_synthetic_devkit_test_bearer_0001";
  const sessionTtlMs = options.sessionTtlMs ?? 2_000;

  const staticOut = runStaticChecks({
    appDir,
    configuredOrigin,
    openRouteId,
    transportMode,
    appRevision: preSnapshot.git.commit,
    protocol,
  });

  const mock = await startMockAtumPlatform({
    protocol,
    botToken,
    launchV1BearerToken,
    claimBearer,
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

  const isLinking = staticOut.endpointProfile === "account_linking";
  const probeEnv: Record<string, string> = {
    ATUM_APP_ORIGIN: configuredOrigin ?? staticOut.declaredOrigin ?? staticOut.surface?.declared_origin ?? "",
    ATUM_ISSUER: issuer,
    ATUM_APP_ID: appId,
    ATUM_APP_VERSION_ID: appVersionId,
    ATUM_BOT_ID: botId,
    ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS: priorVersions.join(","),
    ...(isLinking
      ? {
          ATUM_LIFECYCLE_BEARER: lifecycleBearer,
          ATUM_CLAIM_BEARER: claimBearer,
          ATUM_CLAIM_TRANSPORT_URL: mock.origin,
        }
      : {}),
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
      appBaseUrl = validatedAttestUrl!;
      const attestUrl = new URL(appBaseUrl);
      const waitMs = options.waitReadyMs ?? (options.probeConfigOut ? 15_000 : 1_500);
      const preHealth = await probeLiveDeploymentHealth({
        baseUrl: appBaseUrl,
        expectedRevision: validatedAttestRevision!,
        waitMs,
        allowLoopbackHttp: isExplicitLoopbackHost(attestUrl.hostname),
      });
      verifiedLiveRevision = preHealth.revision;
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
          ATUM_STORE_PATH: "",
          ATUM_LIFECYCLE_BEARER: isLinking ? lifecycleBearer : undefined,
          ATUM_CLAIM_BEARER: isLinking ? claimBearer : undefined,
          ATUM_LIFECYCLE_PRIOR_BEARERS: "",
          ATUM_DEVELOPER_TOKEN: undefined,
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
      lifecycleBearer: isLinking ? lifecycleBearer : undefined,
      legacyLifecycle: staticOut.submissionVersion === 1 && !fileEnv.ATUM_LIFECYCLE_BEARER,
      lifecyclePath: staticOut.lifecyclePath,
      endpointProfile: staticOut.endpointProfile,
      surface: staticOut.surface,
      launch: staticOut.launch,
      manage: staticOut.manage,
      inventoryRoutes: staticOut.inventoryRoutes,
      protocol,
      mock,
      context: httpContext,
    });

    if (options.attest) {
      const attestUrl = new URL(appBaseUrl);
      const postHealth = await probeLiveDeploymentHealth({
        baseUrl: appBaseUrl,
        expectedRevision: validatedAttestRevision!,
        waitMs: 0,
        allowLoopbackHttp: isExplicitLoopbackHost(attestUrl.hostname),
      });
      if (postHealth.revision !== verifiedLiveRevision) {
        throw new Error(
          `Refusing --attest: deployed target revision changed during verification (before: ${JSON.stringify(verifiedLiveRevision)}, after: ${JSON.stringify(postHealth.revision)}).`,
        );
      }
    }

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
        chipRefreshSubscribed: httpOut.chipRefreshSubscribed,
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
  // H9 is left out of the report for an app that does not subscribe; say so instead of showing nothing.
  if (report.checks.some((c) => c.id === "H8") && !report.checks.some((c) => c.id === "H9")) {
    lines.push("  H9 skipped: app does not subscribe to chip_refresh");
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
