import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex } from "./bootstrap.js";
import { buildSameOriginUrl, guardedFetch, isExplicitLoopbackHost } from "./net/guarded-fetch.js";
import { resolveAppProtocol, type ResolvedProtocolInfo } from "./protocol.js";
import { verifyVettedV2BundleDir } from "./verify.js";

export const DEFAULT_INTAKE_ENDPOINT = "https://api.atumplatform.com";

export interface IntakeCommonOptions {
  readonly appDir?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly token?: string | undefined;
  readonly protocol?: ResolvedProtocolInfo | undefined;
}

export interface SubmitOptions extends IntakeCommonOptions {
  readonly bundleDir?: string | undefined;
  readonly resume?: boolean | undefined;
  readonly predecessorVersionId?: string | undefined;
  readonly supersedesSubmissionId?: string | undefined;
}

export interface SubmitResult {
  readonly submission: Record<string, unknown>;
  readonly uploadedHashes: readonly string[];
  readonly skippedHashes: readonly string[];
  readonly resumed: boolean;
}

export interface VerifyDomainOptions extends IntakeCommonOptions {
  readonly submissionId: string;
  readonly reissue?: boolean | undefined;
}

export interface VerifyDomainResult {
  readonly submission: Record<string, unknown>;
  readonly challenge: { readonly path: string; readonly token: string; readonly expires_at: string } | null;
}

export interface StatusOptions extends IntakeCommonOptions {
  readonly submissionId?: string | undefined;
}

export interface StatusResult {
  readonly submission?: Record<string, unknown> | undefined;
  readonly submissions?: readonly Record<string, unknown>[] | undefined;
}

function resolveIntakeConfig(options: IntakeCommonOptions): {
  readonly endpointOrigin: string;
  readonly allowLoopback: boolean;
  readonly token: string;
  readonly protocol: ResolvedProtocolInfo;
} {
  const token = (options.token ?? process.env.ATUM_DEVELOPER_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "Missing developer token. Set ATUM_DEVELOPER_TOKEN (or pass --token) before calling intake commands.",
    );
  }
  const rawEndpoint = (options.endpoint ?? process.env.ATUM_INTAKE_URL ?? DEFAULT_INTAKE_ENDPOINT)
    .trim()
    .replace(/\/+$/u, "");
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new Error(`Invalid intake endpoint URL: ${rawEndpoint}`);
  }
  const allowLoopback = isExplicitLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && allowLoopback)) {
    throw new Error(`Intake endpoint must use HTTPS (got ${parsed.href}).`);
  }

  const protocol = options.protocol ?? resolveAppProtocol(resolve(options.appDir ?? process.cwd()));
  if (!protocol.supportsV2Submission) {
    throw new Error("Intake commands require @atum-platform/app-protocol >= 0.3.0.");
  }

  return {
    endpointOrigin: parsed.origin,
    allowLoopback,
    token,
    protocol,
  };
}

function parseErrorMessage(
  protocol: ResolvedProtocolInfo,
  status: number,
  rawText: string,
): string {
  try {
    const json = JSON.parse(rawText);
    const parsed = protocol.api.AppIntakeErrorSchema?.safeParse(json);
    if (parsed?.success) {
      const err = parsed.data as {
        error: string;
        request_id: string;
        issues?: { path: string; message: string }[];
        missing?: { path: string }[];
        retry_after_seconds?: number;
      };
      const parts = [`HTTP ${status} ${err.error} (request_id=${err.request_id})`];
      if (err.issues?.length) {
        parts.push(err.issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; "));
      }
      if (err.missing?.length) {
        parts.push(`missing: ${err.missing.map((m) => m.path).join(", ")}`);
      }
      if (err.retry_after_seconds !== undefined) {
        parts.push(`retry_after_seconds=${err.retry_after_seconds}`);
      }
      return parts.join(" — ");
    }
  } catch {
    // fall through
  }
  return `HTTP ${status}: ${rawText.slice(0, 256)}`;
}

async function intakeRequest(
  cfg: {
    readonly endpointOrigin: string;
    readonly allowLoopback: boolean;
    readonly token: string;
    readonly protocol: ResolvedProtocolInfo;
  },
  method: string,
  path: string,
  body?: string | Buffer,
  contentType = "application/json",
): Promise<{ readonly status: number; readonly json: unknown }> {
  const url = buildSameOriginUrl(cfg.endpointOrigin, path);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = contentType;
  }
  const res = await guardedFetch(url, {
    method,
    headers,
    body,
    allowLoopbackHttp: cfg.allowLoopback,
    expectedOrigin: cfg.endpointOrigin,
    rejectRedirects: true,
    timeoutMs: 10_000,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Intake ${method} ${path} failed: ${parseErrorMessage(cfg.protocol, res.status, text)}`);
  }
  return { status: res.status, json: text.length > 0 ? JSON.parse(text) : {} };
}

/**
 * `atum-app submit [--resume] [--predecessor-version <id>] [--supersedes-submission <id>]`
 * Validates the local `/2` handoff bundle, begins or resumes the intake submission,
 * uploads only files whose `storage_state` is `expected` or `missing`, and completes upload.
 */
export async function runSubmit(options: SubmitOptions = {}): Promise<SubmitResult> {
  const appDir = resolve(options.appDir ?? process.cwd());
  const cfg = resolveIntakeConfig({ ...options, appDir });
  const bundleDir = options.bundleDir ? resolve(options.bundleDir) : join(appDir, "atum", "submission");

  const vetted = verifyVettedV2BundleDir(bundleDir, cfg.protocol);

  const beginBody = {
    submission: vetted.submission,
    manifest: vetted.manifest,
    ...(options.predecessorVersionId !== undefined
      ? { predecessor_version_id: options.predecessorVersionId }
      : {}),
    ...(options.supersedesSubmissionId !== undefined
      ? { supersedes_submission_id: options.supersedesSubmissionId }
      : {}),
  };

  // Validate envelope locally before sending on the wire.
  cfg.protocol.api.AppIntakeBeginRequestSchema!.parse(beginBody);

  type SubmissionResponse = {
    submission: {
      id: string;
      state: string;
      files: { path: string; sha256: string; bytes: number; storage_state: "expected" | "stored" | "missing" }[];
    } & Record<string, unknown>;
  };
  let submission: SubmissionResponse["submission"];
  let resumed = Boolean(options.resume);
  if (options.resume) {
    // A resume must not create a new submission or reserve a fresh budget.
    const status = await runStatus({ ...options, submissionId: undefined, protocol: cfg.protocol });
    const open = status.submissions?.find((row) => row.bundle_id === vetted.bundleId &&
      ["uploading", "received", "awaiting_domain_proof", "pending_review"].includes(String(row.state)));
    if (!open) throw new Error("No open submission matches this bundle for --resume.");
    submission = open as SubmissionResponse["submission"];
  } else {
    const beginRes = await intakeRequest(cfg, "POST", "/api/apps/v1/submissions", JSON.stringify(beginBody));
    submission = (cfg.protocol.api.AppIntakeSubmissionResponseSchema!.parse(beginRes.json) as SubmissionResponse).submission;
    resumed = beginRes.status === 200;
  }
  if (submission.bundle_id !== vetted.bundleId || submission.submission_digest !== vetted.submissionDigest ||
      (options.predecessorVersionId !== undefined && submission.predecessor_version_id !== options.predecessorVersionId) ||
      (options.supersedesSubmissionId !== undefined && submission.supersedes_submission_id !== options.supersedesSubmissionId)) {
    throw new Error("Intake submission does not match the requested bundle or frozen update identifiers.");
  }

  const uploadedHashes: string[] = [];
  const skippedHashes: string[] = [];

  if (submission.state === "uploading") {
    const expected = new Map(cfg.protocol.api.appSubmissionBundleV2ExpectedFiles!(vetted.manifest)
      .map((entry) => [entry.path, entry]));
    const neededByHash = new Map<string, string>();
    const alreadyStoredHashes = new Set<string>();

    for (const file of submission.files) {
      const pin = expected.get(file.path);
      if (!pin || pin.sha256 !== file.sha256 || pin.bytes !== file.bytes) {
        throw new Error(`Intake file differs from the vetted bundle: ${file.path}`);
      }
      expected.delete(file.path);
      if (file.storage_state === "stored") {
        alreadyStoredHashes.add(file.sha256);
      } else if (!neededByHash.has(file.sha256)) {
        neededByHash.set(file.sha256, file.path);
      }
    }
    if (expected.size) throw new Error("Intake omitted required bundle files.");

    for (const hash of alreadyStoredHashes) {
      if (!neededByHash.has(hash)) {
        skippedHashes.push(hash);
      }
    }

    for (const [sha, relPath] of neededByHash.entries()) {
      const fileBytes = readFileSync(join(bundleDir, relPath));
      if (sha256Hex(fileBytes) !== sha) throw new Error(`Bundle file changed before upload: ${relPath}`);
      const putRes = await intakeRequest(
        cfg,
        "PUT",
        `/api/apps/v1/submissions/${submission.id}/files/${sha}`,
        fileBytes,
        "application/octet-stream",
      );
      const parsedPut = cfg.protocol.api.AppIntakeFileStoredResponseSchema!.parse(putRes.json) as {
        submission: typeof submission;
      };
      submission = parsedPut.submission;
      uploadedHashes.push(sha);
    }

    const completeRes = await intakeRequest(
      cfg,
      "POST",
      `/api/apps/v1/submissions/${submission.id}/complete`,
      JSON.stringify({}),
    );
    const parsedComplete = cfg.protocol.api.AppIntakeSubmissionResponseSchema!.parse(completeRes.json) as {
      submission: typeof submission;
    };
    submission = parsedComplete.submission;
  }

  return {
    submission,
    uploadedHashes,
    skippedHashes,
    resumed,
  };
}

/**
 * `atum-app verify-domain <id> [--reissue]`
 */
export async function runVerifyDomain(options: VerifyDomainOptions): Promise<VerifyDomainResult> {
  const cfg = resolveIntakeConfig(options);
  const id = options.submissionId.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) {
    throw new Error(`Invalid submission id: ${JSON.stringify(id)}`);
  }
  const reqBody = options.reissue ? { reissue: true } : {};
  const res = await intakeRequest(
    cfg,
    "POST",
    `/api/apps/v1/submissions/${id}/verify-domain`,
    JSON.stringify(reqBody),
  );
  const parsed = cfg.protocol.api.AppIntakeVerifyDomainResponseSchema!.parse(res.json) as VerifyDomainResult;
  return parsed;
}

/**
 * `atum-app status [id]`
 */
export async function runStatus(options: StatusOptions = {}): Promise<StatusResult> {
  const cfg = resolveIntakeConfig(options);
  const id = options.submissionId?.trim();
  if (id) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) {
      throw new Error(`Invalid submission id: ${JSON.stringify(id)}`);
    }
    const res = await intakeRequest(cfg, "GET", `/api/apps/v1/submissions/${id}`);
    const parsed = cfg.protocol.api.AppIntakeSubmissionResponseSchema!.parse(res.json) as {
      submission: Record<string, unknown>;
    };
    return { submission: parsed.submission };
  }
  const res = await intakeRequest(cfg, "GET", "/api/apps/v1/submissions");
  const parsed = cfg.protocol.api.AppIntakeSubmissionListResponseSchema!.parse(res.json) as {
    submissions: Record<string, unknown>[];
  };
  return { submissions: parsed.submissions };
}
