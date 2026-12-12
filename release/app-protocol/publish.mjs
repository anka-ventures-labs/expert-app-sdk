// Publishes the verified @atum-platform/app-protocol archive from the
// release workflow with GitHub OIDC trusted publishing and provenance.
//
//   node release/app-protocol/publish.mjs DIR [--dry-run]
//
// DIR holds the archive and SHA256SUMS written by verify.mjs --out. The
// archive must match APP_PROTOCOL_VERSION, APP_PROTOCOL_SHA256 and
// reference.json. A rerun skips the version when the registry already holds
// the identical archive and stops when it holds different bytes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const registry = "https://registry.npmjs.org";
const reference = JSON.parse(readFileSync(join(import.meta.dirname, "reference.json"), "utf8"));

function hash(bytes, algorithm, encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean" } } });
if (positionals.length !== 1) throw new Error("Usage: node release/app-protocol/publish.mjs DIR [--dry-run]");
const directory = resolve(positionals[0]);
const { name, version } = reference;
const { filename, sha256 } = reference.release;

if (process.env.APP_PROTOCOL_VERSION !== version || process.env.APP_PROTOCOL_SHA256 !== sha256) {
  throw new Error("Reviewed version and digest must match reference.json");
}
const files = readdirSync(directory).sort();
if (JSON.stringify(files) !== JSON.stringify(["SHA256SUMS", filename].sort())) {
  throw new Error(`Expected only ${filename} and SHA256SUMS in ${directory}`);
}
const bytes = readFileSync(join(directory, filename));
if (readFileSync(join(directory, "SHA256SUMS"), "utf8") !== `${sha256}  ${filename}\n` || hash(bytes, "sha256") !== sha256) {
  throw new Error(`SHA-256 check failed for ${filename}`);
}
const integrity = `sha512-${hash(bytes, "sha512", "base64")}`;
const shasum = hash(bytes, "sha1");

const response = await fetch(`${registry}/${name.replace("/", "%2f")}/${version}`, {
  redirect: "error",
  signal: AbortSignal.timeout(15_000),
});
if (response.ok) {
  const metadata = await response.json();
  const dist = metadata.dist ?? {};
  if (metadata.name !== name || metadata.version !== version || dist.integrity !== integrity ||
    (dist.shasum !== undefined && dist.shasum !== shasum)) {
    throw new Error(`Registry already holds different bytes for ${name}@${version}`);
  }
  console.log(`Skip ${name}@${version} (identical archive already published)`);
  process.exit(0);
}
if (response.status !== 404) throw new Error(`Registry lookup failed (HTTP ${response.status})`);

console.log(`${values["dry-run"] ? "Would publish" : "Publishing"} ${name}@${version} sha256 ${sha256}`);
const result = spawnSync("npm", [
  "publish", join(directory, filename), "--registry", registry, `--@atum-platform:registry=${registry}`,
  "--access", "public", "--tag", "latest", "--provenance", "--ignore-scripts",
  ...(values["dry-run"] ? ["--dry-run"] : []), "--loglevel=notice", "--logs-max=0",
], { stdio: "inherit" });
if (result.status !== 0) {
  throw new Error(`npm publish failed (${result.status ?? result.signal ?? "could not start npm"})`);
}
