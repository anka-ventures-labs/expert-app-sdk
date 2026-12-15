#!/usr/bin/env node
// Builds and packs the standalone 3-archive pre-npm bootstrap bundle for
// @anka-ventures/expert-atum-devkit inside the expert-app-sdk repository:
//   1. @atum-platform/app-protocol (strict --protocol-archive release mode OR --local-pack)
//   2. @anka-ventures/expert-atum
//   3. @anka-ventures/expert-atum-devkit
//
// Usage:
//   node scripts/build-devkit-bootstrap.mjs --out DIR [--local-pack | --protocol-archive FILE.tgz]
//   Optional: --skip-build (use existing built dist/)
//             --reference FILE (override release/app-protocol/reference.json for testing)

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

const repoRoot = resolve(import.meta.dirname, "..");
const defaultReferencePath = join(repoRoot, "release", "app-protocol", "reference.json");
const protocolPackageDir = join(repoRoot, "release", "app-protocol", "package");
const baseConfigRelative = "../../tsconfig.base.json";

function fail(message) {
  throw new Error(message);
}

function hash(bytes, algorithm = "sha256", encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

function integrityOf(bytes) {
  return `sha512-${hash(bytes, "sha512", "base64")}`;
}

function sameJson(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function run(command, args, cwd, capture = false) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
}

// Minimal ustar reader matching release/app-protocol/verify.mjs semantics.
function readArchiveEntries(bytes) {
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
  return { tar, entries };
}

function checkProtocolArchiveContents(entries, reference, label) {
  const expected = reference.reviewedArchive.files;
  const names = [...entries.keys()].filter((name) => name !== "package.json").sort();
  if (!sameJson(names, Object.keys(expected).sort()) || !entries.has("package.json")) {
    fail(`${label}: file list differs from reference.json reviewedArchive.files`);
  }
  for (const name of names) {
    const bytes = entries.get(name);
    if (bytes.length !== expected[name].size || hash(bytes) !== expected[name].sha256) {
      fail(`${label}: ${name} content hash or size differs from reference.json`);
    }
  }
  const manifest = JSON.parse(entries.get("package.json").toString("utf8"));
  const stripped = { ...manifest };
  for (const [key, value] of Object.entries(reference.manifestChanges)) {
    if (!sameJson(manifest[key], value)) {
      fail(`${label}: manifest ${key} differs from reference.json manifestChanges`);
    }
    delete stripped[key];
  }
  if (!sameJson(stripped, reference.reviewedArchive.manifest)) {
    fail(`${label}: manifest differs from reference.json reviewedArchive.manifest`);
  }
  return manifest;
}

function protocolSourceFiles(directory = protocolPackageDir) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    const rel = relative(protocolPackageDir, fullPath);
    if (["node_modules", "dist", "package.json", "package-lock.json"].includes(rel)) return [];
    if (entry.isDirectory()) return protocolSourceFiles(fullPath);
    if (!entry.isFile()) fail(`Unexpected protocol source entry ${rel}`);
    return [rel];
  });
}

function verifyProtocolSource(reference) {
  const names = [...protocolSourceFiles(), baseConfigRelative].sort();
  if (!sameJson(names, Object.keys(reference.source).sort())) {
    fail("Protocol source file list differs from reference.json");
  }
  for (const [name, digest] of Object.entries(reference.source)) {
    if (hash(readFileSync(join(protocolPackageDir, name))) !== digest) {
      fail(`Protocol source ${name} differs from reference.json`);
    }
  }
  const manifest = JSON.parse(readFileSync(join(protocolPackageDir, "package.json"), "utf8"));
  const { repository, ...rest } = manifest;
  if (!sameJson({ repository }, reference.manifestChanges) || !sameJson(rest, reference.reviewedArchive.manifest)) {
    fail("Protocol package.json differs from reference.json reviewed manifest + manifestChanges");
  }
}

function prepareProtocolRelease(archivePath, reference, outDir) {
  const resolved = resolve(archivePath);
  const bytes = readFileSync(resolved);
  const sha256 = hash(bytes);
  const { tar, entries } = readArchiveEntries(bytes);
  const tarSha256 = hash(tar);

  if (sha256 !== reference.release.sha256) {
    fail(
      `Release protocol archive sha256 ${sha256} does not match reference.json release.sha256 ${reference.release.sha256}`,
    );
  }
  if (tarSha256 !== reference.release.tarSha256) {
    fail(
      `Release protocol archive tarSha256 ${tarSha256} does not match reference.json release.tarSha256 ${reference.release.tarSha256}`,
    );
  }
  const manifest = checkProtocolArchiveContents(entries, reference, "Release protocol archive");
  const filename = reference.release.filename;
  if (basename(resolved) !== filename) {
    // Copy under the canonical release filename so manifests stay deterministic.
  }
  copyFileSync(resolved, join(outDir, filename));
  return {
    name: manifest.name,
    version: manifest.version,
    filename,
    sha256,
    integrity: integrityOf(bytes),
    tarSha256,
    mode: "release",
  };
}

// `npm pack` writes the tarball into npm's content-addressed cache. Parallel runs
// pack byte-identical archives, and npm 10 (Node 22) fails the second writer with
// EEXIST on the shared ~/.npm cache, so every run packs into its own cache directory.
function packCacheDir(temporary) {
  return join(temporary, "npm-pack-cache");
}

function prepareProtocolLocalPack(reference, outDir, temporary, skipProtocolTests) {
  verifyProtocolSource(reference);
  // Isolate build & pack in a temp copy so concurrent runs never race on
  // release/app-protocol/package/dist and never dirty the working tree.
  const workReleaseDir = join(temporary, "release");
  const workPkgDir = join(workReleaseDir, "app-protocol", "package");
  mkdirSync(join(workReleaseDir, "app-protocol"), { recursive: true });
  copyFileSync(join(repoRoot, "release", "tsconfig.base.json"), join(workReleaseDir, "tsconfig.base.json"));
  cpSync(protocolPackageDir, workPkgDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(protocolPackageDir, src);
      return rel !== "node_modules" && rel !== "dist";
    },
  });
  const existingNodeModules = join(protocolPackageDir, "node_modules");
  if (existsSync(existingNodeModules)) {
    symlinkSync(existingNodeModules, join(workPkgDir, "node_modules"), "dir");
  } else {
    run("npm", ["ci", "--ignore-scripts"], workPkgDir);
  }
  run("npm", ["run", "build"], workPkgDir);
  run("npm", ["run", "typecheck"], workPkgDir);
  if (!skipProtocolTests) {
    const report = join(temporary, "app-protocol-vitest.json");
    run(
      "npm",
      ["test", "--", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`],
      workPkgDir,
    );
    const result = JSON.parse(readFileSync(report, "utf8"));
    if (!result.success || result.numTotalTests !== reference.tests || result.numPassedTests !== reference.tests) {
      fail(`Expected ${reference.tests} passing app-protocol tests, got ${result.numPassedTests}/${result.numTotalTests}`);
    }
  }
  const packDir = join(temporary, "protocol-pack");
  mkdirSync(packDir, { recursive: true });
  // npm 10 (bundled with Node 22) still runs `prepare` inside pacote's DirFetcher
  // even when `--ignore-scripts` is passed, which would otherwise invoke `pnpm run build`
  // on runners without pnpm and pollute `--json` stdout. Build has already run above,
  // so pass a no-op script-shell and read the archive directly from the fresh packDir.
  const noopShell = join(temporary, "noop-shell.sh");
  writeFileSync(noopShell, "#!/bin/sh\nexit 0\n");
  chmodSync(noopShell, 0o755);
  run(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--script-shell",
      noopShell,
      "--cache",
      packCacheDir(temporary),
      "--pack-destination",
      packDir,
    ],
    workPkgDir,
    true,
  );
  const packedFiles = readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
  if (packedFiles.length !== 1 || packedFiles[0] !== reference.release.filename) {
    fail(`Unexpected app-protocol pack filename ${packedFiles.join(", ") || "(none)"}`);
  }
  const packedPath = join(packDir, packedFiles[0]);
  const bytes = readFileSync(packedPath);
  const { tar, entries } = readArchiveEntries(bytes);
  const tarSha256 = hash(tar);
  if (tarSha256 !== reference.release.tarSha256) {
    fail(
      `Local-pack protocol tarSha256 ${tarSha256} differs from reference.json release.tarSha256 ${reference.release.tarSha256}`,
    );
  }
  const manifest = checkProtocolArchiveContents(entries, reference, "Local-pack protocol archive");
  const filename = reference.release.filename;
  writeFileSync(join(outDir, filename), bytes);
  return {
    name: manifest.name,
    version: manifest.version,
    filename,
    sha256: hash(bytes),
    integrity: integrityOf(bytes),
    tarSha256,
    mode: "local-pack",
  };
}

function packWorkspace(workspace, outDir, temporary) {
  const output = run(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--workspace",
      workspace,
      "--json",
      "--cache",
      packCacheDir(temporary),
      "--pack-destination",
      outDir,
    ],
    repoRoot,
    true,
  );
  const parsed = JSON.parse(output);
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0]?.filename) {
    fail(`Unexpected npm pack result for ${workspace}`);
  }
  const filename = parsed[0].filename;
  const archivePath = join(outDir, filename);
  const bytes = readFileSync(archivePath);
  const { entries } = readArchiveEntries(bytes);
  if (!entries.has("package.json")) {
    fail(`${workspace} archive is missing package.json`);
  }
  const manifest = JSON.parse(entries.get("package.json").toString("utf8"));
  return {
    name: manifest.name,
    version: manifest.version,
    filename,
    sha256: hash(bytes),
    integrity: integrityOf(bytes),
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      "protocol-archive": { type: "string" },
      "local-pack": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      "skip-protocol-tests": { type: "boolean", default: false },
      reference: { type: "string" },
    },
  });

  if (!values.out) {
    fail("Usage: node scripts/build-devkit-bootstrap.mjs --out DIR [--local-pack | --protocol-archive FILE.tgz]");
  }
  if (values["protocol-archive"] && values["local-pack"]) {
    fail("Specify either --protocol-archive or --local-pack, not both");
  }

  const outDir = resolve(values.out);
  const referencePath = values.reference ? resolve(values.reference) : defaultReferencePath;
  const reference = JSON.parse(readFileSync(referencePath, "utf8"));
  mkdirSync(outDir, { recursive: true });

  const temporary = mkdtempSync(join(tmpdir(), "atum-devkit-bootstrap-"));
  try {
    if (!values["skip-build"]) {
      run("npm", ["run", "build:runtime"], repoRoot);
      run("npm", ["run", "build:atum"], repoRoot);
      run("npm", ["run", "build:devkit"], repoRoot);
    }

    const protocol = values["protocol-archive"]
      ? prepareProtocolRelease(values["protocol-archive"], reference, outDir)
      : prepareProtocolLocalPack(reference, outDir, temporary, Boolean(values["skip-protocol-tests"]));

    const adapter = packWorkspace("packages/atum", outDir, temporary);
    const devkit = packWorkspace("packages/atum-devkit", outDir, temporary);

    const manifest = {
      profile: "atum.devkit-bootstrap-manifest/1",
      protocol_mode: protocol.mode,
      generated_at: new Date().toISOString(),
      packages: {
        protocol,
        adapter,
        devkit,
      },
    };

    const manifestPath = join(outDir, "BOOTSTRAP-MANIFEST.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ outDir, manifestPath, protocol_mode: protocol.mode, packages: manifest.packages }, null, 2)}\n`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

main();
