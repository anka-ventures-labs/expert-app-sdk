import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { AppPublicUrlSchema } from "./app-about.js";
import { isCanonicalAppLaunchOrigin } from "./app-launch-wire.js";
import { AppSubmissionLookSchema } from "./app-submission.js";
import { AppSurfaceDeclarationSchema, appSurfaceGlyphIssues } from "./app-surface.js";
import { LOOK_PACK_LIMITS, lookPackCanonicalJson } from "./look-pack.js";
import { utf16Max } from "./utf16.js";

// `atum.app-submission/2`: the self-serve submission document, its bundle
// manifest and the developer intake wire. Strictly additive: `/1`
// (`app-submission.ts`) is unchanged and keeps its own exports and vectors.

export const APP_SUBMISSION_V2_PROFILE = "atum.app-submission/2" as const;
export const APP_SUBMISSION_BUNDLE_V2_PROFILE = "atum.app-submission-bundle/2" as const;

/** Memory categories an app may ask for. A request is never a grant. */
export const APP_SUBMISSION_V2_MEMORY_CATEGORIES = [
  "career", "life_event", "preference", "relationship", "concern", "fact", "health", "spiritual",
] as const;

export const APP_SUBMISSION_V2_LIMITS = Object.freeze({
  returnPaths: 4,
  capabilities: 32,
  memoryCategories: 16,
  inputFiles: 128,
  /** One icon plus every look asset. */
  assets: LOOK_PACK_LIMITS.assets + 1,
  /** All bundle files together. */
  bundleBytes: 8 * 1024 * 1024,
  sourceBytes: 4 * 1024 * 1024,
} as const);

/** Fixed bundle paths. `MANIFEST.json` is never listed inside itself. */
export const APP_SUBMISSION_BUNDLE_V2_PATHS = Object.freeze({
  manifest: "MANIFEST.json",
  submission: "submission.json",
  report: "conformance-report.json",
  source: "source.tar",
} as const);

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const uuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const appRevisionSchema = z.string().regex(/^[0-9a-f]{40}$/u);
const semverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u);
const utcMillisSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine((value) => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
  }, "must be a valid UTC millisecond timestamp");

const declaredOriginSchema = z.string()
  .refine((value) => isCanonicalAppLaunchOrigin(value) && !value.endsWith("/"), "declared_origin must be a canonical HTTPS origin without trailing slash");

// Never a transform: the parsed value is the submitted value, so the digest and
// the file hash describe the same text.
const copySchema = (maximum: number) => z.string().min(1).check(utf16Max(maximum)).refine(
  (value) => value.trim().length > 0 && value === value.trim()
    && value === value.normalize("NFC") && !/[\x00-\x1f\x7f]/u.test(value),
  "must be non-blank NFC text with no surrounding whitespace or control characters",
);
const bilingualSchema = (maximum: number) => z.object({ vi: copySchema(maximum), en: copySchema(maximum) }).strict();

/** One portable file name: ASCII, no separator, never `.` or `..`. */
const fileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
/** A portable relative bundle path. Every segment starts with a letter or digit, so it cannot traverse. */
const bundlePathSchema = z.string().check(utf16Max(255))
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u);

const endpointPathSchema = z.string().regex(/^\/[A-Za-z0-9._~/-]{0,254}$/u);

/**
 * The absolute URL of a submitted endpoint path, or `null` when the path does
 * not stay on `declaredOrigin` exactly as written (host switch, dot segments).
 */
export function resolveAppSubmissionV2Endpoint(declaredOrigin: string, path: string): string | null {
  if (!declaredOriginSchema.safeParse(declaredOrigin).success || !endpointPathSchema.safeParse(path).success) return null;
  let url: URL;
  try { url = new URL(path, declaredOrigin); } catch { return null; }
  if (url.origin !== declaredOrigin || url.pathname !== path || url.search !== "" || url.hash !== "") return null;
  return url.href;
}

const identitySchema = z.object({
  // No hyphen: the slug is also the `<slug>_bot` handle.
  requested_slug: z.string().regex(/^[a-z][a-z0-9]{1,31}$/u),
  name: copySchema(120),
  name_i18n: bilingualSchema(120),
  subtitle: bilingualSchema(1000).nullable(),
  description: bilingualSchema(1000).nullable(),
  accent: z.string().regex(/^#[0-9A-Fa-f]{6}$/u).nullable(),
  icon: z.object({
    file: fileNameSchema,
    sha256: sha256HexSchema,
    bytes: z.number().int().positive().max(APP_SUBMISSION_V2_LIMITS.bundleBytes),
  }).strict(),
}).strict();

const legalSchema = z.object({
  terms_url: AppPublicUrlSchema,
  privacy_url: AppPublicUrlSchema,
  support_url: AppPublicUrlSchema.optional(),
}).strict();

const endpointsSchema = z.object({
  authorize_path: endpointPathSchema.nullable(),
  lifecycle_path: endpointPathSchema.nullable(),
  launch_path: endpointPathSchema.nullable(),
  return_paths: z.array(endpointPathSchema).max(APP_SUBMISSION_V2_LIMITS.returnPaths),
}).strict();

const requestsSchema = z.object({
  capabilities: z.array(
    z.string().min(3).check(utf16Max(100)).regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/u),
  ).max(APP_SUBMISSION_V2_LIMITS.capabilities),
  memory_categories: z.array(z.enum(APP_SUBMISSION_V2_MEMORY_CATEGORIES)).max(APP_SUBMISSION_V2_LIMITS.memoryCategories),
}).strict();

// The frozen surface and look schemas call new URL even on strings that
// failed an earlier check. Keep malformed URLs on the /2 validation path.
function sectionWithUrls<T>(schema: z.ZodType<T>) {
  return z.transform((value, ctx): T => {
    try {
      const result = schema.safeParse(value);
      if (result.success) return result.data;
      for (const issue of result.error.issues) ctx.addIssue({ ...issue });
    } catch (error) {
      if (!(error instanceof TypeError) || !/invalid URL/i.test(error.message)) throw error;
      ctx.addIssue({ code: "custom", message: "invalid URL" });
    }
    return z.NEVER;
  });
}

/**
 * Strict `atum.app-submission/2`. Everything here is a developer's proposal.
 * No key exists for an app id, version id, digest, tier, roster state, grant,
 * history, intake profile or ordinary profile, so each of those fails the parse.
 *
 * `endpoints` has exactly two shapes. Account-linking: `authorize_path`,
 * `lifecycle_path` and at least one return path. Chat-only: both null and no
 * return path. Nothing between them parses.
 */
export const AppSubmissionV2Schema = z.object({
  profile: z.literal(APP_SUBMISSION_V2_PROFILE),
  declared_origin: declaredOriginSchema,
  app_revision: appRevisionSchema,
  identity: identitySchema,
  legal: legalSchema,
  endpoints: endpointsSchema,
  transport: z.literal("bot_api"),
  surface: sectionWithUrls(AppSurfaceDeclarationSchema).nullable(),
  requests: requestsSchema,
  look: sectionWithUrls(AppSubmissionLookSchema).optional(),
}).strict().superRefine((submission, ctx) => {
  const { endpoints, surface, requests, look, identity } = submission;

  const paths: Array<[Array<string | number>, string | null]> = [
    [["endpoints", "authorize_path"], endpoints.authorize_path],
    [["endpoints", "lifecycle_path"], endpoints.lifecycle_path],
    [["endpoints", "launch_path"], endpoints.launch_path],
    ...endpoints.return_paths.map((path, index): [Array<string | number>, string] => [["endpoints", "return_paths", index], path]),
  ];
  for (const [path, value] of paths) {
    if (value !== null && resolveAppSubmissionV2Endpoint(submission.declared_origin, value) === null) {
      ctx.addIssue({ code: "custom", path, message: "endpoint path must resolve to itself on declared_origin" });
    }
  }
  if (new Set(endpoints.return_paths).size !== endpoints.return_paths.length) {
    ctx.addIssue({ code: "custom", path: ["endpoints", "return_paths"], message: "return_paths must be unique" });
  }
  const accountLinking = endpoints.authorize_path !== null && endpoints.lifecycle_path !== null
    && endpoints.return_paths.length >= 1;
  const chatOnly = endpoints.authorize_path === null && endpoints.lifecycle_path === null
    && endpoints.return_paths.length === 0;
  if (!accountLinking && !chatOnly) {
    ctx.addIssue({
      code: "custom",
      path: ["endpoints"],
      message: "endpoints must be account-linking (authorize_path, lifecycle_path and a return path) or chat-only (none of them)",
    });
  }

  if (surface) {
    for (const issue of appSurfaceGlyphIssues(surface)) {
      ctx.addIssue({
        code: "custom",
        path: ["surface"],
        message: `${issue.path} "${issue.name}" is ${issue.issue === "unknown_glyph"
          ? "not in the shared glyph vocabulary" : "excluded from the iOS binary for App Review"}`,
      });
    }
  }

  for (const field of ["capabilities", "memory_categories"] as const) {
    if (new Set<string>(requests[field]).size !== requests[field].length) {
      ctx.addIssue({ code: "custom", path: ["requests", field], message: `${field} must be unique` });
    }
  }

  look?.assets.forEach((asset, index) => {
    if (!fileNameSchema.safeParse(asset.file).success) {
      ctx.addIssue({ code: "custom", path: ["look", "assets", index, "file"], message: "look asset file must be a portable file name" });
    }
    if (asset.file === identity.icon.file
      && (asset.sha256 !== identity.icon.sha256 || asset.bytes !== identity.icon.bytes)) {
      ctx.addIssue({ code: "custom", path: ["look", "assets", index], message: "a look asset sharing the icon's file name must be the same file" });
    }
  });
});

export type AppSubmissionV2 = z.infer<typeof AppSubmissionV2Schema>;

/** Which of the two endpoint shapes a validated submission declares. */
export function appSubmissionV2EndpointProfile(submission: AppSubmissionV2): "account_linking" | "chat_only" {
  return submission.endpoints.authorize_path === null ? "chat_only" : "account_linking";
}

function sha256Text(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

/** Canonical SHA-256 digest of a validated `atum.app-submission/2` document (the `/1` construction). */
export function appSubmissionV2Digest(submission: AppSubmissionV2): string {
  return sha256Text(lookPackCanonicalJson(AppSubmissionV2Schema.parse(submission)));
}

/** Exact UTF-8 contents of /2 submission.json. Only the file hash includes the LF. */
export function appSubmissionV2FileText(submission: AppSubmissionV2): string {
  return `${lookPackCanonicalJson(AppSubmissionV2Schema.parse(submission))}\n`;
}

const fileBytesSchema = z.number().int().nonnegative().max(APP_SUBMISSION_V2_LIMITS.bundleBytes)
  .refine(value => !Object.is(value, -0), "negative zero is not canonical");

const bundleFileHashSchema = z.object({
  path: bundlePathSchema,
  sha256: sha256HexSchema,
  bytes: fileBytesSchema,
}).strict();

const bundleAssetSchema = z.object({
  file: fileNameSchema,
  path: bundlePathSchema,
  sha256: sha256HexSchema,
  bytes: z.number().int().positive().max(APP_SUBMISSION_V2_LIMITS.bundleBytes),
}).strict();

const bundleSourceSchema = z.object({
  path: z.literal(APP_SUBMISSION_BUNDLE_V2_PATHS.source),
  sha256: sha256HexSchema,
  bytes: z.number().int().positive().max(APP_SUBMISSION_V2_LIMITS.sourceBytes),
}).strict();

export const AppSubmissionBundleV2FileRoleSchema = z.enum(["manifest", "submission", "report", "input", "asset", "source"]);

/** One file of a bundle. `manifest` never appears inside the manifest itself. */
export const AppSubmissionBundleV2FileSchema = z.object({
  role: AppSubmissionBundleV2FileRoleSchema,
  path: bundlePathSchema,
  sha256: sha256HexSchema,
  bytes: fileBytesSchema,
}).strict();

export type AppSubmissionBundleV2File = z.infer<typeof AppSubmissionBundleV2FileSchema>;

type BundleIdentity = {
  submission_digest: string;
  submission_sha256: string;
  app_revision: string;
  files: ReadonlyArray<{ path: string; sha256: string; bytes: number }>;
  assets: ReadonlyArray<{ file: string; path: string; sha256: string; bytes: number }>;
  source: { path: string; sha256: string; bytes: number };
  protocol_installed_tree_sha256: string;
};

// Bundle paths are ASCII, so code-unit order is the same in every language.
const byPath = (left: { path: string }, right: { path: string }) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

/**
 * `bundle_id`: the identity of a bundle's content. It covers the submission,
 * the checked input files, the assets, the source archive and the installed
 * protocol tree. `generated_at`, the report hash and the devkit version are
 * outside it, so a second `handoff` over the same inputs has the same identity.
 */
export function appSubmissionBundleV2Id(bundle: BundleIdentity): string {
  return sha256Text(lookPackCanonicalJson({
    profile: APP_SUBMISSION_BUNDLE_V2_PROFILE,
    submission_digest: bundle.submission_digest,
    submission_sha256: bundle.submission_sha256,
    app_revision: bundle.app_revision,
    files: [...bundle.files].sort(byPath).map(({ path, sha256: hash, bytes }) => ({ path, sha256: hash, bytes })),
    assets: [...bundle.assets].sort(byPath)
      .map(({ file, path, sha256: hash, bytes }) => ({ file, path, sha256: hash, bytes })),
    source: { path: bundle.source.path, sha256: bundle.source.sha256, bytes: bundle.source.bytes },
    protocol_installed_tree_sha256: bundle.protocol_installed_tree_sha256,
  }));
}

function strictlyAscending(entries: ReadonlyArray<{ path: string }>): boolean {
  return entries.every((entry, index) => index === 0 || entries[index - 1]!.path < entry.path);
}

/**
 * Strict `atum.app-submission-bundle/2` (`MANIFEST.json`).
 *
 * `files` are the checked `atum/*` input files and `assets` the icon and look
 * assets; both are in ascending path order. `bundle_files` lists every file of
 * the bundle except the manifest itself, with its role, hash and size:
 * `submission.json`, the conformance report, each input file, each asset and
 * the source archive. A manifest whose `bundle_id` is not the recomputed value
 * does not parse, so a claimed id is never taken on trust.
 */
export const AppSubmissionBundleV2Schema = z.object({
  profile: z.literal(APP_SUBMISSION_BUNDLE_V2_PROFILE),
  bundle_id: sha256HexSchema,
  submission_digest: sha256HexSchema,
  submission_sha256: sha256HexSchema,
  app_revision: appRevisionSchema,
  files: z.array(bundleFileHashSchema).min(1).max(APP_SUBMISSION_V2_LIMITS.inputFiles),
  assets: z.array(bundleAssetSchema).min(1).max(APP_SUBMISSION_V2_LIMITS.assets),
  source: bundleSourceSchema,
  protocol_installed_tree_sha256: sha256HexSchema,
  bundle_files: z.array(AppSubmissionBundleV2FileSchema)
    .min(5).max(APP_SUBMISSION_V2_LIMITS.inputFiles + APP_SUBMISSION_V2_LIMITS.assets + 3),
  generated_at: utcMillisSchema,
  devkit: z.object({
    name: z.string().min(1).check(utf16Max(128)),
    version: semverSchema,
  }).strict(),
}).strict().superRefine((manifest, ctx) => {
  // Canonicalization is defined only for valid JSON fields (not e.g. -0).
  if (ctx.issues.length) return;
  if (!strictlyAscending(manifest.files)) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "files must be unique and in ascending path order" });
  }
  manifest.files.forEach((file, index) => {
    if (!file.path.startsWith("atum/")) {
      ctx.addIssue({ code: "custom", path: ["files", index, "path"], message: "input files live under atum/" });
    }
  });
  if (!strictlyAscending(manifest.assets)) {
    ctx.addIssue({ code: "custom", path: ["assets"], message: "assets must be unique and in ascending path order" });
  }
  manifest.assets.forEach((asset, index) => {
    if (asset.path !== `assets/${asset.file}`) {
      ctx.addIssue({ code: "custom", path: ["assets", index, "path"], message: "asset path must be assets/<file>" });
    }
    const input = manifest.files.find(file => file.path === `atum/look/${asset.file}`);
    if (input && (input.sha256 !== asset.sha256 || input.bytes !== asset.bytes)) {
      ctx.addIssue({ code: "custom", path: ["assets", index], message: "asset disagrees with the checked look input" });
    }
  });

  if (!strictlyAscending(manifest.bundle_files)) {
    ctx.addIssue({ code: "custom", path: ["bundle_files"], message: "bundle_files must be unique and in ascending path order" });
  }
  const listed = new Map(manifest.bundle_files.map(file => [file.path, file]));
  const expectEntry = (role: AppSubmissionBundleV2File["role"], path: string, hash?: string, bytes?: number) => {
    const entry = listed.get(path);
    if (!entry) {
      ctx.addIssue({ code: "custom", path: ["bundle_files"], message: `bundle_files omits ${path}` });
      return;
    }
    if (entry.role !== role || (hash !== undefined && entry.sha256 !== hash) || (bytes !== undefined && entry.bytes !== bytes)) {
      ctx.addIssue({ code: "custom", path: ["bundle_files"], message: `bundle_files disagrees with the manifest for ${path}` });
    }
  };
  expectEntry("submission", APP_SUBMISSION_BUNDLE_V2_PATHS.submission, manifest.submission_sha256);
  expectEntry("report", APP_SUBMISSION_BUNDLE_V2_PATHS.report);
  for (const file of manifest.files) expectEntry("input", file.path, file.sha256, file.bytes);
  for (const asset of manifest.assets) expectEntry("asset", asset.path, asset.sha256, asset.bytes);
  expectEntry("source", manifest.source.path, manifest.source.sha256, manifest.source.bytes);
  const expectedCount = manifest.files.length + manifest.assets.length + 3;
  if (manifest.bundle_files.length !== expectedCount) {
    ctx.addIssue({ code: "custom", path: ["bundle_files"], message: "bundle_files lists a file the manifest does not declare" });
  }
  manifest.bundle_files.forEach((file, index) => {
    if (file.role === "manifest") {
      ctx.addIssue({ code: "custom", path: ["bundle_files", index, "role"], message: "the manifest is never listed inside itself" });
    }
    if ((file.role === "submission" || file.role === "report") && file.bytes === 0) {
      ctx.addIssue({ code: "custom", path: ["bundle_files", index, "bytes"], message: "must not be empty" });
    }
  });

  // A case-insensitive file system must not merge two bundle files.
  const portable = new Set([APP_SUBMISSION_BUNDLE_V2_PATHS.manifest.toLowerCase()]);
  const sizes = new Map<string, number>();
  for (const file of manifest.bundle_files) {
    const key = file.path.toLowerCase();
    if (portable.has(key)) {
      ctx.addIssue({ code: "custom", path: ["bundle_files"], message: `bundle path ${file.path} collides with another when case is ignored` });
    }
    portable.add(key);
    if (sizes.has(file.sha256) && sizes.get(file.sha256) !== file.bytes) {
      ctx.addIssue({ code: "custom", path: ["bundle_files"], message: "one upload hash cannot have multiple sizes" });
    }
    sizes.set(file.sha256, file.bytes);
  }
  for (const path of portable) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      if (portable.has(path.slice(0, i))) {
        ctx.addIssue({ code: "custom", path: ["bundle_files"], message: "a file cannot also be a directory" });
        break;
      }
    }
  }
  const manifestBytes = new TextEncoder().encode(lookPackCanonicalJson(manifest)).byteLength + 1;
  if (manifest.bundle_files.reduce((total, file) => total + file.bytes, manifestBytes) > APP_SUBMISSION_V2_LIMITS.bundleBytes) {
    ctx.addIssue({ code: "custom", path: ["bundle_files"], message: "bundle exceeds 8 MiB" });
  }
  if (manifest.bundle_id !== appSubmissionBundleV2Id(manifest)) {
    ctx.addIssue({ code: "custom", path: ["bundle_id"], message: "bundle_id does not match the recomputed identity" });
  }
});

export type AppSubmissionBundleV2 = z.infer<typeof AppSubmissionBundleV2Schema>;

/**
 * The exact text of `MANIFEST.json`: canonical JSON and one newline. The devkit
 * writes these bytes and the intake stores them, so both sides hash the same file.
 */
export function appSubmissionBundleV2ManifestText(manifest: AppSubmissionBundleV2): string {
  return `${lookPackCanonicalJson(AppSubmissionBundleV2Schema.parse(manifest))}\n`;
}

/**
 * Every file a bundle must contain, in ascending path order: `MANIFEST.json`
 * (derived from its exact text) and each `bundle_files` entry. This is the set
 * an intake freezes when a submission begins.
 */
export function appSubmissionBundleV2ExpectedFiles(manifest: AppSubmissionBundleV2): AppSubmissionBundleV2File[] {
  const text = appSubmissionBundleV2ManifestText(manifest);
  return [
    {
      role: "manifest" as const,
      path: APP_SUBMISSION_BUNDLE_V2_PATHS.manifest,
      sha256: sha256Text(text),
      bytes: new TextEncoder().encode(text).byteLength,
    },
    ...manifest.bundle_files,
  ].sort(byPath);
}

export interface AppSubmissionBundleV2Issue {
  readonly path: Array<string | number>;
  readonly message: string;
}

/**
 * How a validated manifest disagrees with the validated submission it claims to
 * carry. Empty means it agrees: same digest, same revision, and exactly the
 * icon and look assets the submission names, with the same hashes and sizes.
 */
export function appSubmissionBundleV2Issues(
  submission: AppSubmissionV2,
  manifest: AppSubmissionBundleV2,
): AppSubmissionBundleV2Issue[] {
  const issues: AppSubmissionBundleV2Issue[] = [];
  const canonical = lookPackCanonicalJson(submission);
  const text = `${canonical}\n`;
  if (manifest.submission_digest !== sha256Text(canonical)) {
    issues.push({ path: ["submission_digest"], message: "submission_digest does not match the submission" });
  }
  if (manifest.submission_sha256 !== sha256Text(text)) {
    issues.push({ path: ["submission_sha256"], message: "submission.json hash does not match the submission" });
  }
  const index = manifest.bundle_files.findIndex(file => file.role === "submission");
  if (manifest.bundle_files[index]?.bytes !== new TextEncoder().encode(text).byteLength) {
    issues.push({ path: ["bundle_files", index, "bytes"], message: "submission.json size does not match the submission" });
  }
  if (manifest.app_revision !== submission.app_revision) {
    issues.push({ path: ["app_revision"], message: "app_revision does not match the submission" });
  }
  const named = new Map<string, { sha256: string; bytes: number }>();
  for (const asset of [submission.identity.icon, ...(submission.look?.assets ?? [])]) {
    named.set(asset.file, { sha256: asset.sha256, bytes: asset.bytes });
  }
  const carried = new Map(manifest.assets.map(asset => [asset.file, asset]));
  for (const [file, expected] of named) {
    const asset = carried.get(file);
    if (!asset) issues.push({ path: ["assets"], message: `manifest omits asset ${file}` });
    else if (asset.sha256 !== expected.sha256 || asset.bytes !== expected.bytes) {
      issues.push({ path: ["assets"], message: `manifest disagrees with the submission for asset ${file}` });
    }
  }
  for (const file of carried.keys()) {
    if (!named.has(file)) issues.push({ path: ["assets"], message: `manifest carries asset ${file} the submission does not name` });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Developer intake wire (`/api/apps/v1/submissions`). Every response is
// `no-store`. The server derives the developer from the bearer token; no body
// names one.
// ---------------------------------------------------------------------------

export const APP_INTAKE_ROUTES = Object.freeze({
  begin: { method: "POST", path: "/api/apps/v1/submissions" },
  list: { method: "GET", path: "/api/apps/v1/submissions" },
  status: { method: "GET", path: "/api/apps/v1/submissions/{id}" },
  file: { method: "PUT", path: "/api/apps/v1/submissions/{id}/files/{sha256}" },
  complete: { method: "POST", path: "/api/apps/v1/submissions/{id}/complete" },
  verify_domain: { method: "POST", path: "/api/apps/v1/submissions/{id}/verify-domain" },
  withdraw: { method: "POST", path: "/api/apps/v1/submissions/{id}/withdraw" },
  review: { method: "POST", path: "/api/admin/apps/submissions/{id}/review" },
} as const);

export const APP_INTAKE_DOMAIN_PROOF_PATH_PREFIX = "/.well-known/atum-app-verification/" as const;

/** Where a developer serves the challenge token, as the exact response body. */
export function appIntakeDomainProofPath(submissionId: string): string {
  return `${APP_INTAKE_DOMAIN_PROOF_PATH_PREFIX}${uuidSchema.parse(submissionId)}`;
}

/**
 * `POST /api/apps/v1/submissions`. A first submission omits both ids (absent and
 * `null` mean the same). `predecessor_version_id` is the version the deployment
 * treats as its prior one. `supersedes_submission_id` is the origin's latest
 * accepted submission, required once one exists.
 *
 * The digest and `bundle_id` are recomputed from this envelope, and a manifest
 * that disagrees with the submission does not parse.
 */
export const AppIntakeBeginRequestSchema = z.object({
  submission: AppSubmissionV2Schema,
  manifest: AppSubmissionBundleV2Schema,
  predecessor_version_id: uuidSchema.nullable().optional(),
  supersedes_submission_id: uuidSchema.nullable().optional(),
}).strict().superRefine((envelope, ctx) => {
  if (ctx.issues.length) return;
  for (const issue of appSubmissionBundleV2Issues(envelope.submission, envelope.manifest)) {
    ctx.addIssue({ code: "custom", path: ["manifest", ...issue.path], message: issue.message });
  }
});

/** `complete` and `withdraw` take an empty object. */
export const AppIntakeEmptyRequestSchema = z.object({}).strict();

/** `reissue` rotates the token; otherwise the call checks the one already issued. */
export const AppIntakeVerifyDomainRequestSchema = z.object({
  reissue: z.boolean().optional(),
}).strict();

export const AppIntakeDecisionSchema = z.enum(["accept", "request_changes", "reject"]);

/** Closed reasons for a decision that is not an acceptance. */
export const AppIntakeDecisionReasonSchema = z.enum([
  "conformance_failed",
  "local_conformance_unsupported",
  "domain_proof_invalid",
  "identity_unacceptable",
  "legal_unacceptable",
  "requests_unacceptable",
  "surface_unacceptable",
  "look_unacceptable",
  "policy",
  "storage_fault",
]);

const decisionReasonRule = (value: { decision: string; reason?: string | null | undefined }, ctx: z.RefinementCtx) => {
  const hasReason = value.reason !== undefined && value.reason !== null;
  if (value.decision === "accept" ? hasReason : !hasReason) {
    ctx.addIssue({ code: "custom", path: ["reason"], message: "an acceptance has no reason; any other decision needs one" });
  }
};

/** `POST /api/admin/apps/submissions/{id}/review`. The actor comes from the session, never from the body. */
export const AppIntakeReviewRequestSchema = z.object({
  decision: AppIntakeDecisionSchema,
  reason: AppIntakeDecisionReasonSchema.nullable().optional(),
  operator_label: copySchema(200).refine(value => value.length >= 3, "must be at least 3 characters").optional(),
}).strict().superRefine(decisionReasonRule);

export const AppIntakeSubmissionStateSchema = z.enum([
  "uploading",
  "received",
  "awaiting_domain_proof",
  "pending_review",
  "changes_requested",
  "rejected",
  "accepted",
  "staged",
  "live",
  "rolled_back",
  "withdrawn",
  "superseded",
  "expired",
]);

export const AppIntakeFileSchema = z.object({
  role: AppSubmissionBundleV2FileRoleSchema,
  path: bundlePathSchema,
  sha256: sha256HexSchema,
  bytes: fileBytesSchema,
  storage_state: z.enum(["expected", "stored", "missing"]),
}).strict();

/**
 * A developer's view of one of their own submissions. It never carries an app
 * id, version assignment, slug assignment, grant, tier, reviewer or token.
 */
export const AppIntakeSubmissionSchema = z.object({
  id: uuidSchema,
  state: AppIntakeSubmissionStateSchema,
  origin: declaredOriginSchema,
  requested_slug: identitySchema.shape.requested_slug,
  app_revision: appRevisionSchema,
  submission_digest: sha256HexSchema,
  bundle_id: sha256HexSchema,
  manifest_sha256: sha256HexSchema,
  predecessor_version_id: uuidSchema.nullable(),
  supersedes_submission_id: uuidSchema.nullable(),
  files: z.array(AppIntakeFileSchema)
    .min(6).max(APP_SUBMISSION_V2_LIMITS.inputFiles + APP_SUBMISSION_V2_LIMITS.assets + 4),
  domain_proof: z.object({
    path: z.string().regex(/^\/\.well-known\/atum-app-verification\/[0-9a-f-]{36}$/u),
    expires_at: utcMillisSchema.nullable(),
    attempts_remaining: z.number().int().min(0).max(10),
    proven_at: utcMillisSchema.nullable(),
  }).strict().nullable(),
  decision: z.object({
    decision: AppIntakeDecisionSchema,
    reason: AppIntakeDecisionReasonSchema.nullable(),
    decided_at: utcMillisSchema,
  }).strict().superRefine(decisionReasonRule).nullable(),
  problems: z.array(z.object({
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
    path: z.string().check(utf16Max(255)).nullable(),
    message: z.string().min(1).check(utf16Max(512)),
  }).strict()).max(64),
  withdrawal_requested_at: utcMillisSchema.nullable(),
  begun_at: utcMillisSchema,
  received_at: utcMillisSchema.nullable(),
  state_changed_at: utcMillisSchema,
}).strict().superRefine((submission, ctx) => {
  const { state, received_at, files, domain_proof } = submission;
  if ((state === "uploading" && received_at !== null)
    || (received_at === null && !["uploading", "expired", "withdrawn", "superseded"].includes(state))) {
    ctx.addIssue({ code: "custom", path: ["received_at"], message: "receipt time disagrees with submission state" });
  }
  if (received_at !== null && files.some(file => file.storage_state !== "stored")) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "received files must all be stored" });
  }
  if ((domain_proof && !received_at) || (state === "awaiting_domain_proof" && (!domain_proof?.expires_at || domain_proof.proven_at))
    || (["pending_review", "accepted", "staged", "live", "rolled_back"].includes(state) && !domain_proof?.proven_at)) {
    ctx.addIssue({ code: "custom", path: ["domain_proof"], message: "proof disagrees with submission state" });
  }
  const decision = submission.decision?.decision;
  if ((["accepted", "staged", "live", "rolled_back"].includes(state) && decision !== "accept")
    || (state === "changes_requested" && decision !== "request_changes")
    || (state === "rejected" && decision !== "reject")
    || (["uploading", "received", "awaiting_domain_proof", "pending_review"].includes(state) && decision)) {
    ctx.addIssue({ code: "custom", path: ["decision"], message: "decision disagrees with submission state" });
  }
  if (submission.withdrawal_requested_at && !["live", "rolled_back", "superseded"].includes(state)) {
    ctx.addIssue({ code: "custom", path: ["withdrawal_requested_at"], message: "withdrawal requests begin only after going live" });
  }
  for (const [role, path] of Object.entries(APP_SUBMISSION_BUNDLE_V2_PATHS)) {
    const matches = files.filter(file => file.role === role);
    if (matches.length !== 1 || matches[0]?.path !== path || matches[0].bytes === 0
      || (role === "manifest" && matches[0].sha256 !== submission.manifest_sha256)
      || (role === "source" && matches[0].bytes > APP_SUBMISSION_V2_LIMITS.sourceBytes)) {
      ctx.addIssue({ code: "custom", path: ["files"], message: `invalid or missing ${path}` });
    }
  }
  if (!files.some(file => file.role === "input") || !files.some(file => file.role === "asset")
    || files.some(file => (file.role === "input" && !file.path.startsWith("atum/"))
      || (file.role === "asset" && (!file.path.startsWith("assets/") || !fileNameSchema.safeParse(file.path.slice(7)).success)))
    || files.reduce((sum, file) => sum + file.bytes, 0) > APP_SUBMISSION_V2_LIMITS.bundleBytes) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "invalid bundle inputs, assets or size" });
  }
  if (submission.domain_proof && submission.domain_proof.path !== `${APP_INTAKE_DOMAIN_PROOF_PATH_PREFIX}${submission.id}`) {
    ctx.addIssue({ code: "custom", path: ["domain_proof", "path"], message: "the proof path names this submission" });
  }
  if (new Set(files.map(file => file.path.toLowerCase())).size !== files.length) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "file paths must be unique" });
  }
});

/** `begin` (201 first, 200 retry), `status`, `complete`, `withdraw` and `review` answer with the submission. */
export const AppIntakeSubmissionResponseSchema = z.object({
  submission: AppIntakeSubmissionSchema,
}).strict();

export const AppIntakeSubmissionListResponseSchema = z.object({
  submissions: z.array(AppIntakeSubmissionSchema).max(100),
}).strict();

/** `PUT …/files/{sha256}`: the raw bytes are the body. One object can satisfy several expected paths. */
export const AppIntakeFileStoredResponseSchema = z.object({
  stored: z.object({
    sha256: sha256HexSchema,
    bytes: fileBytesSchema,
    paths: z.array(bundlePathSchema).min(1).max(APP_SUBMISSION_V2_LIMITS.inputFiles + APP_SUBMISSION_V2_LIMITS.assets + 4),
  }).strict(),
  submission: AppIntakeSubmissionSchema,
}).strict().superRefine(({ stored, submission }, ctx) => {
  const paths = new Set(submission.files.filter(file => file.storage_state === "stored"
    && file.sha256 === stored.sha256 && file.bytes === stored.bytes).map(file => file.path));
  if (submission.state !== "uploading" || stored.paths.some(path => !paths.delete(path))) {
    ctx.addIssue({ code: "custom", path: ["stored"], message: "receipt must name matching, stored files while uploading" });
  }
});

/** `challenge` is set only by the call that issued or rotated the token. It is shown once. */
export const AppIntakeVerifyDomainResponseSchema = z.object({
  submission: AppIntakeSubmissionSchema,
  challenge: z.object({
    path: z.string().regex(/^\/\.well-known\/atum-app-verification\/[0-9a-f-]{36}$/u),
    token: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
    expires_at: utcMillisSchema,
  }).strict().nullable(),
}).strict().superRefine(({ submission, challenge }, ctx) => {
  if (submission.state !== "awaiting_domain_proof" && submission.state !== "pending_review") {
    ctx.addIssue({ code: "custom", path: ["submission", "state"], message: "expected a pending or completed proof" });
  }
  if (challenge && (submission.state !== "awaiting_domain_proof"
    || challenge.path !== submission.domain_proof?.path || challenge.expires_at !== submission.domain_proof.expires_at)) {
    ctx.addIssue({ code: "custom", path: ["challenge"], message: "challenge must match the pending proof path and expiry" });
  }
});

export const AppIntakeErrorCodeSchema = z.enum([
  "invalid_request",
  "unauthorized",
  "origin_owned",
  "not_found",
  "invalid_state",
  "stale_revision",
  "files_incomplete",
  "file_not_expected",
  "file_mismatch",
  "payload_too_large",
  "budget_exceeded",
  "temporarily_unavailable",
]);

/** The one HTTP status each refusal uses. */
export const APP_INTAKE_ERROR_STATUS = Object.freeze({
  invalid_request: 422,
  unauthorized: 401,
  origin_owned: 403,
  not_found: 404,
  invalid_state: 409,
  stale_revision: 409,
  files_incomplete: 409,
  file_not_expected: 422,
  file_mismatch: 422,
  payload_too_large: 413,
  budget_exceeded: 429,
  temporarily_unavailable: 503,
} as const satisfies Record<z.infer<typeof AppIntakeErrorCodeSchema>, number>);

/**
 * Every refusal. `issues` accompanies each 422, `missing` accompanies
 * `files_incomplete`, and `retry_after_seconds` accompanies `budget_exceeded`.
 * `unauthorized` is one body for every authentication failure.
 */
export const AppIntakeErrorSchema = z.object({
  error: AppIntakeErrorCodeSchema,
  request_id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
  issues: z.array(z.object({
    path: z.string().check(utf16Max(512)),
    message: z.string().min(1).check(utf16Max(512)),
  }).strict()).min(1).max(64).optional(),
  missing: z.array(AppIntakeFileSchema).min(1)
    .max(APP_SUBMISSION_V2_LIMITS.inputFiles + APP_SUBMISSION_V2_LIMITS.assets + 4).optional(),
  retry_after_seconds: z.number().int().positive().max(86_400).optional(),
}).strict().superRefine((body, ctx) => {
  if ((body.missing !== undefined) !== (body.error === "files_incomplete")) {
    ctx.addIssue({ code: "custom", path: ["missing"], message: "missing belongs to files_incomplete and is required there" });
  }
  if ((body.retry_after_seconds !== undefined) !== (body.error === "budget_exceeded")) {
    ctx.addIssue({ code: "custom", path: ["retry_after_seconds"], message: "retry_after_seconds belongs to budget_exceeded and is required there" });
  }
  if (body.missing?.some(file => file.storage_state === "stored")) {
    ctx.addIssue({ code: "custom", path: ["missing"], message: "stored files are not missing" });
  }
  if ((body.issues !== undefined) !== (APP_INTAKE_ERROR_STATUS[body.error] === 422)) {
    ctx.addIssue({ code: "custom", path: ["issues"], message: "issues is required exactly for 422 validation failures" });
  }
});

export type AppIntakeBeginRequest = z.infer<typeof AppIntakeBeginRequestSchema>;
export type AppIntakeReviewRequest = z.infer<typeof AppIntakeReviewRequestSchema>;
export type AppIntakeSubmissionState = z.infer<typeof AppIntakeSubmissionStateSchema>;
export type AppIntakeFile = z.infer<typeof AppIntakeFileSchema>;
export type AppIntakeSubmission = z.infer<typeof AppIntakeSubmissionSchema>;
export type AppIntakeErrorCode = z.infer<typeof AppIntakeErrorCodeSchema>;
export type AppIntakeError = z.infer<typeof AppIntakeErrorSchema>;
