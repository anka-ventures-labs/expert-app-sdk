import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPathInside, resolveAppLocalPackage } from "../src/protocol.js";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const buildBootstrapScript = join(repoRoot, "scripts", "build-devkit-bootstrap.mjs");
const protocolReferencePath = join(repoRoot, "release", "app-protocol", "reference.json");

const execFileAsync = promisify(execFile);

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function runAsync(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
  });
  return stdout;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha512Sri(bytes: Buffer): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function sha1Hex(bytes: Buffer): string {
  return createHash("sha1").update(bytes).digest("hex");
}

function packDirectory(dir: string, outDir: string): { filename: string; path: string; manifest: Record<string, unknown> } {
  const out = run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", outDir], dir);
  const parsed = JSON.parse(out) as [{ filename: string }];
  const filename = parsed[0].filename;
  const fullPath = join(outDir, filename);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  return { filename, path: fullPath, manifest };
}

interface LocalRegistryHandle {
  readonly url: string;
  close(): Promise<void>;
}

interface RegistryPackageSpec {
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly manifest: Record<string, unknown>;
  readonly alternatePathAfterFirstFetch?: string | undefined;
}

function repackDistinctGzip(sourceTgzPath: string, outTgzPath: string): { path: string; integrity: string } {
  const origBytes = readFileSync(sourceTgzPath);
  const origIntegrity = sha512Sri(origBytes);
  const tarBytes = gunzipSync(origBytes);
  // Try compression level 1 first; fall back to level 0 (store) if needed so bytes and SRI strictly differ
  // while the tar payload and package version remain identical.
  let distinctBytes = gzipSync(tarBytes, { level: 1 });
  if (sha512Sri(distinctBytes) === origIntegrity) {
    distinctBytes = gzipSync(tarBytes, { level: 0 });
  }
  const newIntegrity = sha512Sri(distinctBytes);
  if (newIntegrity === origIntegrity) {
    throw new Error(`Failed to produce distinct gzip bytes for ${sourceTgzPath}`);
  }
  writeFileSync(outTgzPath, distinctBytes);
  return { path: outTgzPath, integrity: newIntegrity };
}

async function startLocalRegistry(tarballs: readonly RegistryPackageSpec[]): Promise<LocalRegistryHandle> {
  const byName = new Map<
    string,
    {
      name: string;
      version: string;
      bytes: Buffer;
      altBytes: Buffer | null;
      fetchCount: number;
      filename: string;
      manifest: Record<string, unknown>;
    }
  >();
  const byFile = new Map<string, { primary: Buffer; alt: Buffer | null; fetchCount: number }>();

  for (const item of tarballs) {
    const bytes = readFileSync(item.path);
    const altBytes = item.alternatePathAfterFirstFetch ? readFileSync(item.alternatePathAfterFirstFetch) : null;
    const safeFilename = `${item.name.replace(/^@/u, "").replace("/", "-")}-${item.version}.tgz`;
    byName.set(item.name, {
      name: item.name,
      version: item.version,
      bytes,
      altBytes,
      fetchCount: 0,
      filename: safeFilename,
      manifest: item.manifest,
    });
    byFile.set(safeFilename, { primary: bytes, alt: altBytes, fetchCount: 0 });
  }

  let baseUrl = "";
  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/tarballs/")) {
      const file = reqUrl.pathname.slice("/tarballs/".length);
      const fileEntry = byFile.get(file);
      if (!fileEntry) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      fileEntry.fetchCount += 1;
      const bytes =
        fileEntry.alt && fileEntry.fetchCount > 1 ? fileEntry.alt : fileEntry.primary;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(bytes);
      return;
    }

    const pkgName = decodeURIComponent(reqUrl.pathname.slice(1));
    const entry = byName.get(pkgName);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    entry.fetchCount += 1;
    const activeBytes = entry.altBytes && entry.fetchCount > 1 ? entry.altBytes : entry.bytes;

    const versionMeta = {
      ...entry.manifest,
      name: entry.name,
      version: entry.version,
      dist: {
        tarball: `${baseUrl}/tarballs/${entry.filename}`,
        shasum: sha1Hex(activeBytes),
        integrity: sha512Sri(activeBytes),
      },
    };
    const doc = {
      name: entry.name,
      "dist-tags": { latest: entry.version },
      versions: { [entry.version]: versionMeta },
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(doc));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind local registry");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

describe("outside-SDK isolated bootstrap, verify, handoff and doctor", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-outside-sdk-"));
  const bootstrapLocalDir = join(workRoot, "bootstrap-local");
  const installerDir = join(workRoot, "installer");

  beforeAll(() => {
    // Build the 3-archive bootstrap bundle inside S in local-pack mode.
    run(
      process.execPath,
      [buildBootstrapScript, "--out", bootstrapLocalDir, "--skip-build", "--skip-protocol-tests", "--local-pack"],
      repoRoot,
    );

    // Install ONLY the packed devkit outside S (zero parent node_modules, zero workspaces).
    mkdirSync(installerDir, { recursive: true });
    writeFileSync(
      join(installerDir, "package.json"),
      JSON.stringify({ name: "isolated-installer", private: true, type: "module" }),
    );
    const manifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as { packages: { devkit: { filename: string } } };
    run(
      "npm",
      ["install", "--ignore-scripts", "--no-package-lock", join(bootstrapLocalDir, manifest.packages.devkit.filename)],
      installerDir,
    );
  }, 120_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  });

  it("scaffolds outside S in local-pack mode, installs cleanly via npm ci, verifies L1/L2, and blocks handoff", () => {
    const appDir = join(workRoot, "app-local-pack");
    const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");

    run(
      devkitBin,
      [
        "init",
        appDir,
        "--bootstrap-dir",
        bootstrapLocalDir,
        "--slug",
        "alpha-app",
        "--name",
        "Alpha App",
        "--origin",
        "https://alpha.example.test",
      ],
      installerDir,
    );

    // Verify dotfiles were renamed and vendor/atum archives are byte-identical.
    expect(existsSync(join(appDir, ".gitignore"))).toBe(true);
    expect(existsSync(join(appDir, ".env.example"))).toBe(true);
    expect(existsSync(join(appDir, ".env.test"))).toBe(true);
    expect(existsSync(join(appDir, "_gitignore"))).toBe(false);
    expect(existsSync(join(appDir, "package-lock.json"))).toBe(true);
    expect(existsSync(join(appDir, "vendor", "atum", "OWNED.json"))).toBe(true);

    const bootstrapManifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as {
      packages: {
        protocol: { filename: string; sha256: string };
        adapter: { filename: string; sha256: string };
        devkit: { filename: string; sha256: string };
      };
    };
    for (const pkg of Object.values(bootstrapManifest.packages)) {
      const copiedBytes = readFileSync(join(appDir, "vendor", "atum", pkg.filename));
      expect(sha256(copiedBytes)).toBe(pkg.sha256);
    }

    // Install cleanly via npm ci --ignore-scripts outside S.
    run("npm", ["ci", "--ignore-scripts"], appDir);

    // Assert all three packages resolve strictly from appDir/node_modules via both
    // app-local lookup and real ESM import.meta.resolve() executed inside appDir.
    const appNodeModules = join(appDir, "node_modules");
    for (const pkgName of [
      "@atum-platform/app-protocol",
      "@anka-ventures/expert-atum",
      "@anka-ventures/expert-atum-devkit",
    ]) {
      const localPkg = resolveAppLocalPackage(appDir, pkgName);
      expect(localPkg?.appLocal).toBe(true);
      const resolvedPath = run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { fileURLToPath } from "node:url"; console.log(fileURLToPath(import.meta.resolve(${JSON.stringify(pkgName)})))`,
        ],
        appDir,
      ).trim();
      expect(isPathInside(realpathSync(resolvedPath), appNodeModules)).toBe(true);
    }

    // Run npm run atum:verify inside the generated app.
    const verifyOut = run("npm", ["run", "atum:verify"], appDir);
    expect(verifyOut).toContain("partial: static checks, webhook and unauthenticated behaviour only");

    const report = JSON.parse(
      readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"),
    ) as {
      profile: string;
      mode: string;
      partial_notice: string;
      toolchain: {
        protocol: { version: string; mode: string; app_local: boolean; integrity: string | null };
        adapter: { app_local: boolean };
        devkit: { app_local: boolean };
      };
      inputs: Record<string, string>;
      vectors: Record<string, string>;
      summary: {
        pass: number;
        fail: number;
        unavailable: number;
        platform_side: number;
        all_l1_passed: boolean;
        handoff_ready: boolean;
      };
      checks: { id: string; status: string; summary: string }[];
    };

    expect(report.profile).toBe("atum.app-conformance-report/1");
    expect(report.mode).toBe("partial");
    expect(report.partial_notice).toBe("partial: static checks, webhook and unauthenticated behaviour only");
    expect(report.toolchain.protocol.version).toBe("0.1.0");
    expect(report.toolchain.protocol.mode).toBe("local-pack");
    expect(report.toolchain.protocol.app_local).toBe(true);
    expect(report.toolchain.protocol.integrity).toMatch(/^sha512-/u);
    expect(report.toolchain.adapter.app_local).toBe(true);
    expect(report.toolchain.devkit.app_local).toBe(true);
    expect(report.inputs["atum/surface.json"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(report.inputs["atum/launch.json"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(report.inputs["atum/inventory.md"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(report.inputs["atum/conformance-report.json"]).toBeUndefined();
    expect(report.vectors["@atum-platform/app-protocol/vectors/bot-api-wire-1.json"]).toMatch(/^[0-9a-f]{64}$/u);

    expect(report.summary.fail).toBe(0);
    expect(report.summary.all_l1_passed).toBe(true);
    expect(report.summary.handoff_ready).toBe(false);
    expect(report.summary.pass).toBe(9);
    expect(report.summary.unavailable).toBe(13);
    expect(report.summary.platform_side).toBe(1);

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    for (const id of ["S1", "S2", "S7", "S8", "H2", "H3", "H5", "H6", "H7"]) {
      expect(byId.get(id)?.status).toBe("pass");
    }
    for (const id of [
      "S3",
      "S4",
      "S5",
      "S6",
      "S9",
      "S10",
      "H1",
      "H2.signed",
      "H3.protected_data",
      "H4",
      "H5.commerce",
      "H7.authenticated",
      "H8",
    ]) {
      expect(byId.get(id)?.status).toBe("unavailable");
      expect(byId.get(id)?.summary).toContain("needs app-protocol >= 0.2.0");
    }
    expect(byId.get("S6.rendered_contrast")?.status).toBe("platform_side");

    // Run template's own npm test!
    run("npm", ["test"], appDir);

    // handoff MUST be blocked in S1 and never create atum/submission/.
    let handoffFailed = false;
    try {
      run("npm", ["run", "atum:handoff"], appDir);
    } catch {
      handoffFailed = true;
    }
    expect(handoffFailed).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission"))).toBe(false);

    // doctor check passes cleanly.
    const doctorOut = JSON.parse(run(join(appDir, "node_modules", ".bin", "atum-app"), ["doctor"], appDir)) as {
      ok: boolean;
      ownedFiles: { filename: string; status: string }[];
    };
    expect(doctorOut.ok).toBe(true);
    expect(doctorOut.ownedFiles.every((f) => f.status === "intact")).toBe(true);
  }, 90_000);

  it("supports release-archive mode and rejects mismatched protocol archive digests", () => {
    const bootstrapReleaseDir = join(workRoot, "bootstrap-release");
    const localManifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as { packages: { protocol: { filename: string; sha256: string; tarSha256: string } } };
    const localProtocolArchive = join(bootstrapLocalDir, localManifest.packages.protocol.filename);

    // Build a fixture reference.json with release.sha256 matching this machine's gzip bytes
    // while preserving the real release.tarSha256 and reviewedArchive.files.
    const realRef = JSON.parse(readFileSync(protocolReferencePath, "utf8")) as {
      release: { sha256: string; tarSha256: string; filename: string };
    };
    const fixtureRefPath = join(workRoot, "fixture-reference.json");
    writeFileSync(
      fixtureRefPath,
      JSON.stringify({
        ...realRef,
        release: {
          ...realRef.release,
          sha256: localManifest.packages.protocol.sha256,
        },
      }),
    );

    // Tampered archive MUST be rejected by release mode.
    const tamperedArchive = join(workRoot, "tampered.tgz");
    writeFileSync(tamperedArchive, Buffer.concat([readFileSync(localProtocolArchive), Buffer.from([0])]));
    expect(() =>
      run(
        process.execPath,
        [
          buildBootstrapScript,
          "--out",
          join(workRoot, "bootstrap-tampered"),
          "--skip-build",
          "--protocol-archive",
          tamperedArchive,
          "--reference",
          fixtureRefPath,
        ],
        repoRoot,
      ),
    ).toThrow();

    // Valid release archive succeeds and marks mode === "release".
    run(
      process.execPath,
      [
        buildBootstrapScript,
        "--out",
        bootstrapReleaseDir,
        "--skip-build",
        "--protocol-archive",
        localProtocolArchive,
        "--reference",
        fixtureRefPath,
      ],
      repoRoot,
    );

    const appDir = join(workRoot, "app-release-mode");
    const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");
    run(
      devkitBin,
      ["init", appDir, "--bootstrap-dir", bootstrapReleaseDir, "--slug", "beta-app", "--origin", "https://beta.example.test"],
      installerDir,
    );
    run("npm", ["ci", "--ignore-scripts"], appDir);
    run("npm", ["run", "atum:verify"], appDir);

    const report = JSON.parse(readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8")) as {
      toolchain: { protocol: { mode: string } };
      summary: { fail: number; all_l1_passed: boolean };
    };
    expect(report.toolchain.protocol.mode).toBe("release");
    expect(report.summary.fail).toBe(0);
    expect(report.summary.all_l1_passed).toBe(true);
  }, 90_000);

  it("doctor --use-registry switches to distinct same-version registry bytes, validates lockfile, survives fresh-cache npm ci, preserves directories/notes, and rolls back post-install failures", async () => {
    const registryPacksDir = join(workRoot, "registry-packs");
    mkdirSync(registryPacksDir, { recursive: true });

    const bootstrapManifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as {
      packages: {
        protocol: { name: string; version: string; filename: string; integrity: string };
        adapter: { name: string; version: string; filename: string; integrity: string };
        devkit: { name: string; version: string; filename: string; integrity: string };
      };
    };

    const protocolManifest = JSON.parse(
      readFileSync(join(repoRoot, "release", "app-protocol", "package", "package.json"), "utf8"),
    ) as Record<string, unknown>;
    const adapterManifest = JSON.parse(
      readFileSync(join(repoRoot, "packages", "atum", "package.json"), "utf8"),
    ) as Record<string, unknown>;
    const devkitManifest = JSON.parse(
      readFileSync(join(repoRoot, "packages", "atum-devkit", "package.json"), "utf8"),
    ) as Record<string, unknown>;

    // Produce distinct gzip bytes (different SHA-512 integrity) at the EXACT SAME version 0.1.0!
    const regProtocol = repackDistinctGzip(
      join(bootstrapLocalDir, bootstrapManifest.packages.protocol.filename),
      join(registryPacksDir, `reg-${bootstrapManifest.packages.protocol.filename}`),
    );
    const regAdapter = repackDistinctGzip(
      join(bootstrapLocalDir, bootstrapManifest.packages.adapter.filename),
      join(registryPacksDir, `reg-${bootstrapManifest.packages.adapter.filename}`),
    );
    const regDevkit = repackDistinctGzip(
      join(bootstrapLocalDir, bootstrapManifest.packages.devkit.filename),
      join(registryPacksDir, `reg-${bootstrapManifest.packages.devkit.filename}`),
    );

    expect(regProtocol.integrity).not.toBe(bootstrapManifest.packages.protocol.integrity);
    expect(regAdapter.integrity).not.toBe(bootstrapManifest.packages.adapter.integrity);
    expect(regDevkit.integrity).not.toBe(bootstrapManifest.packages.devkit.integrity);

    const runtimePack = packDirectory(join(repoRoot, "packages", "runtime"), registryPacksDir);
    const zodPack = packDirectory(join(repoRoot, "node_modules", "zod"), registryPacksDir);
    const specialistProtocolPack = packDirectory(
      join(repoRoot, "node_modules", "@atum-platform", "specialist-protocol"),
      registryPacksDir,
    );

    const baseRegistrySpecs: RegistryPackageSpec[] = [
      {
        name: bootstrapManifest.packages.protocol.name,
        version: bootstrapManifest.packages.protocol.version,
        path: regProtocol.path,
        manifest: protocolManifest,
      },
      {
        name: bootstrapManifest.packages.adapter.name,
        version: bootstrapManifest.packages.adapter.version,
        path: regAdapter.path,
        manifest: adapterManifest,
      },
      {
        name: bootstrapManifest.packages.devkit.name,
        version: bootstrapManifest.packages.devkit.version,
        path: regDevkit.path,
        manifest: devkitManifest,
      },
      {
        name: String(runtimePack.manifest.name),
        version: String(runtimePack.manifest.version),
        path: runtimePack.path,
        manifest: runtimePack.manifest,
      },
      {
        name: String(zodPack.manifest.name),
        version: String(zodPack.manifest.version),
        path: zodPack.path,
        manifest: zodPack.manifest,
      },
      {
        name: String(specialistProtocolPack.manifest.name),
        version: String(specialistProtocolPack.manifest.version),
        path: specialistProtocolPack.path,
        manifest: specialistProtocolPack.manifest,
      },
    ];

    const registry = await startLocalRegistry(baseRegistrySpecs);

    try {
      const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");

      // Case A: unrelated vendor/other.tgz AND one modified owned file must stay untouched;
      // lockfile MUST record the new registry resolved URL + integrity (not file:vendor/atum/...),
      // fresh-cache npm ci + atum:verify MUST pass, and report/doctor provenance MUST reflect registry (P2-1).
      const appModified = join(workRoot, "app-doctor-modified");
      run(
        devkitBin,
        ["init", appModified, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-a", "--origin", "https://doctor-a.example.test"],
        installerDir,
      );
      run("npm", ["ci", "--ignore-scripts"], appModified);

      const otherFile = join(appModified, "vendor", "other.tgz");
      writeFileSync(otherFile, "unrelated vendor archive");
      const modifiedOwnedFile = join(appModified, "vendor", "atum", bootstrapManifest.packages.adapter.filename);
      writeFileSync(modifiedOwnedFile, Buffer.concat([readFileSync(modifiedOwnedFile), Buffer.from("local-edit")]));

      // Atomicity check (preflight): failing --min-adapter-version changes nothing.
      const pkgBefore = readFileSync(join(appModified, "package.json"), "utf8");
      const lockBefore = readFileSync(join(appModified, "package-lock.json"), "utf8");
      await expect(
        runAsync(
          join(appModified, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url, "--min-adapter-version", "0.2.0"],
          appModified,
        ),
      ).rejects.toThrow();
      expect(readFileSync(join(appModified, "package.json"), "utf8")).toBe(pkgBefore);
      expect(readFileSync(join(appModified, "package-lock.json"), "utf8")).toBe(lockBefore);
      expect(existsSync(join(appModified, "vendor", "atum", bootstrapManifest.packages.protocol.filename))).toBe(true);

      // Successful registry switch: removes unmodified owned files, preserves modified owned file & vendor/other.tgz.
      const outA = JSON.parse(
        await runAsync(
          join(appModified, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appModified,
        ),
      ) as {
        ok: boolean;
        installed: {
          protocol: { resolved: string; integrity: string };
          adapter: { resolved: string; integrity: string };
          devkit: { resolved: string; integrity: string };
        };
        removedOwnedFiles: string[];
        preservedModifiedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outA.ok).toBe(true);
      expect(outA.installed.protocol.integrity).toBe(regProtocol.integrity);
      expect(outA.installed.adapter.integrity).toBe(regAdapter.integrity);
      expect(outA.installed.devkit.integrity).toBe(regDevkit.integrity);
      expect(outA.removedOwnedFiles).toContain(bootstrapManifest.packages.protocol.filename);
      expect(outA.removedOwnedFiles).toContain(bootstrapManifest.packages.devkit.filename);
      expect(outA.preservedModifiedFiles).toEqual([bootstrapManifest.packages.adapter.filename]);
      expect(outA.removedVendorAtumDir).toBe(false);
      expect(existsSync(otherFile)).toBe(true);
      expect(readFileSync(otherFile, "utf8")).toBe("unrelated vendor archive");
      expect(existsSync(modifiedOwnedFile)).toBe(true);
      expect(existsSync(join(appModified, "vendor", "atum", bootstrapManifest.packages.protocol.filename))).toBe(false);

      const pkgAfterA = JSON.parse(readFileSync(join(appModified, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(pkgAfterA.dependencies["@atum-platform/app-protocol"]).toBe("0.1.0");
      expect(pkgAfterA.dependencies["@anka-ventures/expert-atum"]).toBe("0.1.0");
      expect(pkgAfterA.devDependencies["@anka-ventures/expert-atum-devkit"]).toBe("0.1.0");

      // P1-1: Verify package-lock.json actually switched to the new registry tarballs + SHA-512 integrities
      // with ZERO remaining vendor/atum references!
      const lockRawA = readFileSync(join(appModified, "package-lock.json"), "utf8");
      expect(lockRawA).not.toContain("vendor/atum");
      const lockAfterA = JSON.parse(lockRawA) as {
        packages: Record<string, { resolved?: string; integrity?: string }>;
      };
      expect(lockAfterA.packages["node_modules/@atum-platform/app-protocol"]?.resolved).toBe(
        outA.installed.protocol.resolved,
      );
      expect(lockAfterA.packages["node_modules/@atum-platform/app-protocol"]?.integrity).toBe(
        regProtocol.integrity,
      );
      expect(lockAfterA.packages["node_modules/@anka-ventures/expert-atum"]?.resolved).toBe(
        outA.installed.adapter.resolved,
      );
      expect(lockAfterA.packages["node_modules/@anka-ventures/expert-atum"]?.integrity).toBe(
        regAdapter.integrity,
      );
      expect(lockAfterA.packages["node_modules/@anka-ventures/expert-atum-devkit"]?.resolved).toBe(
        outA.installed.devkit.resolved,
      );
      expect(lockAfterA.packages["node_modules/@anka-ventures/expert-atum-devkit"]?.integrity).toBe(
        regDevkit.integrity,
      );

      // P1-1: Fresh empty npm cache `npm ci --ignore-scripts` MUST exit 0 and `npm run atum:verify` MUST pass!
      const freshCacheA = mkdtempSync(join(workRoot, "empty-cache-a-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheA], appModified);
      await runAsync("npm", ["run", "atum:verify"], appModified);

      // P2-1: Even though OWNED.json is still present (due to preserved modified file),
      // both report and read-only doctor MUST derive registry provenance from package-lock.json!
      const reportA = JSON.parse(
        readFileSync(join(appModified, "atum", "conformance-report.json"), "utf8"),
      ) as {
        toolchain: { protocol: { mode: string; integrity: string | null; archive_sha256: string | null } };
        summary: { fail: number; all_l1_passed: boolean };
      };
      expect(reportA.summary.fail).toBe(0);
      expect(reportA.summary.all_l1_passed).toBe(true);
      expect(reportA.toolchain.protocol.mode).toBe("registry");
      expect(reportA.toolchain.protocol.integrity).toBe(regProtocol.integrity);
      expect(reportA.toolchain.protocol.archive_sha256).toBeNull();

      const doctorCheckA = JSON.parse(
        await runAsync(join(appModified, "node_modules", ".bin", "atum-app"), ["doctor"], appModified),
      ) as {
        ok: boolean;
        protocol: { sourceMode: string } | null;
      };
      expect(doctorCheckA.ok).toBe(true);
      expect(doctorCheckA.protocol?.sourceMode).toBe("registry");

      // Case B: when no owned file was modified, vendor/atum/ is removed while vendor/other.tgz stays intact.
      const appClean = join(workRoot, "app-doctor-clean");
      await runAsync(
        devkitBin,
        ["init", appClean, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-b", "--origin", "https://doctor-b.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appClean);
      const otherFileB = join(appClean, "vendor", "other.tgz");
      writeFileSync(otherFileB, "keep me");

      const outB = JSON.parse(
        await runAsync(
          join(appClean, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appClean,
        ),
      ) as {
        ok: boolean;
        removedOwnedFiles: string[];
        preservedModifiedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outB.ok).toBe(true);
      expect(outB.removedOwnedFiles).toHaveLength(3);
      expect(outB.preservedModifiedFiles).toEqual([]);
      expect(outB.removedVendorAtumDir).toBe(true);
      expect(existsSync(join(appClean, "vendor", "atum"))).toBe(false);
      expect(existsSync(otherFileB)).toBe(true);
      expect(readFileSync(otherFileB, "utf8")).toBe("keep me");

      const freshCacheB = mkdtempSync(join(workRoot, "empty-cache-b-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheB], appClean);
      await runAsync("npm", ["run", "atum:verify"], appClean);

      // Case C (P1-2): Owned archive pathname replaced by a DIRECTORY containing a local note file.
      // Must NOT crash with EISDIR; must preserve directory and note untouched while completing conversion cleanly.
      const appDirEntry = join(workRoot, "app-doctor-dir-entry");
      await runAsync(
        devkitBin,
        ["init", appDirEntry, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-c", "--origin", "https://doctor-c.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appDirEntry);
      const replacedPath = join(appDirEntry, "vendor", "atum", bootstrapManifest.packages.adapter.filename);
      unlinkSync(replacedPath);
      mkdirSync(replacedPath, { recursive: true });
      const localNotePath = join(replacedPath, "local-note.txt");
      writeFileSync(localNotePath, "keep this local note safe\n");

      const outC = JSON.parse(
        await runAsync(
          join(appDirEntry, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appDirEntry,
        ),
      ) as {
        ok: boolean;
        removedOwnedFiles: string[];
        preservedModifiedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outC.ok).toBe(true);
      expect(outC.preservedModifiedFiles).toEqual([bootstrapManifest.packages.adapter.filename]);
      expect(outC.removedOwnedFiles).toContain(bootstrapManifest.packages.protocol.filename);
      expect(outC.removedOwnedFiles).toContain(bootstrapManifest.packages.devkit.filename);
      expect(outC.removedVendorAtumDir).toBe(false);
      expect(existsSync(localNotePath)).toBe(true);
      expect(readFileSync(localNotePath, "utf8")).toBe("keep this local note safe\n");

      // Read-only doctor must also handle the directory cleanly without EISDIR.
      const doctorCheckC = JSON.parse(
        await runAsync(join(appDirEntry, "node_modules", ".bin", "atum-app"), ["doctor"], appDirEntry),
      ) as { ok: boolean; protocol: { sourceMode: string } | null };
      expect(doctorCheckC.ok).toBe(true);
      expect(doctorCheckC.protocol?.sourceMode).toBe("registry");

      const freshCacheC = mkdtempSync(join(workRoot, "empty-cache-c-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheC], appDirEntry);
      await runAsync("npm", ["run", "atum:verify"], appDirEntry);

      // Case D (P1-2): Post-install cleanup failure (read-only vendor/atum triggers EACCES after npm install + validation)
      // MUST roll back package.json, package-lock.json, node_modules, and leave all vendored files intact!
      const appCleanupFail = join(workRoot, "app-doctor-cleanup-fail");
      await runAsync(
        devkitBin,
        ["init", appCleanupFail, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-d", "--origin", "https://doctor-d.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appCleanupFail);

      const pkgBeforeD = readFileSync(join(appCleanupFail, "package.json"), "utf8");
      const lockBeforeD = readFileSync(join(appCleanupFail, "package-lock.json"), "utf8");
      const vendorAtumD = join(appCleanupFail, "vendor", "atum");
      chmodSync(vendorAtumD, 0o555);
      try {
        await expect(
          runAsync(
            join(appCleanupFail, "node_modules", ".bin", "atum-app"),
            ["doctor", "--use-registry", "--registry", registry.url],
            appCleanupFail,
          ),
        ).rejects.toThrow();
      } finally {
        chmodSync(vendorAtumD, 0o755);
      }

      expect(readFileSync(join(appCleanupFail, "package.json"), "utf8")).toBe(pkgBeforeD);
      expect(readFileSync(join(appCleanupFail, "package-lock.json"), "utf8")).toBe(lockBeforeD);
      expect(existsSync(join(vendorAtumD, "OWNED.json"))).toBe(true);
      for (const pkg of Object.values(bootstrapManifest.packages)) {
        expect(existsSync(join(vendorAtumD, pkg.filename))).toBe(true);
      }
      expect(readdirSync(appCleanupFail).some((n) => n.startsWith(".atum-doctor-stage-"))).toBe(false);
      await runAsync("npm", ["run", "atum:verify"], appCleanupFail);

      // Case E (P1-2): Post-install validation mismatch (registry serves different tarball bytes after temp probe)
      // MUST fail validation BEFORE touching vendor/atum and roll back package.json, package-lock.json, and node_modules!
      const flakyRegistry = await startLocalRegistry(
        baseRegistrySpecs.map((spec) =>
          spec.name === bootstrapManifest.packages.protocol.name
            ? {
                ...spec,
                alternatePathAfterFirstFetch: join(
                  bootstrapLocalDir,
                  bootstrapManifest.packages.protocol.filename,
                ),
              }
            : spec,
        ),
      );
      try {
        const appMismatch = join(workRoot, "app-doctor-mismatch");
        await runAsync(
          devkitBin,
          ["init", appMismatch, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-e", "--origin", "https://doctor-e.example.test"],
          installerDir,
        );
        await runAsync("npm", ["ci", "--ignore-scripts"], appMismatch);
        const pkgBeforeE = readFileSync(join(appMismatch, "package.json"), "utf8");
        const lockBeforeE = readFileSync(join(appMismatch, "package-lock.json"), "utf8");

        await expect(
          runAsync(
            join(appMismatch, "node_modules", ".bin", "atum-app"),
            ["doctor", "--use-registry", "--registry", flakyRegistry.url],
            appMismatch,
          ),
        ).rejects.toThrow();

        expect(readFileSync(join(appMismatch, "package.json"), "utf8")).toBe(pkgBeforeE);
        expect(readFileSync(join(appMismatch, "package-lock.json"), "utf8")).toBe(lockBeforeE);
        expect(existsSync(join(appMismatch, "vendor", "atum", "OWNED.json"))).toBe(true);
        for (const pkg of Object.values(bootstrapManifest.packages)) {
          expect(existsSync(join(appMismatch, "vendor", "atum", pkg.filename))).toBe(true);
        }
        expect(readdirSync(appMismatch).some((n) => n.startsWith(".atum-doctor-stage-"))).toBe(false);
        await runAsync("npm", ["run", "atum:verify"], appMismatch);
      } finally {
        await flakyRegistry.close();
      }

      // Case F (Sol R2 P1): Read-only (0555) nested directory inside original node_modules.
      // Backup disposal runs AFTER the rollback boundary and relaxes stage dirs cleanly,
      // so conversion commits without rolling back or destroying backups/node_modules.
      const appReadonlyNm = join(workRoot, "app-doctor-readonly-nm");
      await runAsync(
        devkitBin,
        ["init", appReadonlyNm, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-f", "--origin", "https://doctor-f.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appReadonlyNm);
      const readonlyNestedDir = join(appReadonlyNm, "node_modules", ".readonly-probe");
      mkdirSync(readonlyNestedDir, { recursive: true });
      writeFileSync(join(readonlyNestedDir, "nested.txt"), "read-only nested file\n");
      chmodSync(readonlyNestedDir, 0o555);

      const outF = JSON.parse(
        await runAsync(
          join(appReadonlyNm, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appReadonlyNm,
        ),
      ) as {
        ok: boolean;
        removedOwnedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outF.ok).toBe(true);
      expect(outF.removedOwnedFiles).toHaveLength(3);
      expect(outF.removedVendorAtumDir).toBe(true);
      expect(existsSync(join(appReadonlyNm, "vendor", "atum"))).toBe(false);
      expect(readdirSync(appReadonlyNm).some((n) => n.startsWith(".atum-doctor-stage-"))).toBe(false);
      const freshCacheF = mkdtempSync(join(workRoot, "empty-cache-f-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheF], appReadonlyNm);
      await runAsync("npm", ["run", "atum:verify"], appReadonlyNm);

      // Case G (Sol R2 P1): Failed conversion with read-only nested dir inside original node_modules
      // MUST restore original node_modules, package.json, package-lock.json, and all vendored archives intact.
      const appReadonlyRollback = join(workRoot, "app-doctor-readonly-rollback");
      await runAsync(
        devkitBin,
        ["init", appReadonlyRollback, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-g", "--origin", "https://doctor-g.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appReadonlyRollback);
      const pkgBeforeG = readFileSync(join(appReadonlyRollback, "package.json"), "utf8");
      const lockBeforeG = readFileSync(join(appReadonlyRollback, "package-lock.json"), "utf8");
      const readonlyNestedG = join(appReadonlyRollback, "node_modules", ".readonly-probe");
      mkdirSync(readonlyNestedG, { recursive: true });
      writeFileSync(join(readonlyNestedG, "nested.txt"), "keep on rollback\n");
      chmodSync(readonlyNestedG, 0o555);
      const vendorAtumG = join(appReadonlyRollback, "vendor", "atum");
      chmodSync(vendorAtumG, 0o555);
      try {
        await expect(
          runAsync(
            join(appReadonlyRollback, "node_modules", ".bin", "atum-app"),
            ["doctor", "--use-registry", "--registry", registry.url],
            appReadonlyRollback,
          ),
        ).rejects.toThrow();
      } finally {
        chmodSync(vendorAtumG, 0o755);
        chmodSync(readonlyNestedG, 0o755);
      }
      expect(readFileSync(join(appReadonlyRollback, "package.json"), "utf8")).toBe(pkgBeforeG);
      expect(readFileSync(join(appReadonlyRollback, "package-lock.json"), "utf8")).toBe(lockBeforeG);
      expect(readFileSync(join(readonlyNestedG, "nested.txt"), "utf8")).toBe("keep on rollback\n");
      expect(existsSync(join(vendorAtumG, "OWNED.json"))).toBe(true);
      for (const pkg of Object.values(bootstrapManifest.packages)) {
        expect(existsSync(join(vendorAtumG, pkg.filename))).toBe(true);
      }
      const freshCacheG = mkdtempSync(join(workRoot, "empty-cache-g-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheG], appReadonlyRollback);
      await runAsync("npm", ["run", "atum:verify"], appReadonlyRollback);

      // Case H (Sol R3 P1): On macOS, a deny-search ACL persists across chmod during post-commit
      // stage disposal. Conversion MUST still exit 0 with ok: true and a non-fatal cleanup warning.
      if (process.platform === "darwin") {
        const appAclDisposal = join(workRoot, "app-doctor-acl-disposal");
        await runAsync(
          devkitBin,
          ["init", appAclDisposal, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-h", "--origin", "https://doctor-h.example.test"],
          installerDir,
        );
        await runAsync("npm", ["ci", "--ignore-scripts"], appAclDisposal);
        const aclNestedDir = join(appAclDisposal, "node_modules", ".acl-probe");
        mkdirSync(aclNestedDir, { recursive: true });
        writeFileSync(join(aclNestedDir, "nested.txt"), "acl-protected file\n");
        const currentUser = (await runAsync("id", ["-un"], appAclDisposal)).trim();
        await runAsync("chmod", ["+a", `user:${currentUser} deny search`, aclNestedDir], appAclDisposal);
        try {
          const outH = JSON.parse(
            await runAsync(
              join(appAclDisposal, "node_modules", ".bin", "atum-app"),
              ["doctor", "--use-registry", "--registry", registry.url],
              appAclDisposal,
            ),
          ) as {
            ok: boolean;
            removedOwnedFiles: string[];
            removedVendorAtumDir: boolean;
            warnings?: string[];
          };
          expect(outH.ok).toBe(true);
          expect(outH.removedOwnedFiles).toHaveLength(3);
          expect(outH.removedVendorAtumDir).toBe(true);
          expect(outH.warnings?.length).toBeGreaterThan(0);
          expect(outH.warnings?.[0]).toContain("Could not remove staging backup directory");
          const freshCacheH = mkdtempSync(join(workRoot, "empty-cache-h-"));
          await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheH], appAclDisposal);
          await runAsync("npm", ["run", "atum:verify"], appAclDisposal);
        } finally {
          for (const entry of readdirSync(appAclDisposal)) {
            if (entry.startsWith(".atum-doctor-stage-")) {
              const movedAclDir = join(appAclDisposal, entry, "node_modules.bak", ".acl-probe");
              if (existsSync(movedAclDir)) {
                await runAsync("chmod", ["-N", movedAclDir], appAclDisposal).catch(() => {});
              }
              rmSync(join(appAclDisposal, entry), { recursive: true, force: true });
            }
          }
          if (existsSync(aclNestedDir)) {
            await runAsync("chmod", ["-N", aclNestedDir], appAclDisposal).catch(() => {});
          }
        }
      }
    } finally {
      await registry.close();
    }
  }, 180_000);

  it("handles quoted display names cleanly across JSON, TypeScript, and HTML templates (P2-2)", () => {
    const appDir = join(workRoot, "app-quoted-name");
    const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");
    const quotedName = 'Dune "Atlas"';

    run(
      devkitBin,
      [
        "init",
        appDir,
        "--bootstrap-dir",
        bootstrapLocalDir,
        "--slug",
        "dune-atlas",
        "--name",
        quotedName,
        "--origin",
        "https://dune-atlas.example.test",
      ],
      installerDir,
    );

    const surface = JSON.parse(readFileSync(join(appDir, "atum", "surface.json"), "utf8")) as {
      starter_chips: { label: { en: string; vi: string } }[];
    };
    const about = JSON.parse(readFileSync(join(appDir, "atum", "about.json"), "utf8")) as {
      summary: { en: string; vi: string };
    };
    expect(surface.starter_chips[0]?.label.en).toContain(quotedName);
    expect(about.summary.en).toContain(quotedName);

    run("npm", ["ci", "--ignore-scripts"], appDir);
    run("npm", ["run", "atum:verify"], appDir);

    const report = JSON.parse(
      readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"),
    ) as { summary: { fail: number; all_l1_passed: boolean } };
    expect(report.summary.fail).toBe(0);
    expect(report.summary.all_l1_passed).toBe(true);
  }, 90_000);
});
