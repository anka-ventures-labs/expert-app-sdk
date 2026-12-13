import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPathInside, resolveAppLocalPackage, resolveAppProtocol } from "../src/protocol.js";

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

async function runAsync(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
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

function packDirectory(
  dir: string,
  outDir: string,
): { filename: string; path: string; manifest: Record<string, unknown> } {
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
}

function repackDistinctGzip(sourceTgzPath: string, outTgzPath: string): { path: string; integrity: string } {
  const origBytes = readFileSync(sourceTgzPath);
  const origIntegrity = sha512Sri(origBytes);
  const tarBytes = gunzipSync(origBytes);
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
    { name: string; version: string; bytes: Buffer; filename: string; manifest: Record<string, unknown> }
  >();
  const byFile = new Map<string, Buffer>();

  for (const item of tarballs) {
    const bytes = readFileSync(item.path);
    const safeFilename = `${item.name.replace(/^@/u, "").replace("/", "-")}-${item.version}.tgz`;
    byName.set(item.name, {
      name: item.name,
      version: item.version,
      bytes,
      filename: safeFilename,
      manifest: item.manifest,
    });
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

    const doc = {
      name: entry.name,
      "dist-tags": { latest: entry.version },
      versions: {
        [entry.version]: {
          ...entry.manifest,
          name: entry.name,
          version: entry.version,
          dist: {
            tarball: `${baseUrl}/tarballs/${entry.filename}`,
            shasum: sha1Hex(entry.bytes),
            integrity: sha512Sri(entry.bytes),
          },
        },
      },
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

function commitAllInGit(dir: string, message: string): string {
  if (!existsSync(join(dir, ".git"))) {
    run("git", ["init", "-q"], dir);
    run("git", ["config", "user.email", "starter@example.test"], dir);
    run("git", ["config", "user.name", "Starter"], dir);
  }
  run(
    "git",
    [
      "add",
      ".gitignore",
      ".env.example",
      ".env.test",
      "AGENTS.md",
      "README.md",
      "tsconfig.json",
      "package.json",
      "package-lock.json",
      "atum",
      "src",
      "test",
      "vendor",
    ],
    dir,
  );
  run("git", ["commit", "-q", "-m", message], dir);
  return run("git", ["rev-parse", "HEAD"], dir).trim();
}

describe("outside-SDK isolated starter, full L2 verify, handoff, --attest, and doctor (§5.3 row 16)", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-outside-sdk-"));
  const bootstrapLocalDir = join(workRoot, "bootstrap-local");
  const installerDir = join(workRoot, "installer");

  beforeAll(() => {
    run(
      process.execPath,
      [buildBootstrapScript, "--out", bootstrapLocalDir, "--skip-build", "--skip-protocol-tests", "--local-pack"],
      repoRoot,
    );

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

  it("scaffolds outside S, passes full L2 verify, emits strict AppSubmissionSchema bundle via handoff, refuses after any edit, and emits --attest evidence", () => {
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

    expect(existsSync(join(appDir, ".gitignore"))).toBe(true);
    expect(existsSync(join(appDir, ".env.example"))).toBe(true);
    expect(existsSync(join(appDir, ".env.test"))).toBe(true);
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

    run("npm", ["ci", "--ignore-scripts"], appDir);

    // Assert all three packages resolve strictly inside appDir/node_modules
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

    // Commit clean git tree, then run full L2 atum:verify
    const headSha = commitAllInGit(appDir, "initial starter");

    const verifyOut = run("npm", ["run", "atum:verify"], appDir);
    expect(verifyOut).toContain("Atum Devkit verify (L2) — full conformance");

    const rawReport = JSON.parse(readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"));
    const protocol = resolveAppProtocol(appDir);
    // Validate report strictly under AppConformanceReportSchema from the app's own @atum-platform/app-protocol@0.2.0!
    const report = protocol.api.AppConformanceReportSchema!.parse(rawReport) as {
      profile: string;
      level: string;
      partial: boolean;
      app_revision: { commit: string; clean: boolean };
      protocol: { version: string; mode: string; integrity: string };
      submission_digest: string;
      files: { path: string; sha256: string; bytes: number }[];
      vectors: { path: string; sha256: string; bytes: number }[];
      checks: { id: string; status: string }[];
    };

    expect(report.profile).toBe("atum.app-conformance-report/1");
    expect(report.level).toBe("L2");
    expect(report.partial).toBe(false);
    expect(report.app_revision).toEqual({ commit: headSha, clean: true });
    expect(report.protocol.version).toBe("0.2.0");
    expect(report.protocol.mode).toBe("local-pack");
    expect(report.protocol.integrity).toMatch(/^sha512-/u);
    expect(report.vectors.length).toBeGreaterThanOrEqual(9);
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(report.checks.filter((c) => c.status === "unavailable")).toEqual([]);

    const byId = new Map(report.checks.map((c) => [c.id, c.status]));
    for (const id of [
      "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10",
      "H1", "H2", "H3", "H4", "H5", "H6", "H7", "H8",
    ]) {
      expect(byId.get(id), id).toBe("pass");
    }
    expect(byId.get("S11")).toBe("platform_side");

    // Run template's own npm test!
    run("npm", ["test"], appDir);

    // Run atum-app handoff on clean committed repo -> emits valid strict AppSubmissionSchema bundle!
    const handoffOut = run("npm", ["run", "atum:handoff"], appDir);
    expect(handoffOut).toContain(`Submission digest: ${report.submission_digest}`);

    const submissionJson = JSON.parse(readFileSync(join(appDir, "atum", "submission", "submission.json"), "utf8"));
    const parsedSub = protocol.api.AppSubmissionSchema!.parse(submissionJson);
    expect(protocol.api.appSubmissionDigest!(parsedSub)).toBe(report.submission_digest);
    expect(existsSync(join(appDir, "atum", "submission", "assets", "ground.svg"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "conformance-report.json"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "MANIFEST.json"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "SUMMARY.md"))).toBe(true);

    // Run atum-app verify --attest -> emits atum.app-conformance-evidence/1
    const evidenceFile = join(workRoot, "attested-evidence.json");
    const appDevkitBin = join(appDir, "node_modules", ".bin", "atum-app");
    run(
      appDevkitBin,
      [
        "verify",
        "--attest",
        "--deployed-revision",
        `git:${headSha}`,
        "--runner",
        "ci:test-runner",
        "--out",
        evidenceFile,
      ],
      appDir,
    );
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as {
      profile: string;
      deployed_revision: string;
      submission_digest: string;
      runner: { identity: string; devkit: { version: string; integrity: string } };
      protocol: { version: string; integrity: string };
      vectors: { path: string; sha256: string }[];
      checks: { id: string; status: string }[];
    };
    expect(evidence.profile).toBe("atum.app-conformance-evidence/1");
    expect(evidence.deployed_revision).toBe(`git:${headSha}`);
    expect(evidence.submission_digest).toBe(report.submission_digest);
    expect(evidence.runner.identity).toBe("ci:test-runner");
    expect(evidence.runner.devkit.integrity).toMatch(/^sha512-/u);
    expect(evidence.protocol.version).toBe("0.2.0");
    expect(evidence.vectors.length).toBeGreaterThanOrEqual(9);
    expect(evidence.checks.filter((c) => c.status === "fail" || c.status === "unavailable")).toEqual([]);

    // Handoff MUST refuse after ANY file edit (uncommitted change)
    const aboutPath = join(appDir, "atum", "about.json");
    const origAbout = readFileSync(aboutPath, "utf8");
    writeFileSync(aboutPath, origAbout.replace("Alpha App", "Alpha App Edited"));
    expect(() => run("npm", ["run", "atum:handoff"], appDir)).toThrow();

    // Handoff MUST also refuse after committing the edit without re-running atum:verify!
    commitAllInGit(appDir, "edit about without re-verify");
    expect(() => run("npm", ["run", "atum:handoff"], appDir)).toThrow();

    // Doctor check passes cleanly.
    const doctorOut = JSON.parse(run(appDevkitBin, ["doctor"], appDir)) as {
      ok: boolean;
      ownedFiles: { filename: string; status: string }[];
    };
    expect(doctorOut.ok).toBe(true);
    expect(doctorOut.ownedFiles.every((f) => f.status === "intact")).toBe(true);
  }, 120_000);

  it("supports release-archive mode and rejects tampered protocol archives", () => {
    const bootstrapReleaseDir = join(workRoot, "bootstrap-release");
    const localManifest = JSON.parse(
      readFileSync(join(bootstrapLocalDir, "BOOTSTRAP-MANIFEST.json"), "utf8"),
    ) as { packages: { protocol: { filename: string; sha256: string; tarSha256: string } } };
    const localProtocolArchive = join(bootstrapLocalDir, localManifest.packages.protocol.filename);

    const realRef = JSON.parse(readFileSync(protocolReferencePath, "utf8")) as {
      release: { sha256: string; tarSha256: string; filename: string };
    };
    const fixtureRefPath = join(workRoot, "fixture-reference.json");
    writeFileSync(
      fixtureRefPath,
      JSON.stringify({
        ...realRef,
        release: { ...realRef.release, sha256: localManifest.packages.protocol.sha256 },
      }),
    );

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
      level: string;
      partial: boolean;
      protocol: { mode: string; version: string };
      checks: { id: string; status: string }[];
    };
    expect(report.level).toBe("L2");
    expect(report.partial).toBe(false);
    expect(report.protocol.mode).toBe("release");
    expect(report.protocol.version).toBe("0.2.0");
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
  }, 120_000);

  it("doctor --use-registry switches to distinct same-version registry bytes, passes full L2 verify, preserves unrelated & modified files, and rolls back failures", async () => {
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

    const runtimePack = packDirectory(join(repoRoot, "packages", "runtime"), registryPacksDir);
    const zodPack = packDirectory(join(repoRoot, "node_modules", "zod"), registryPacksDir);
    const specialistProtocolPack = packDirectory(
      join(repoRoot, "node_modules", "@atum-platform", "specialist-protocol"),
      registryPacksDir,
    );
    // @noble/hashes@1.8.0 is a runtime dependency of @atum-platform/app-protocol@0.2.0
    const nobleHashesDir = existsSync(join(repoRoot, "release", "app-protocol", "package", "node_modules", "@noble", "hashes"))
      ? join(repoRoot, "release", "app-protocol", "package", "node_modules", "@noble", "hashes")
      : join(workRoot, "app-local-pack", "node_modules", "@noble", "hashes");
    const nobleHashesPack = packDirectory(nobleHashesDir, registryPacksDir);

    const registry = await startLocalRegistry([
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
        name: String(nobleHashesPack.manifest.name),
        version: String(nobleHashesPack.manifest.version),
        path: nobleHashesPack.path,
        manifest: nobleHashesPack.manifest,
      },
      {
        name: String(specialistProtocolPack.manifest.name),
        version: String(specialistProtocolPack.manifest.version),
        path: specialistProtocolPack.path,
        manifest: specialistProtocolPack.manifest,
      },
    ]);

    try {
      const devkitBin = join(installerDir, "node_modules", ".bin", "atum-app");

      // Case A: unrelated vendor/other.tgz AND one modified owned file stay untouched; lockfile switches to registry; fresh-cache npm ci + full L2 verify pass!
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

      const outA = JSON.parse(
        await runAsync(
          join(appModified, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appModified,
        ),
      ) as {
        ok: boolean;
        installed: { protocol: { integrity: string }; adapter: { integrity: string }; devkit: { integrity: string } };
        removedOwnedFiles: string[];
        preservedModifiedFiles: string[];
        removedVendorAtumDir: boolean;
      };
      expect(outA.ok).toBe(true);
      expect(outA.installed.protocol.integrity).toBe(regProtocol.integrity);
      expect(outA.preservedModifiedFiles).toEqual([bootstrapManifest.packages.adapter.filename]);
      expect(outA.removedVendorAtumDir).toBe(false);
      expect(readFileSync(otherFile, "utf8")).toBe("unrelated vendor archive");
      expect(existsSync(modifiedOwnedFile)).toBe(true);

      const freshCacheA = mkdtempSync(join(workRoot, "empty-cache-a-"));
      await runAsync("npm", ["ci", "--ignore-scripts", "--cache", freshCacheA], appModified);
      await runAsync("npm", ["run", "atum:verify"], appModified);
      const reportA = JSON.parse(readFileSync(join(appModified, "atum", "conformance-report.json"), "utf8")) as {
        level: string;
        partial: boolean;
        protocol: { mode: string; integrity: string };
        checks: { id: string; status: string }[];
      };
      expect(reportA.level).toBe("L2");
      expect(reportA.partial).toBe(false);
      expect(reportA.protocol.mode).toBe("registry");
      expect(reportA.protocol.integrity).toBe(regProtocol.integrity);
      expect(reportA.checks.filter((c) => c.status === "fail")).toEqual([]);

      // Case B: read-only vendor/atum triggers rollback leaving package.json, package-lock.json, and vendor intact
      const appFail = join(workRoot, "app-doctor-fail");
      await runAsync(
        devkitBin,
        ["init", appFail, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-fail", "--origin", "https://doctor-fail.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appFail);
      const pkgBefore = readFileSync(join(appFail, "package.json"), "utf8");
      const lockBefore = readFileSync(join(appFail, "package-lock.json"), "utf8");
      const vendorAtumFail = join(appFail, "vendor", "atum");
      chmodSync(vendorAtumFail, 0o555);
      try {
        await expect(
          runAsync(
            join(appFail, "node_modules", ".bin", "atum-app"),
            ["doctor", "--use-registry", "--registry", registry.url],
            appFail,
          ),
        ).rejects.toThrow();
      } finally {
        chmodSync(vendorAtumFail, 0o755);
      }
      expect(readFileSync(join(appFail, "package.json"), "utf8")).toBe(pkgBefore);
      expect(readFileSync(join(appFail, "package-lock.json"), "utf8")).toBe(lockBefore);
      expect(existsSync(join(vendorAtumFail, bootstrapManifest.packages.protocol.filename))).toBe(true);

      // Case C: replaced directory entry preserved without EISDIR
      const appDirEntry = join(workRoot, "app-doctor-dir");
      await runAsync(
        devkitBin,
        ["init", appDirEntry, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctor-c", "--origin", "https://doctor-c.example.test"],
        installerDir,
      );
      await runAsync("npm", ["ci", "--ignore-scripts"], appDirEntry);
      const replacedPath = join(appDirEntry, "vendor", "atum", bootstrapManifest.packages.adapter.filename);
      unlinkSync(replacedPath);
      mkdirSync(replacedPath, { recursive: true });
      writeFileSync(join(replacedPath, "note.txt"), "keep\n");
      const outC = JSON.parse(
        await runAsync(
          join(appDirEntry, "node_modules", ".bin", "atum-app"),
          ["doctor", "--use-registry", "--registry", registry.url],
          appDirEntry,
        ),
      ) as { ok: boolean; preservedModifiedFiles: string[] };
      expect(outC.ok).toBe(true);
      expect(outC.preservedModifiedFiles).toEqual([bootstrapManifest.packages.adapter.filename]);
      expect(readFileSync(join(replacedPath, "note.txt"), "utf8")).toBe("keep\n");
    } finally {
      await registry.close();
    }
  }, 180_000);
});
