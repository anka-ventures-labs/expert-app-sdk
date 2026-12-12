// Verifies the isolated @atum-platform/app-protocol release against the
// reviewed contract in reference.json, then packs the archive to publish.
//
//   node release/app-protocol/verify.mjs [--out DIR]
//   node release/app-protocol/verify.mjs --check-reviewed-archive FILE.tgz
//   node release/app-protocol/verify.mjs --record-reviewed-archive FILE.tgz
//
// --record-reviewed-archive rewrites reference.json for a newly reviewed
// archive and source; then record the release digests a verify run prints.
//
// Run `npm ci --ignore-scripts` in release/app-protocol/package first. With
// APP_PROTOCOL_VERSION and APP_PROTOCOL_SHA256 set, the packed archive must
// also match those reviewed values.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function recordReviewedArchive(file) {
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
  const [result] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", destination], packageDir, true));
  if (result?.filename !== reference.release.filename) fail(`Unexpected npm pack filename ${result?.filename}`);
  return join(destination, result.filename);
}

const consumerEsm = `import { createRequire } from "node:module";
import { BotApiErrorSchema, BotApiMethodRequestSchemas, BotApiMethodResponseSchemas, BotApiSupportedMethodSchema,
  BotApiUpdateSchema, classifyBotApiRejection } from "@atum-platform/app-protocol";
const require = createRequire(import.meta.url);
const vectors = require("@atum-platform/app-protocol/vectors/bot-api-wire-1.json");
const cjs = require("@atum-platform/app-protocol");
const esm = await import("@atum-platform/app-protocol");
if (JSON.stringify(Object.keys(cjs).sort()) !== JSON.stringify(Object.keys(esm).sort())) throw new Error("CJS and ESM exports differ");
if (require("@atum-platform/app-protocol/package.json").version !== process.argv[2]) throw new Error("wrong version");
let checked = 0;
for (const vector of vectors.cases) {
  if (vector.response.status === 200) {
    const method = BotApiSupportedMethodSchema.parse(vector.request.method);
    BotApiMethodRequestSchemas[method].parse(vector.request.body);
    BotApiMethodResponseSchemas[method].parse(vector.response.body);
  } else {
    const error = BotApiErrorSchema.parse(vector.response.body);
    if ((classifyBotApiRejection(error.error_code, error.description)?.reason ?? null) !== vector.expect_reason) {
      throw new Error("rejection mismatch: " + vector.name);
    }
  }
  checked += 1;
}
for (const { update } of Object.values(vectors.updates)) BotApiUpdateSchema.parse(update);
if (checked === 0) throw new Error("no vectors");
console.log("consumer: " + checked + " vectors via ESM and CJS");
`;

const consumerTs = `import { BotApiMethodRequestSchemas, classifyBotApiRejection, type BotApiRejectionReason } from "@atum-platform/app-protocol";
const body = BotApiMethodRequestSchemas.sendMessage.parse({ chat_id: 101, text: "Ready" });
const reason: BotApiRejectionReason | undefined = classifyBotApiRejection(400, "Bad Request: can't parse entities")?.reason;
export const sample: [string, BotApiRejectionReason | undefined] = [body.text, reason];
`;

function smoke(archive, temporary) {
  const consumer = join(temporary, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--ignore-scripts", "--no-package-lock", "--save-exact", archive], consumer);
  const zod = JSON.parse(readFileSync(join(consumer, "node_modules/zod/package.json"), "utf8")).version;
  if (zod !== reference.reviewedArchive.manifest.dependencies.zod) fail(`Consumer resolved zod ${zod}`);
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
  } });
  if (values["check-reviewed-archive"]) return checkReviewedArchive(resolve(values["check-reviewed-archive"]));
  if (values["record-reviewed-archive"]) return recordReviewedArchive(resolve(values["record-reviewed-archive"]));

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
