import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

async function startLocalRegistry(tarballs: readonly { name: string; version: string; path: string; manifest: Record<string, unknown> }[]): Promise<LocalRegistryHandle> {
  const byName = new Map<string, { name: string; version: string; bytes: Buffer; filename: string; manifest: Record<string, unknown> }>();
  const byFile = new Map<string, Buffer>();

  for (const item of tarballs) {
    const bytes = readFileSync(item.path);
    const safeFilename = `${item.name.replace(/^@/u, "").replace("/", "-")}-${item.version}.tgz`;
    byName.set(item.name, { name: item.name, version: item.version, bytes, filename: safeFilename, manifest: item.manifest });
    byFile.set(safeFilename, bytes);
  }

  let baseUrl = "";
  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/tarballs/")) {
      const file = reqUrl.pathname.slice("/tarballs/".length);
      const bytes = byFile.get(file);
      if (!bytes) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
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

    const versionMeta = {
      ...entry.manifest,
      name: entry.name,
      version: entry.version,
      dist: {
        tarball: `${baseUrl}/tarballs/${entry.filename}`,
        shasum: sha1Hex(entry.bytes),
        integrity: sha512Sri(entry.bytes),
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
  }, 60_000);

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

  it("doctor --use-registry switches safely against a local registry stand-in and preserves unrelated/modified files", async () => {
    const registryPacksDir = join(workRoot, "registry-packs");
    mkdirSync(registryPacksDir, { recursive: true });

    const bootstrapManifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as {
      packages: {
        protocol: { name: string; version: string; filename: string };
        adapter: { name: string; version: string; filename: string };
        devkit: { name: string; version: string; filename: string };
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

    const runtimePack = packDirectory(join(repoRoot, "packages", "runtime"), registryPacksDir);
    const zodPack = packDirectory(join(repoRoot, "node_modules", "zod"), registryPacksDir);
    const specialistProtocolPack = packDirectory(
      join(repoRoot, "node_modules", "@atum-platform", "specialist-protocol"),
      registryPacksDir,
    );

    const registry = await startLocalRegistry([
      {
        name: bootstrapManifest.packages.protocol.name,
        version: bootstrapManifest.packages.protocol.version,
        path: join(bootstrapLocalDir, bootstrapManifest.packages.protocol.filename),
        manifest: protocolManifest,
      },
      {
        name: bootstrapManifest.packages.adapter.name,
        version: bootstrapManifest.packages.adapter.version,
        path: join(bootstrapLocalDir, bootstrapManifest.packages.adapter.filename),
        manifest: adapterManifest,
      },
      {
        name: bootstrapManifest.packages.devkit.name,
        version: bootstrapManifest.packages.devkit.version,
        path: join(bootstrapLocalDir, bootstrapManifest.packages.devkit.filename),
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
    ]);

    try {
      // Case A: unrelated vendor/other.tgz AND one modified owned file must stay untouched.
      const appModified = join(workRoot, "app-doctor-modified");
      const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");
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

      // Atomicity check: failing --min-adapter-version changes nothing.
      const pkgBefore = readFileSync(join(appModified, "package.json"), "utf8");
      await expect(
        runAsync(
          join(appModified, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url, "--min-adapter-version", "0.2.0"],
          appModified,
        ),
      ).rejects.toThrow();
      expect(readFileSync(join(appModified, "package.json"), "utf8")).toBe(pkgBefore);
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
        removedOwnedFiles: string[];
        preservedModifiedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outA.ok).toBe(true);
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
    } finally {
      await registry.close();
    }
  }, 90_000);
});
