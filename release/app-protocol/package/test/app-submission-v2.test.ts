import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";

import {
  APP_INTAKE_ERROR_STATUS,
  APP_INTAKE_ROUTES,
  APP_SUBMISSION_BUNDLE_V2_PROFILE,
  APP_SUBMISSION_V2_PROFILE,
  AppIntakeBeginRequestSchema,
  AppIntakeEmptyRequestSchema,
  AppIntakeErrorSchema,
  AppIntakeFileStoredResponseSchema,
  AppIntakeReviewRequestSchema,
  AppIntakeSubmissionListResponseSchema,
  AppIntakeSubmissionResponseSchema,
  AppIntakeSubmissionSchema,
  AppIntakeVerifyDomainRequestSchema,
  AppIntakeVerifyDomainResponseSchema,
  AppSubmissionBundleV2Schema,
  AppSubmissionSchema,
  AppSubmissionV2Schema,
  appIntakeDomainProofPath,
  appSubmissionBundleV2ExpectedFiles,
  appSubmissionBundleV2Id,
  appSubmissionBundleV2Issues,
  appSubmissionBundleV2ManifestText,
  appSubmissionV2Digest,
  appSubmissionV2EndpointProfile,
  appSubmissionV2FileText,
  lookPackCanonicalJson,
  resolveAppSubmissionV2Endpoint,
  type AppSubmissionBundleV2,
  type AppSubmissionV2,
} from "../src/index.js";

const vectorsDir = new URL("../vectors/", import.meta.url);
const readBytes = (name: string) => readFileSync(new URL(name, vectorsDir));
const readJson = <T>(name: string): T => JSON.parse(readBytes(name).toString("utf8")) as T;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

type Op = { op: "set" | "remove"; path: Array<string | number>; value?: unknown };
type Case = { name: string; base: string; valid: boolean; ops: Op[] };

/** The vector files' own mutation format: apply each op to a deep copy of the base. */
function applyOps(base: unknown, ops: Op[]): unknown {
  const root = { value: structuredClone(base) } as Record<string, unknown>;
  for (const { op, path, value } of ops) {
    let parent: any = root;
    let key: string | number = "value";
    for (const segment of path) {
      parent = parent[key];
      key = segment;
    }
    if (op === "set") parent[key] = structuredClone(value);
    else if (Array.isArray(parent)) parent.splice(key as number, 1);
    else delete parent[key];
  }
  return root.value;
}

const pack = readJson<{
  version: string;
  profiles: { submission: string; bundle: string };
  submissions: Record<string, { endpoint_profile: string; digest: string; value: AppSubmissionV2 }>;
  submission_cases: Case[];
  bundles: Record<string, {
    submission: string; bundle_id: string; manifest_text: string; manifest_sha256: string;
    expected_files: unknown[]; value: AppSubmissionBundleV2;
  }>;
  bundle_cases: Array<Case & { recompute_bundle_id?: boolean; same_bundle_id?: boolean }>;
}>("app-submission-v2.json");

describe("vector pins", () => {
  const legacy = readJson<{ files: Record<string, unknown> }>("manifest.json");
  const additions = readJson<{
    version: string; scope: string; files: Record<string, { sha256: string; bytes: number }>;
  }>("manifest-submission-v2.json");

  it("pins the exact bytes of every /2 vector file", () => {
    expect(additions.version).toBe("atum.app-protocol.vector-manifest/1");
    expect(additions.scope).toBe(APP_SUBMISSION_V2_PROFILE);
    expect(Object.keys(additions.files).sort()).toEqual(["app-intake-v1.json", "app-submission-v2.json"]);
    for (const [file, pin] of Object.entries(additions.files)) {
      const bytes = readBytes(file);
      expect(bytes.byteLength, file).toBe(pin.bytes);
      expect(sha256(bytes), file).toBe(pin.sha256);
    }
  });

  it("leaves the /1 vector set alone and ships no unpinned vector", () => {
    // `/1` conformance reports must list exactly the files of `manifest.json`,
    // so the `/2` vectors are pinned beside it, never inside it.
    for (const file of Object.keys(additions.files)) expect(legacy.files).not.toHaveProperty(file);
    const shipped = readdirSync(vectorsDir).filter(name => !name.startsWith("manifest")).sort();
    expect(shipped).toEqual([...Object.keys(legacy.files), ...Object.keys(additions.files)].sort());
  });
});

describe("atum.app-submission/2 schema and digest vectors", () => {
  it("names its profiles", () => {
    expect(pack.version).toBe("atum.app-submission-v2.vectors/1");
    expect(pack.profiles).toEqual({ submission: APP_SUBMISSION_V2_PROFILE, bundle: APP_SUBMISSION_BUNDLE_V2_PROFILE });
  });

  it.each(Object.entries(pack.submissions))("accepts %s, reproduces its digest and returns it unchanged", (_name, entry) => {
    const parsed = AppSubmissionV2Schema.parse(entry.value);
    expect(parsed).toEqual(entry.value);
    expect(appSubmissionV2Digest(parsed)).toBe(entry.digest);
    expect(appSubmissionV2EndpointProfile(parsed)).toBe(entry.endpoint_profile);
    const reordered = Object.fromEntries(Object.entries(entry.value).reverse()) as AppSubmissionV2;
    expect(appSubmissionV2Digest(reordered)).toBe(entry.digest);
  });

  it("covers both endpoint shapes and distinct digests", () => {
    expect(Object.values(pack.submissions).map(entry => entry.endpoint_profile).sort())
      .toEqual(["account_linking", "chat_only"]);
    expect(pack.submissions.chat_only!.digest).not.toBe(pack.submissions.account_linking!.digest);
  });

  it.each(pack.submission_cases.map(entry => [entry.name, entry] as const))("%s", (_name, entry) => {
    const value = applyOps(pack.submissions[entry.base]!.value, entry.ops);
    expect(AppSubmissionV2Schema.safeParse(value).success).toBe(entry.valid);
  });

  it("covers the negative classes C2 and C3 rely on", () => {
    const names = pack.submission_cases.filter(entry => !entry.valid).map(entry => entry.name);
    for (const needle of [
      "hyphenated requested_slug", "name supplied only as a locale map", "subtitle with one language",
      "hybrid endpoints", "endpoint path traversal", "endpoint path that switches host", "platform-owned key",
    ]) {
      expect(names.some(name => name.startsWith(needle)), needle).toBe(true);
    }
  });

  it("keeps /1 and /2 apart", () => {
    const value = pack.submissions.account_linking!.value;
    expect(AppSubmissionSchema.safeParse(value).success).toBe(false);
    expect(AppSubmissionV2Schema.safeParse({ ...value, profile: "atum.app-submission/1" }).success).toBe(false);
  });

  it("resolves an endpoint only when it stays on the declared origin as written", () => {
    const origin = "https://harbor.atum-app.example";
    expect(resolveAppSubmissionV2Endpoint(origin, "/atum/connect")).toBe("https://harbor.atum-app.example/atum/connect");
    expect(resolveAppSubmissionV2Endpoint(origin, "/")).toBe("https://harbor.atum-app.example/");
    expect(resolveAppSubmissionV2Endpoint("http://harbor.atum-app.example", "/")).toBeNull();
    for (const path of ["//evil.example/x", "/a/../b", "/a/./b", "/a?b=1", "/a#b", "a", "", "/%2e%2e/a", "/a\\b"]) {
      expect(resolveAppSubmissionV2Endpoint(origin, path), path).toBeNull();
    }
  });
});

describe("atum.app-submission-bundle/2 manifest vectors", () => {
  it.each(Object.entries(pack.bundles))("accepts the %s bundle and reproduces its identity and exact text", (_name, entry) => {
    const manifest = AppSubmissionBundleV2Schema.parse(entry.value);
    expect(manifest.bundle_id).toBe(entry.bundle_id);
    expect(appSubmissionBundleV2Id(manifest)).toBe(entry.bundle_id);
    const { profile, submission_digest, submission_sha256, app_revision, files, assets, source, protocol_installed_tree_sha256 } = manifest;
    const canonical = lookPackCanonicalJson(pack.submissions[entry.submission]!.value);
    const submissionText = appSubmissionV2FileText(pack.submissions[entry.submission]!.value);
    expect(submissionText).toBe(canonical + "\n");
    expect(sha256(canonical)).toBe(submission_digest);
    expect(sha256(submissionText)).toBe(submission_sha256);
    expect(manifest.bundle_files.find(file => file.role === "submission")?.bytes).toBe(Buffer.byteLength(submissionText));
    expect(sha256(lookPackCanonicalJson({
      profile, submission_digest, submission_sha256, app_revision, files, assets, source, protocol_installed_tree_sha256,
    }))).toBe(entry.bundle_id);
    const text = appSubmissionBundleV2ManifestText(manifest);
    expect(text).toBe(lookPackCanonicalJson(manifest) + "\n");
    expect(text).toBe(entry.manifest_text);
    expect(sha256(text)).toBe(entry.manifest_sha256);
    expect(appSubmissionBundleV2ExpectedFiles(manifest)).toEqual(entry.expected_files);
    expect(appSubmissionBundleV2Issues(pack.submissions[entry.submission]!.value, manifest)).toEqual([]);
  });

  it("lists every bundle file once, with the manifest derived from its own text", () => {
    const entry = pack.bundles.account_linking!;
    const files = appSubmissionBundleV2ExpectedFiles(entry.value);
    expect(files.map(file => file.role).sort()).toEqual(
      ["asset", "asset", "input", "input", "input", "input", "manifest", "report", "source", "submission"],
    );
    expect(new Set(files.map(file => file.path)).size).toBe(files.length);
    expect([...files].sort((left, right) => (left.path < right.path ? -1 : 1))).toEqual(files);
    const manifestFile = files.find(file => file.role === "manifest")!;
    expect(manifestFile).toEqual({
      role: "manifest", path: "MANIFEST.json", sha256: entry.manifest_sha256,
      bytes: Buffer.byteLength(entry.manifest_text, "utf8"),
    });
  });

  it("computes the same identity whatever order files and assets arrive in", () => {
    const { value } = pack.bundles.account_linking!;
    expect(appSubmissionBundleV2Id({
      ...value, files: [...value.files].reverse(), assets: [...value.assets].reverse(),
    })).toBe(value.bundle_id);
  });

  it("rejects negative zero without throwing during canonicalization", () => {
    const value = structuredClone(pack.bundles.chat_only!.value);
    value.files[0]!.bytes = -0;
    value.bundle_files[1]!.bytes = -0;
    expect(AppSubmissionBundleV2Schema.safeParse(value).success).toBe(false);
  });

  it.each(pack.bundle_cases.map(entry => [entry.name, entry] as const))("%s", (_name, entry) => {
    const base = pack.bundles[entry.base]!.value;
    const value = applyOps(base, entry.ops) as AppSubmissionBundleV2;
    if (entry.recompute_bundle_id) value.bundle_id = appSubmissionBundleV2Id(value);
    if (entry.same_bundle_id) expect(appSubmissionBundleV2Id(value)).toBe(base.bundle_id);
    expect(AppSubmissionBundleV2Schema.safeParse(value).success).toBe(entry.valid);
  });

  it("reports how a manifest disagrees with a submission", () => {
    const chat = pack.bundles.chat_only!.value;
    const linking = pack.submissions.account_linking!.value;
    const messages = appSubmissionBundleV2Issues(linking, chat).map(issue => issue.message);
    expect(messages).toContain("submission_digest does not match the submission");
    expect(messages).toContain("app_revision does not match the submission");
    expect(messages).toContain("manifest omits asset ground.svg");
    expect(messages).toContain("manifest disagrees with the submission for asset icon.png");
    const extra = appSubmissionBundleV2Issues(pack.submissions.chat_only!.value, pack.bundles.account_linking!.value);
    expect(extra.map(issue => issue.message)).toContain("manifest carries asset ground.svg the submission does not name");
  });
});

type BodyCase = { name: string; valid: boolean; body: unknown };
type ResponseCase = { name: string; status: number; body: unknown };

const intake = readJson<{
  version: string;
  routes: unknown;
  error_status: Record<string, number>;
  domain_proof: { path_prefix: string };
  begin: { requests: Record<string, unknown>; request_cases: Case[]; responses: ResponseCase[] };
  file: { responses: ResponseCase[] };
  complete: { requests: BodyCase[]; responses: ResponseCase[] };
  status: { responses: ResponseCase[] };
  list: { responses: ResponseCase[] };
  verify_domain: { requests: BodyCase[]; responses: ResponseCase[] };
  withdraw: { requests: BodyCase[]; responses: ResponseCase[] };
  review: { requests: BodyCase[]; responses: ResponseCase[] };
  submission_cases: Array<{ name: string; valid: boolean; value: unknown }>;
  errors: Array<{ name: string; status: number; valid: boolean; body: { error?: string } }>;
}>("app-intake-v1.json");

describe("developer intake wire vectors", () => {
  it("names its routes, refusal statuses and proof path", () => {
    expect(intake.version).toBe("atum.app-intake.vectors/1");
    expect(intake.routes).toEqual(APP_INTAKE_ROUTES);
    expect(intake.error_status).toEqual(APP_INTAKE_ERROR_STATUS);
    const id = "5d0c1f0e-7a3b-4c2d-9e1f-0a1b2c3d4e5f";
    expect(appIntakeDomainProofPath(id)).toBe(`${intake.domain_proof.path_prefix}${id}`);
    expect(() => appIntakeDomainProofPath("../other")).toThrow();
  });

  it.each(Object.entries(intake.begin.requests))("accepts the %s begin envelope", (_name, request) => {
    expect(AppIntakeBeginRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each(pack.submission_cases.filter(entry => !entry.valid))("returns nested validation issues for $name", entry => {
    const submission = applyOps(pack.submissions[entry.base]!.value, entry.ops);
    const result = AppIntakeBeginRequestSchema.safeParse({ submission, manifest: pack.bundles[entry.base]!.value });
    expect(result.error?.issues.some(issue => issue.path[0] === "submission")).toBe(true);
  });

  it("binds each stored receipt to actual uploaded paths, hashes and sizes", () => {
    const { submission, stored } = AppIntakeFileStoredResponseSchema.parse(intake.file.responses[0]!.body);
    for (const change of [{ bytes: stored.bytes + 1 }, { sha256: "0".repeat(64) }, { paths: ["source.tar"] },
      { paths: [...stored.paths, ...stored.paths] }]) {
      expect(AppIntakeFileStoredResponseSchema.safeParse({ submission, stored: { ...stored, ...change } }).success).toBe(false);
    }
    const partial = AppIntakeSubmissionResponseSchema.parse(intake.status.responses[0]!.body);
    expect(AppIntakeFileStoredResponseSchema.safeParse({ ...partial, stored }).success).toBe(false);
  });

  it("binds the one-time challenge to the awaiting submission and expiry", () => {
    const { submission, challenge } = AppIntakeVerifyDomainResponseSchema.parse(intake.verify_domain.responses[0]!.body);
    for (const change of [{ path: appIntakeDomainProofPath("00000000-0000-4000-8000-000000000001") },
      { expires_at: submission.begun_at }, { token: "B".repeat(43) }]) {
      expect(AppIntakeVerifyDomainResponseSchema.safeParse({ submission, challenge: { ...challenge, ...change } }).success).toBe(false);
    }
    const proven = AppIntakeVerifyDomainResponseSchema.parse(intake.verify_domain.responses[2]!.body);
    expect(AppIntakeVerifyDomainResponseSchema.safeParse({ ...proven, challenge }).success).toBe(false);
    const uploading = AppIntakeSubmissionResponseSchema.parse(intake.begin.responses[0]!.body);
    expect(AppIntakeVerifyDomainResponseSchema.safeParse({ ...uploading, challenge: null }).success).toBe(false);
  });

  it.each(intake.begin.request_cases.map(entry => [entry.name, entry] as const))("begin: %s", (_name, entry) => {
    const value = applyOps(intake.begin.requests[entry.base], entry.ops);
    expect(AppIntakeBeginRequestSchema.safeParse(value).success).toBe(entry.valid);
  });

  const requestSchemas: Array<[string, BodyCase[], ZodType]> = [
    ["complete", intake.complete.requests, AppIntakeEmptyRequestSchema],
    ["withdraw", intake.withdraw.requests, AppIntakeEmptyRequestSchema],
    ["verify-domain", intake.verify_domain.requests, AppIntakeVerifyDomainRequestSchema],
    ["review", intake.review.requests, AppIntakeReviewRequestSchema],
  ];
  it.each(requestSchemas.flatMap(([route, cases, schema]) =>
    cases.map(entry => [`${route}: ${entry.name}`, entry, schema] as const)))("request %s", (_name, entry, schema) => {
    expect(schema.safeParse(entry.body).success).toBe(entry.valid);
  });

  const responseSchemas: Array<[string, ResponseCase[], ZodType]> = [
    ["begin", intake.begin.responses, AppIntakeSubmissionResponseSchema],
    ["file", intake.file.responses, AppIntakeFileStoredResponseSchema],
    ["complete", intake.complete.responses, AppIntakeSubmissionResponseSchema],
    ["status", intake.status.responses, AppIntakeSubmissionResponseSchema],
    ["list", intake.list.responses, AppIntakeSubmissionListResponseSchema],
    ["verify-domain", intake.verify_domain.responses, AppIntakeVerifyDomainResponseSchema],
    ["withdraw", intake.withdraw.responses, AppIntakeSubmissionResponseSchema],
    ["review", intake.review.responses, AppIntakeSubmissionResponseSchema],
  ];
  it.each(responseSchemas.flatMap(([route, cases, schema]) =>
    cases.map(entry => [`${route}: ${entry.name}`, entry, schema] as const)))("response %s", (_name, entry, schema) => {
    expect([200, 201]).toContain(entry.status);
    const parsed = schema.safeParse(entry.body);
    expect(parsed.success).toBe(true);
    // Strict and transform-free: a client sees exactly what the server sent.
    expect(parsed.data).toEqual(entry.body);
  });

  it("freezes exactly the bundle's expected files when a submission begins", () => {
    const first = intake.begin.responses[0]!.body as { submission: { files: Array<Record<string, unknown>>; bundle_id: string; manifest_sha256: string } };
    const bundle = pack.bundles.chat_only!;
    expect(first.submission.bundle_id).toBe(bundle.bundle_id);
    expect(first.submission.manifest_sha256).toBe(bundle.manifest_sha256);
    expect(first.submission.files.map(({ storage_state: _state, ...file }) => file)).toEqual(bundle.expected_files);
    expect(first.submission.files.every(file => file.storage_state === "expected")).toBe(true);
  });

  it.each(intake.submission_cases.map(entry => [entry.name, entry] as const))("developer view: %s", (_name, entry) => {
    expect(AppIntakeSubmissionSchema.safeParse(entry.value).success).toBe(entry.valid);
  });

  it.each(intake.errors.map(entry => [entry.name, entry] as const))("refusal: %s", (_name, entry) => {
    expect(AppIntakeErrorSchema.safeParse(entry.body).success).toBe(entry.valid);
    if (entry.valid) {
      expect(APP_INTAKE_ERROR_STATUS[entry.body.error as keyof typeof APP_INTAKE_ERROR_STATUS]).toBe(entry.status);
    }
  });

  it("has a valid refusal vector for every error code", () => {
    const covered = new Set(intake.errors.filter(entry => entry.valid).map(entry => entry.body.error));
    expect([...covered].sort()).toEqual(Object.keys(APP_INTAKE_ERROR_STATUS).sort());
  });
});
