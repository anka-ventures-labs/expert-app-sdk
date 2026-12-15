// Verifies the isolated @atum-platform/app-protocol release against the
// reviewed contract in reference.json, then packs the archive to publish.
//
//   node release/app-protocol/verify.mjs [--out DIR]
//   node release/app-protocol/verify.mjs --check-reviewed-archive FILE.tgz
//   node release/app-protocol/verify.mjs --record-reviewed-archive FILE.tgz --source-commit SHA
//
// --record-reviewed-archive rewrites reference.json for a newly reviewed
// archive and source; then record the release digests a verify run prints.
// --source-commit is the exact platform commit the source was exported from.
//
// Run `npm ci --ignore-scripts` in release/app-protocol/package first. With
// APP_PROTOCOL_VERSION and APP_PROTOCOL_SHA256 set, the packed archive must
// also match those reviewed values.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

const here = import.meta.dirname;
const packageDir = join(here, "package");
const referencePath = join(here, "reference.json");
const reference = JSON.parse(readFileSync(referencePath, "utf8"));
const baseConfig = "../../tsconfig.base.json";

function fail(message) {
  throw new Error(message);
}

function hash(bytes, algorithm = "sha256", encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

function run(command, args, cwd, capture = false) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
}

// Minimal ustar reader: npm archives hold only regular files under package/.
function readArchive(bytes) {
  const tar = gunzipSync(bytes);
  const entries = new Map();
  const field = (header, start, length) =>
    header.subarray(start, start + length).toString("utf8").replace(/\0.*$/su, "");
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = field(header, 345, 155);
    const path = prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100);
    const type = field(header, 156, 1);
    const size = Number.parseInt(field(header, 124, 12).trim(), 8);
    if ((type !== "0" && type !== "") || !path.startsWith("package/") || path.includes("..")) {
      fail(`Unexpected archive entry ${JSON.stringify(path)} (type ${JSON.stringify(type)})`);
    }
    const name = path.slice("package/".length);
    if (entries.has(name)) fail(`Duplicate archive entry ${name}`);
    entries.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function sameJson(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

// Every file other than package.json must equal the reviewed archive byte for
// byte. The manifest may differ only by the documented manifestChanges.
function checkContents(entries, label, allowManifestChanges) {
  const expected = reference.reviewedArchive.files;
  const names = [...entries.keys()].filter((name) => name !== "package.json").sort();
  if (!sameJson(names, Object.keys(expected).sort()) || !entries.has("package.json")) {
    fail(`${label} file list differs from the reviewed archive`);
  }
  // Tests and their fixtures are reviewed source, never published content.
  const unpublished = names.filter((name) => /^(?:test|scripts|src)\//u.test(name));
  if (unpublished.length > 0) fail(`${label} ships unpublished paths: ${unpublished.join(", ")}`);
  for (const name of names) {
    const bytes = entries.get(name);
    if (bytes.length !== expected[name].size || hash(bytes) !== expected[name].sha256) {
      fail(`${label} ${name} differs from the reviewed archive`);
    }
  }
  const manifest = JSON.parse(entries.get("package.json").toString("utf8"));
  const stripped = { ...manifest };
  if (allowManifestChanges) {
    for (const [key, value] of Object.entries(reference.manifestChanges)) {
      if (!sameJson(manifest[key], value)) fail(`${label} manifest ${key} must be ${JSON.stringify(value)}`);
      delete stripped[key];
    }
  }
  if (!sameJson(stripped, reference.reviewedArchive.manifest)) {
    fail(`${label} manifest differs from the reviewed manifest beyond ${Object.keys(reference.manifestChanges)}`);
  }
  return manifest;
}

function checkReviewedArchive(file) {
  const bytes = readFileSync(file);
  if (hash(bytes) !== reference.reviewedArchive.sha256) fail("Archive is not the reviewed archive");
  if (`sha512-${hash(bytes, "sha512", "base64")}` !== reference.reviewedArchive.integrity) {
    fail("Reviewed archive integrity does not match reference.json");
  }
  checkContents(readArchive(bytes), "Reviewed archive", false);
  console.log(`reference.json matches the reviewed archive ${reference.reviewedArchive.sha256}`);
}

// Source files that build and test the package: everything except the npm
// manifest, lockfile and generated or installed trees.
function sourceFiles(directory = packageDir) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    const name = relative(packageDir, path);
    if (["node_modules", "dist", "package.json", "package-lock.json"].includes(name)) return [];
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.isFile()) fail(`Unexpected source entry ${name}`);
    return [name];
  });
}

function recordReviewedArchive(file, sourceCommit) {
  if (!/^[0-9a-f]{40}$/u.test(sourceCommit ?? "")) fail("--source-commit must be the full 40-character platform commit");
  const bytes = readFileSync(file);
  const entries = readArchive(bytes);
  const manifest = JSON.parse(entries.get("package.json").toString("utf8"));
  const files = Object.fromEntries([...entries.keys()].filter((name) => name !== "package.json").sort()
    .map((name) => [name, { size: entries.get(name).length, sha256: hash(entries.get(name)) }]));
  const source = Object.fromEntries([...sourceFiles().sort(), baseConfig]
    .map((name) => [name, hash(readFileSync(join(packageDir, name)))]));
  const filename = `${manifest.name.slice(1).replace("/", "-")}-${manifest.version}.tgz`;
  writeFileSync(referencePath, `${JSON.stringify({
    $comment: reference.$comment,
    name: manifest.name,
    version: manifest.version,
    sourceCommit,
    tests: reference.tests,
    reviewedArchive: {
      filename, sha256: hash(bytes), integrity: `sha512-${hash(bytes, "sha512", "base64")}`, manifest, files,
    },
    manifestChanges: reference.manifestChanges,
    source,
    release: { filename, sha256: null, tarSha256: null },
  }, null, 2)}\n`);
  console.log(`Recorded ${manifest.name}@${manifest.version}. Check tests, then record the release digests.`);
}

function checkSource() {
  const names = [...sourceFiles(), baseConfig].sort();
  if (!sameJson(names, Object.keys(reference.source).sort())) fail("Source file list differs from the reviewed source");
  for (const [name, digest] of Object.entries(reference.source)) {
    if (hash(readFileSync(join(packageDir, name))) !== digest) fail(`${name} differs from the reviewed source`);
  }
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const { repository, ...rest } = manifest;
  if (!sameJson({ repository }, reference.manifestChanges) || !sameJson(rest, reference.reviewedArchive.manifest)) {
    fail("package.json must equal the reviewed manifest plus repository");
  }
  if (process.env.GITHUB_REPOSITORY &&
    repository.url !== `git+https://github.com/${process.env.GITHUB_REPOSITORY}.git`) {
    fail(`repository.url does not name ${process.env.GITHUB_REPOSITORY}`);
  }
  if (!/^[0-9a-f]{40}$/u.test(reference.sourceCommit ?? "")) fail("reference.json must name the exported platform commit");
  const expected = [reference.name, reference.version, reference.release.filename];
  if (!sameJson([manifest.name, manifest.version, `${manifest.name.slice(1).replace("/", "-")}-${manifest.version}.tgz`], expected)) {
    fail("reference.json names a different package, version or filename");
  }
}

function checkTests(temporary) {
  const report = join(temporary, "vitest.json");
  run("npm", ["test", "--", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`], packageDir);
  const result = JSON.parse(readFileSync(report, "utf8"));
  if (!result.success || result.numTotalTests !== reference.tests || result.numPassedTests !== reference.tests) {
    fail(`Expected ${reference.tests} passing tests, got ${result.numPassedTests}/${result.numTotalTests}`);
  }
}

function pack(temporary) {
  const destination = join(temporary, "pack");
  mkdirSync(destination);
  // npm 10 (bundled with Node 22) runs `prepare` during `npm pack` even with
  // `--ignore-scripts`. That would invoke `pnpm run build` and leave pnpm files in the
  // package directory. The build already ran above, so give npm a no-op script shell
  // and read the archive name from the fresh destination instead of npm's stdout.
  const noopShell = join(temporary, "noop-shell.sh");
  writeFileSync(noopShell, "#!/bin/sh\nexit 0\n");
  chmodSync(noopShell, 0o755);
  run(
    "npm",
    ["pack", "--ignore-scripts", "--script-shell", noopShell, "--pack-destination", destination],
    packageDir,
    true,
  );
  const packed = readdirSync(destination).filter((name) => name.endsWith(".tgz"));
  if (packed.length !== 1 || packed[0] !== reference.release.filename) {
    fail(`Unexpected npm pack filename ${packed.join(", ") || "(none)"}`);
  }
  return join(destination, packed[0]);
}

const consumerEsm = `import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as esm from "@atum-platform/app-protocol";
const require = createRequire(import.meta.url);
const cjs = require("@atum-platform/app-protocol");
if (JSON.stringify(Object.keys(cjs).sort()) !== JSON.stringify(Object.keys(esm).sort())) {
  throw new Error("CJS and ESM exports differ");
}
if (require("@atum-platform/app-protocol/package.json").version !== process.argv[2]) {
  throw new Error("wrong version");
}

function ed25519Pub(raw) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64url")]),
    format: "der",
    type: "spki",
  });
}

// 1. Vector manifests & subpath resolution
for (const manifestFile of [
  "@atum-platform/app-protocol/vectors/manifest.json",
  "@atum-platform/app-protocol/vectors/manifest-submission-v2.json",
]) {
  const manifest = require(manifestFile);
  for (const [file, pin] of Object.entries(manifest.files)) {
    const filePath = require.resolve("@atum-platform/app-protocol/vectors/" + file);
    const raw = readFileSync(filePath);
    const digest = createHash("sha256").update(raw).digest("hex");
    if (raw.byteLength !== pin.bytes || digest !== pin.sha256) {
      throw new Error("vector manifest mismatch for " + file);
    }
  }
}

const vectors = require("@atum-platform/app-protocol/vectors/bot-api-wire-1.json");
const launchV1 = require("@atum-platform/app-protocol/vectors/app-launch-v1.json");
const exchange = require("@atum-platform/app-protocol/vectors/app-launch-v2-exchange.json");
const lifecycleV2 = require("@atum-platform/app-protocol/vectors/lifecycle-v2.json");
const publicUrls = require("@atum-platform/app-protocol/vectors/public-urls.json");
const manageVec = require("@atum-platform/app-protocol/vectors/app-manage-v1.json");
const panelVec = require("@atum-platform/app-protocol/vectors/app-panel-v1.json");
const lookVec = require("@atum-platform/app-protocol/vectors/look-pack-v1.json");
const submissionV2Vec = require("@atum-platform/app-protocol/vectors/app-submission-v2.json");
const intakeV1Vec = require("@atum-platform/app-protocol/vectors/app-intake-v1.json");

function replayBehavioralVectors(mod, label) {
  let checked = 0;

  // 2. bot-api-wire-1 vectors
  for (const vector of vectors.cases) {
    if (vector.response.status === 200) {
      const method = mod.BotApiSupportedMethodSchema.parse(vector.request.method);
      mod.BotApiMethodRequestSchemas[method].parse(vector.request.body);
      mod.BotApiMethodResponseSchemas[method].parse(vector.response.body);
    } else {
      const error = mod.BotApiErrorSchema.parse(vector.response.body);
      if ((mod.classifyBotApiRejection(error.error_code, error.description)?.reason ?? null) !== vector.expect_reason) {
        throw new Error(label + " rejection mismatch: " + vector.name);
      }
    }
    checked += 1;
  }
  for (const { update } of Object.values(vectors.updates)) mod.BotApiUpdateSchema.parse(update);
  if (checked === 0) throw new Error(label + ": no bot-api vectors");

  // 3. app-launch-v1 vectors (audience read from signed frozen payload; negative example uses https://app.example)
  const launchV1Pub = ed25519Pub(launchV1.fixture_key.public_key_base64url);
  for (const f of launchV1.fixtures) {
    const routeId = f.subject === "linked" ? "readings" : "chat";
    const signedPayload = JSON.parse(Buffer.from(f.payload_base64url, "base64url").toString("utf8"));
    mod.parseAppLaunchEnvelope(
      {
        profile: mod.APP_LAUNCH_PROFILE,
        launch_id: f.launch_id,
        key_id: launchV1.fixture_key.key_id,
        signature: f.signature_base64url,
        payload_base64url: f.payload_base64url,
      },
      {
        issuer: signedPayload.issuer,
        audience: signedPayload.audience,
        appId: signedPayload.app_id,
        appVersionId: signedPayload.app_version_id,
        routeId,
        now: new Date("2026-09-02T10:00:30.000Z"),
        verify: (input, sig, keyId) =>
          keyId === launchV1.fixture_key.key_id && verify(null, input, launchV1Pub, Buffer.from(sig, "base64url")),
      },
    );
    checked += 1;
  }
  {
    const first = launchV1.fixtures[0];
    const signedPayload = JSON.parse(Buffer.from(first.payload_base64url, "base64url").toString("utf8"));
    let wrongAudienceThrew = false;
    try {
      mod.parseAppLaunchEnvelope(
        {
          profile: mod.APP_LAUNCH_PROFILE,
          launch_id: first.launch_id,
          key_id: launchV1.fixture_key.key_id,
          signature: first.signature_base64url,
          payload_base64url: first.payload_base64url,
        },
        {
          issuer: signedPayload.issuer,
          audience: "https://app.example",
          appId: signedPayload.app_id,
          appVersionId: signedPayload.app_version_id,
          routeId: "readings",
          now: new Date("2026-09-02T10:00:30.000Z"),
          verify: (input, sig, keyId) =>
            keyId === launchV1.fixture_key.key_id && verify(null, input, launchV1Pub, Buffer.from(sig, "base64url")),
        },
      );
    } catch {
      wrongAudienceThrew = true;
    }
    if (!wrongAudienceThrew) throw new Error(label + " launch-v1 accepted mismatched audience https://app.example");
  }

  // 4. app-launch-v2-exchange captured vectors
  const exPub = ed25519Pub(exchange.fixture_key.public_key_base64url);
  for (const step of [exchange.redeem, exchange.redeem_replay, exchange.redeem_changed_request, exchange.redeem_with_route]) {
    mod.BotApiMethodRequestSchemas.redeemLaunch.parse(step.request.body);
    mod.BotApiMethodResponseSchemas.redeemLaunch.parse(step.response.body);
    checked += 1;
  }
  for (const step of [exchange.authorize_true, exchange.authorize_false]) {
    mod.BotApiMethodRequestSchemas.authorizeLaunch.parse(step.request.body);
    mod.BotApiMethodResponseSchemas.authorizeLaunch.parse(step.response.body);
    checked += 1;
  }
  const verifiedV2 = mod.parseAppLaunchV2Envelope(exchange.redeem.response.body.result.wire, {
    issuer: exchange.expected.issuer,
    audience: exchange.expected.audience,
    appId: exchange.expected.app_id,
    appVersionId: exchange.expected.app_version_id,
    botId: exchange.expected.bot_id,
    routeId: exchange.expected.route_id,
    now: new Date(exchange.launches.primary.now),
    verify: (input, sig, keyId) =>
      keyId === exchange.fixture_key.key_id && verify(null, input, exPub, Buffer.from(sig, "base64url")),
  });
  if (verifiedV2.payload_utf8 !== exchange.launches.primary.payload_utf8) {
    throw new Error(label + " v2 exchange payload mismatch");
  }

  // 5. lifecycle-v2 vectors
  const lcPub = ed25519Pub(lifecycleV2.fixture_key.public_key_base64url);
  for (const f of lifecycleV2.fixtures) {
    const signedPayload = JSON.parse(Buffer.from(f.payload_base64url, "base64url").toString("utf8"));
    mod.parseLifecycleV2Envelope(
      {
        profile: mod.APP_LIFECYCLE_V2_PROFILE,
        event_id: f.event_id,
        key_id: lifecycleV2.fixture_key.key_id,
        signature: f.signature_base64url,
        payload_base64url: f.payload_base64url,
      },
      {
        issuer: signedPayload.issuer,
        audience: signedPayload.audience,
        appId: signedPayload.app_id,
        appVersionId: signedPayload.app_version_id,
        now: new Date("2026-08-20T05:03:00.000Z"),
        verify: (input, sig, keyId) =>
          keyId === lifecycleV2.fixture_key.key_id && verify(null, input, lcPub, Buffer.from(sig, "base64url")),
      },
    );
    checked += 1;
  }

  // 6. public-urls, manage, panel, and look-pack vectors
  for (const u of publicUrls.accept) mod.AppPublicUrlSchema.parse(u);
  for (const { value } of publicUrls.reject) {
    if (mod.AppPublicUrlSchema.safeParse(value).success) throw new Error(label + " public-urls accepted rejected URL: " + value);
  }
  for (const c of manageVec.cases) {
    if (mod.AppManageSchema.safeParse(c.value).success !== c.schema_valid) throw new Error(label + " manage schema mismatch: " + c.name);
    if (mod.appManageSchemaForRoutes(manageVec.routes, manageVec.open_route_id).safeParse(c.value).success !== c.routes_valid) {
      throw new Error(label + " manage routes mismatch: " + c.name);
    }
  }
  for (const c of panelVec.cases) {
    if (mod.AppPanelSchema.safeParse(c.value).success !== c.schema_valid) throw new Error(label + " panel schema mismatch: " + c.name);
    if (mod.appPanelSchemaForRoutes(panelVec.routes, panelVec.open_route_id).safeParse(c.value).success !== c.routes_valid) {
      throw new Error(label + " panel routes mismatch: " + c.name);
    }
  }
  for (const c of lookVec.svg_unsafe_cases.cases) {
    if (mod.sanitizeLookPackSvg(c.svg).success) throw new Error(label + " unsafe svg accepted: " + c.name);
  }
  for (const s of lookVec.submissions) {
    const assets = s.assets
      ? Object.fromEntries(s.assets.map((name) => [name, { bytes: Buffer.from(lookVec.assets[name].utf8, "utf8") }]))
      : undefined;
    const res = mod.validateLookPackSubmission(s.value, { ...(assets ? { assets } : {}), ...(s.ground_worst ? { groundWorst: s.ground_worst } : {}) });
    if (res.success !== s.expect_valid) throw new Error(label + " look-pack mismatch: " + s.name);
  }
  if (!mod.AppAboutSchema || !mod.AppSubmissionSchema || !mod.AppConformanceReportSchema) {
    throw new Error(label + " missing 0.2.0 schemas");
  }

  // 7. 0.3.0 app-submission-v2, app-intake-v1, and chat.tokens_dark smoke checks
  for (const [profileName, entry] of Object.entries(submissionV2Vec.submissions)) {
    const parsedSub = mod.AppSubmissionV2Schema.parse(entry.value);
    if (mod.appSubmissionV2Digest(parsedSub) !== entry.digest) {
      throw new Error(label + " submission-v2 digest mismatch: " + profileName);
    }
    if (mod.appSubmissionV2EndpointProfile(parsedSub) !== entry.endpoint_profile) {
      throw new Error(label + " submission-v2 endpoint_profile mismatch: " + profileName);
    }
    checked += 1;
  }
  for (const [reqName, reqBody] of Object.entries(intakeV1Vec.begin.requests)) {
    const parsedReq = mod.AppIntakeBeginRequestSchema.parse(reqBody);
    if (mod.appSubmissionBundleV2Id(parsedReq.manifest) !== parsedReq.manifest.bundle_id) {
      throw new Error(label + " intake-v1 bundle_id mismatch: " + reqName);
    }
    checked += 1;
  }
  const darkLookRes = mod.validateLookPackSubmission({
    profile: "atum.look-pack/1",
    name: { vi: "Mẫu", en: "Sample" },
    accent: { light: "#1D4ED8", dark: "#2563EB" },
    chat: {
      background: null,
      tokens: {
        colors: { foreground: "#151515", background: "#F7F6F2", owner_bubble: "#F0F1F5", app_bubble: "#FFFFFF", bubble_foreground: "#151515", border: "#DDDFE7" },
        radii: { owner_bubble: "xl-tail-end", app_bubble: "xl-tail-start", composer: "pill" },
        fonts: { ui: "be-vietnam-pro", body: "literata" },
        composer: { fill: "#FFFFFF", ink: "#151515", action: "#1D4ED8", action_ink: "#FFFFFF" },
      },
      tokens_dark: {
        colors: { foreground: "#F2F2F2", background: "#121318", owner_bubble: "#2A2D36", app_bubble: "#1E2028", bubble_foreground: "#F2F2F2", border: "#30333C" },
        radii: { owner_bubble: "xl-tail-end", app_bubble: "xl-tail-start", composer: "pill" },
        fonts: { ui: "be-vietnam-pro", body: "literata" },
        composer: { fill: "#1E2028", ink: "#F2F2F2", action: "#2563EB", action_ink: "#FFFFFF" },
      },
    },
    start_card: null,
    regions: {},
  });
  if (!darkLookRes.success || !darkLookRes.data.chat?.tokens_dark) {
    throw new Error(label + " chat.tokens_dark smoke failed");
  }
  checked += 1;

  // 8. 0.4.0 Bot API 1.6: chip_refresh update, ordered reportBinding, canonical subscription
  const hint = {
    update_id: 48213,
    chip_refresh: {
      chat: { id: 3141592653, type: "private", first_name: "Alex" },
      from: { id: 3141592653, is_bot: false, first_name: "Alex" },
      date: 1765731780, reason: "expired", revision: 4,
    },
  };
  mod.BotApiUpdateSchema.parse(hint);
  if (mod.BotApiUpdateSchema.safeParse({ ...hint, message: {} }).success) {
    throw new Error(label + " accepted a mixed chip_refresh update");
  }
  if (mod.BotApiUpdateSchema.safeParse({ ...hint, chip_refresh: { ...hint.chip_refresh, reason: "other" } }).success) {
    throw new Error(label + " accepted an unknown chip_refresh reason");
  }
  const report = { user_id: 3141592653, state: "linked", report_id: "test-report-000001", report_seq: 10 };
  mod.BotApiMethodRequestSchemas.reportBinding.parse(report);
  if (mod.BotApiMethodRequestSchemas.reportBinding.safeParse({ ...report, report_seq: 0 }).success) {
    throw new Error(label + " accepted report_seq 0");
  }
  mod.BotApiMethodResponseSchemas.reportBinding.parse({
    ok: true,
    result: { applied: true, stale: false, duplicate: false, binding_revision: 3, linked: true, link_confirmed: true },
  });
  const kinds = mod.BotApiAllowedUpdatesSchema.parse(["chip_refresh", "chip_dismiss", "message"]);
  if (JSON.stringify(kinds) !== JSON.stringify(["message", "chip_dismiss", "chip_refresh"])) {
    throw new Error(label + " allowed_updates order is not canonical");
  }
  if (mod.classifyBotApiRejection(409, "Conflict: report_seq_conflict")?.reason !== "report_seq_conflict") {
    throw new Error(label + " report_seq_conflict is not classified");
  }
  checked += 1;
  return checked;
}

const esmChecked = replayBehavioralVectors(esm, "ESM");
const cjsChecked = replayBehavioralVectors(cjs, "CJS");
if (esmChecked !== cjsChecked) throw new Error("ESM/CJS checked count mismatch");
console.log("consumer: replayed " + esmChecked + " vectors via ESM and " + cjsChecked + " vectors via CJS");
`;

const consumerTs = `import {
  AppConformanceReportSchema,
  AppIntakeBeginRequestSchema,
  AppSubmissionBundleV2Schema,
  AppSubmissionSchema,
  AppSubmissionV2Schema,
  BotApiMethodRequestSchemas,
  appSubmissionBundleV2Id,
  appSubmissionV2Digest,
  classifyBotApiRejection,
  parseAppLaunchEnvelope,
  parseAppLaunchV2Envelope,
  parseLifecycleV2Envelope,
  sanitizeLookPackSvg,
  validateLookPackSubmission,
  type AppConformanceReport,
  type AppIntakeBeginRequest,
  type AppSubmission,
  type AppSubmissionBundleV2,
  type AppSubmissionV2,
  type BotApiRejectionReason,
} from "@atum-platform/app-protocol";
const body = BotApiMethodRequestSchemas.sendMessage.parse({ chat_id: 101, text: "Ready" });
const authBody = BotApiMethodRequestSchemas.authorizeLaunch.parse({
  launch_id: "3cc26fce-d137-431a-8d22-356e47e55250",
});
const reason: BotApiRejectionReason | undefined = classifyBotApiRejection(400, "Bad Request: can't parse entities")?.reason;
export const sample: [
  string,
  string,
  BotApiRejectionReason | undefined,
  typeof parseAppLaunchEnvelope,
  typeof parseAppLaunchV2Envelope,
  typeof parseLifecycleV2Envelope,
  typeof validateLookPackSubmission,
  typeof sanitizeLookPackSvg,
  typeof AppSubmissionSchema,
  typeof AppSubmissionV2Schema,
  typeof AppSubmissionBundleV2Schema,
  typeof AppIntakeBeginRequestSchema,
  typeof AppConformanceReportSchema,
  typeof appSubmissionV2Digest,
  typeof appSubmissionBundleV2Id,
  AppSubmission | null,
  AppSubmissionV2 | null,
  AppSubmissionBundleV2 | null,
  AppIntakeBeginRequest | null,
  AppConformanceReport | null,
] = [
  body.text,
  authBody.launch_id,
  reason,
  parseAppLaunchEnvelope,
  parseAppLaunchV2Envelope,
  parseLifecycleV2Envelope,
  validateLookPackSubmission,
  sanitizeLookPackSvg,
  AppSubmissionSchema,
  AppSubmissionV2Schema,
  AppSubmissionBundleV2Schema,
  AppIntakeBeginRequestSchema,
  AppConformanceReportSchema,
  appSubmissionV2Digest,
  appSubmissionBundleV2Id,
  null,
  null,
  null,
  null,
  null,
];
`;

function smoke(archive, temporary) {
  const consumer = join(temporary, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--ignore-scripts", "--no-package-lock", "--save-exact", archive], consumer);
  const expectedDeps = reference.reviewedArchive.manifest.dependencies ?? {};
  const allowedRuntimeDeps = new Set(["zod", "@noble/hashes"]);
  for (const [depName, expectedVersion] of Object.entries(expectedDeps)) {
    if (!allowedRuntimeDeps.has(depName)) {
      fail(`Unexpected runtime dependency ${depName} outside allowlist`);
    }
    const installed = JSON.parse(readFileSync(join(consumer, "node_modules", ...depName.split("/"), "package.json"), "utf8")).version;
    if (installed !== expectedVersion) fail(`Consumer resolved ${depName} ${installed} (expected ${expectedVersion})`);
  }
  writeFileSync(join(consumer, "smoke.mjs"), consumerEsm);
  run(process.execPath, ["smoke.mjs", reference.version], consumer);
  const tsc = join(packageDir, "node_modules/typescript/bin/tsc");
  writeFileSync(join(consumer, "index.ts"), consumerTs);
  for (const [module, resolution] of [["nodenext", "nodenext"], ["preserve", "bundler"]]) {
    writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
      compilerOptions: { module, moduleResolution: resolution, target: "es2022", strict: true, noEmit: true, types: [] },
      files: ["index.ts"],
    }));
    run(process.execPath, [tsc, "-p", "tsconfig.json"], consumer);
  }
  writeFileSync(join(consumer, "index.cts"), consumerTs);
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true, noEmit: true, types: [] },
    files: ["index.cts"],
  }));
  run(process.execPath, [tsc, "-p", "tsconfig.json"], consumer);
  console.log("consumer: types resolve for ESM, CommonJS and bundler resolution");
}

function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" },
    "check-reviewed-archive": { type: "string" },
    "record-reviewed-archive": { type: "string" },
    "source-commit": { type: "string" },
  } });
  if (values["check-reviewed-archive"]) return checkReviewedArchive(resolve(values["check-reviewed-archive"]));
  if (values["record-reviewed-archive"]) {
    return recordReviewedArchive(resolve(values["record-reviewed-archive"]), values["source-commit"]);
  }

  const reviewedVersion = process.env.APP_PROTOCOL_VERSION;
  const reviewedDigest = process.env.APP_PROTOCOL_SHA256;
  if (reviewedVersion !== undefined && reviewedVersion !== reference.version) fail("Reviewed version does not match");
  if (reviewedDigest !== undefined && reviewedDigest !== reference.release.sha256) fail("Reviewed digest does not match reference.json");

  const temporary = mkdtempSync(join(tmpdir(), "app-protocol-release-"));
  try {
    checkSource();
    run("npm", ["run", "build"], packageDir);
    run("npm", ["run", "typecheck"], packageDir);
    checkTests(temporary);
    const archive = pack(temporary);
    const bytes = readFileSync(archive);
    checkContents(readArchive(bytes), "Packed archive", true);
    const digest = hash(bytes);
    const tarDigest = hash(gunzipSync(bytes));
    console.log(`packed ${reference.release.filename} sha256 ${digest} (tar ${tarDigest})`);
    // The tar stream is stable across npm versions; gzip bytes also depend on
    // the zlib bundled with Node.js, so reproduce with the workflow's Node.js.
    if (tarDigest !== reference.release.tarSha256) {
      fail(`Packed tar digest differs from reference.json release.tarSha256 ${reference.release.tarSha256}`);
    }
    if (digest !== reference.release.sha256) {
      fail(`Packed digest differs from reference.json release.sha256 ${reference.release.sha256} (use Node.js 24.21.0)`);
    }
    smoke(archive, temporary);
    if (values.out) {
      const out = resolve(values.out);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, reference.release.filename), bytes);
      writeFileSync(join(out, "SHA256SUMS"), `${digest}  ${reference.release.filename}\n`);
      console.log(`wrote ${join(out, reference.release.filename)}`);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

main();
