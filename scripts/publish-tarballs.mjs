import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const registry = "https://registry.npmjs.org";
const packages = ["runtime", "commerce", "workflows", "telegram", "zalo", "react", "consent", "memory", "atum", "atum-devkit"];
const usage = "Usage: node scripts/publish-tarballs.mjs DIR [--dry-run] [--provenance | --otp CODE]";

function options() {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean" },
        provenance: { type: "boolean" },
        otp: { type: "string" },
      },
    });
    if (positionals.length === 1 && !(values.provenance && values.otp !== undefined)) {
      return { directory: resolve(positionals[0]), ...values };
    }
  } catch {
    // Argument parser errors can contain credential values.
  }
  throw new Error(usage);
}

function hash(bytes, algorithm, encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

function verifyTarballs(directory) {
  const filenames = readdirSync(directory).filter((file) => file.endsWith(".tgz"));
  const checksums = readFileSync(join(directory, "SHA256SUMS"), "utf8").trim().split("\n");
  if (filenames.length !== packages.length || checksums.length !== packages.length) {
    throw new Error(`Expected exactly ${packages.length} tarballs and SHA-256 entries`);
  }

  return packages.map((workspace) => {
    const { name, version } = JSON.parse(readFileSync(
      join(import.meta.dirname, "..", "packages", workspace, "package.json"), "utf8",
    ));
    const filename = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
    const path = join(directory, filename);
    const bytes = readFileSync(path);
    if (!checksums.includes(`${hash(bytes, "sha256")}  ${filename}`)) {
      throw new Error(`SHA-256 check failed for ${filename}`);
    }

    const manifest = JSON.parse(execFileSync("tar", ["-xOzf", path, "package/package.json"]));
    if (manifest.name !== name || manifest.version !== version || manifest.private) {
      throw new Error(`Unexpected package metadata in ${filename}`);
    }
    return {
      name, version, path,
      integrity: `sha512-${hash(bytes, "sha512", "base64")}`,
      shasum: hash(bytes, "sha1"),
    };
  });
}

async function alreadyPublished({ name, version, integrity, shasum }) {
  const spec = `${name}@${version}`;
  const url = `${registry}/${name.replace("/", "%2f")}/${version}`;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Registry lookup failed for ${spec} (HTTP ${response.status})`);

  const metadata = await response.json();
  const dist = metadata.dist;
  const matches = dist?.integrity === undefined
    ? dist?.shasum === shasum
    : dist.integrity === integrity && (dist.shasum === undefined || dist.shasum === shasum);
  if (metadata.name !== name || metadata.version !== version || !matches) {
    throw new Error(`Registry tarball for ${spec} differs from the verified archive`);
  }
  return true;
}

const { directory, provenance, otp, "dry-run": dryRun } = options();
const pending = [];
for (const tarball of verifyTarballs(directory)) {
  if (await alreadyPublished(tarball)) {
    console.log(`Skip ${tarball.name}@${tarball.version} (identical tarball already published)`);
  } else {
    pending.push(tarball);
  }
}

for (const { name, version, path } of pending) {
  const spec = `${name}@${version}`;
  console.log(`${dryRun ? "Would publish" : "Publishing"} ${spec}`);
  if (dryRun) continue;

  const env = { ...process.env };
  if (otp !== undefined) env.npm_config_otp = otp;
  const scope = name.split("/")[0];
  const result = spawnSync("npm", [
    "publish", path, "--registry", registry, `--${scope}:registry=${registry}`,
    "--access", "public", "--ignore-scripts", "--workspaces=false",
    provenance ? "--provenance" : "--provenance=false", "--loglevel=notice", "--logs-max=0",
  ], { env, stdio: "inherit" });
  if (result.status !== 0) {
    const reason = result.status ?? result.signal ?? "could not start npm";
    throw new Error(`npm publish failed for ${spec} (${reason})`);
  }
}
