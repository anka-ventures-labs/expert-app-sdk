import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHandoff } from "../src/handoff.js";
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
  // npm ci checks optional dependencies for every platform. Serve lockfile
  // metadata for other hosts, and real local tarballs for this host below.
  const { packages } = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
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
      const locked = packages[`node_modules/${pkgName}`];
      if (locked?.optional && (pkgName.startsWith("@img/sharp-") || pkgName === "@emnapi/runtime" || pkgName === "tslib")) {
        const { version, resolved, integrity } = locked;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          name: pkgName,
          "dist-tags": { latest: version },
          versions: { [version]: { ...locked, name: pkgName, dist: { tarball: resolved, integrity } } },
        }));
        return;
      }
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

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Could not allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((r) => child.once("exit", () => r())),
    new Promise<void>((r) =>
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        r();
      }, 2_000),
    ),
  ]);
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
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
    ) as { packages: { devkit: { filename: string }; protocol: { filename: string } } };
    run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-package-lock",
        join(bootstrapLocalDir, manifest.packages.devkit.filename),
        join(bootstrapLocalDir, manifest.packages.protocol.filename),
      ],
      installerDir,
    );
  }, 120_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 120_000);

  it("scaffolds outside S, passes full L2 verify, enforces atomic safe handoff, and verifies isolated operator --attest", async () => {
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
        "alphaapp",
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
    expect(report.protocol.version).toBe("0.4.0");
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
    const parsedSub = protocol.api.AppSubmissionV2Schema!.parse(submissionJson);
    expect(protocol.api.appSubmissionV2Digest!(parsedSub)).toBe(report.submission_digest);
    expect(existsSync(join(appDir, "atum", "submission", "assets", "icon.png"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "assets", "ground.svg"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "source.tar"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "conformance-report.json"))).toBe(true);
    expect(existsSync(join(appDir, "atum", "submission", "MANIFEST.json"))).toBe(true);
    const manifestJson = JSON.parse(readFileSync(join(appDir, "atum", "submission", "MANIFEST.json"), "utf8"));
    protocol.api.AppSubmissionBundleV2Schema!.parse(manifestJson);

    // P0-2: Safe atomic handoff destination guards & rollback
    // (a) Unowned non-empty directory MUST be refused untouched
    const unownedOut = join(workRoot, "unowned-important-dir");
    mkdirSync(unownedOut, { recursive: true });
    writeFileSync(join(unownedOut, "keep.txt"), "precious user data\n");
    const unownedRes = runHandoff({ appDir, outDir: unownedOut });
    expect(unownedRes.ok).toBe(false);
    expect(readFileSync(join(unownedOut, "keep.txt"), "utf8")).toBe("precious user data\n");

    // (b) Symlinked output directory AND symlink in parent chain MUST be refused untouched
    const realTargetDir = join(workRoot, "symlink-target-dir");
    mkdirSync(realTargetDir, { recursive: true });
    writeFileSync(join(realTargetDir, "untouched.txt"), "stay intact\n");
    const symlinkOut = join(workRoot, "symlink-out");
    symlinkSync(realTargetDir, symlinkOut);
    const symRes = runHandoff({ appDir, outDir: symlinkOut });
    expect(symRes.ok).toBe(false);
    expect(readFileSync(join(realTargetDir, "untouched.txt"), "utf8")).toBe("stay intact\n");

    const symParentChild = join(symlinkOut, "nested-bundle");
    const symParentRes = runHandoff({ appDir, outDir: symParentChild });
    expect(symParentRes.ok).toBe(false);
    expect(existsSync(join(realTargetDir, "nested-bundle"))).toBe(false);

    // (c) Checkout root & source directories MUST be refused untouched
    expect(runHandoff({ appDir, outDir: appDir }).ok).toBe(false);
    expect(runHandoff({ appDir, outDir: join(appDir, "src") }).ok).toBe(false);

    // (d) Unexpected extra file inside an owned bundle dir AND missing ownership marker MUST be refused untouched!
    const safeBundleDir = join(workRoot, "atomic-bundle-out");
    const firstBundle = runHandoff({ appDir, outDir: safeBundleDir });
    expect(firstBundle.ok).toBe(true);
    const prevManifestRaw = readFileSync(join(safeBundleDir, "MANIFEST.json"), "utf8");
    const prevSubRaw = readFileSync(join(safeBundleDir, "submission.json"), "utf8");

    const strayFile = join(safeBundleDir, "stray-user-notes.txt");
    writeFileSync(strayFile, "do not delete me\n");
    const strayRes = runHandoff({ appDir, outDir: safeBundleDir });
    expect(strayRes.ok).toBe(false);
    expect(readFileSync(strayFile, "utf8")).toBe("do not delete me\n");
    unlinkSync(strayFile);

    // Sol R3 P0-2: A nested user file inside a recognized bundle subdirectory (e.g. atum/user-note.txt)
    // MUST also be refused and preserved untouched!
    const nestedStrayFile = join(safeBundleDir, "atum", "user-note.txt");
    writeFileSync(nestedStrayFile, "keep nested user note\n");
    const nestedStrayRes = runHandoff({ appDir, outDir: safeBundleDir });
    expect(nestedStrayRes.ok).toBe(false);
    expect(readFileSync(nestedStrayFile, "utf8")).toBe("keep nested user note\n");
    unlinkSync(nestedStrayFile);

    // Corrupted MANIFEST.json profile must be refused even when submission.json is valid
    writeFileSync(join(safeBundleDir, "MANIFEST.json"), JSON.stringify({ profile: "unknown/0" }), "utf8");
    const missingMarkerRes = runHandoff({ appDir, outDir: safeBundleDir });
    expect(missingMarkerRes.ok).toBe(false);
    writeFileSync(join(safeBundleDir, "MANIFEST.json"), prevManifestRaw, "utf8");

    // (e) Unowned directory appearing DURING staging MUST be refused untouched by pre-swap ownership recheck!
    const raceUnownedDir = join(workRoot, "race-unowned-dir");
    const raceRes = runHandoff({
      appDir,
      outDir: raceUnownedDir,
      beforeSwap: () => {
        mkdirSync(raceUnownedDir, { recursive: true });
        writeFileSync(join(raceUnownedDir, "appeared-mid-stage.txt"), "keep untouched\n");
      },
    });
    expect(raceRes.ok).toBe(false);
    expect(readFileSync(join(raceUnownedDir, "appeared-mid-stage.txt"), "utf8")).toBe("keep untouched\n");

    // (f) Real post-backup rollback: throw AFTER destDir is moved to backupDir and prove destDir is genuinely restored!
    let sawBackupWithoutDest = false;
    const failedPostBackupSwap = runHandoff({
      appDir,
      outDir: safeBundleDir,
      afterBackupBeforeSwap: ({ backupDir }) => {
        sawBackupWithoutDest = Boolean(backupDir && existsSync(backupDir) && !existsSync(safeBundleDir));
        throw new Error("simulated failure after backup rename");
      },
    });
    expect(failedPostBackupSwap.ok).toBe(false);
    expect(sawBackupWithoutDest).toBe(true);
    expect(readFileSync(join(safeBundleDir, "MANIFEST.json"), "utf8")).toBe(prevManifestRaw);
    expect(readFileSync(join(safeBundleDir, "submission.json"), "utf8")).toBe(prevSubRaw);

    // P0-1: Operator-controlled isolated --attest against an independently started deployed candidate!
    const evidenceFile = join(workRoot, "attested-evidence.json");
    const probeConfigFile = join(workRoot, "attest-probe-config.json");
    const deployedPort = await allocateFreePort();
    const deployedUrl = `http://127.0.0.1:${deployedPort}`;
    const deployedRev = `git:${headSha}`;
    let candidateServer: ChildProcess | null = null;

    try {
      const attestPromise = runAsync(
        devkitBin,
        [
          "verify",
          "--attest",
          "--dir",
          appDir,
          "--url",
          deployedUrl,
          "--deployed-revision",
          deployedRev,
          "--runner",
          "https://ci.example.test/runs/42",
          "--trusted-protocol",
          installerDir,
          "--probe-config-out",
          probeConfigFile,
          "--wait-ready-ms",
          "15000",
          "--out",
          evidenceFile,
        ],
        installerDir,
      );

      // Start the candidate server INDEPENDENTLY outside `verify` once probe config is written.
      await waitForFile(probeConfigFile, 10_000);
      const probeConfig = JSON.parse(readFileSync(probeConfigFile, "utf8")) as {
        env: Record<string, string>;
      };
      candidateServer = spawn(process.execPath, [join(appDir, "src", "server.ts")], {
        cwd: appDir,
        env: {
          ...process.env,
          ...probeConfig.env,
          PORT: String(deployedPort),
          ATUM_APP_REVISION: deployedRev,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      await attestPromise;
    } finally {
      await stopChild(candidateServer);
    }

    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as {
      profile: string;
      deployed_revision: string;
      submission_digest: string;
      live_target: {
        url: string;
        verified_revision: string;
        mock_interactions: { launch_redeems: number; launch_authorizes: number; webhook_replies: number };
      };
      runner: { identity: string; devkit: { version: string; integrity: string } };
      protocol: { version: string; integrity: string; trusted_external: boolean; installed_tree_sha256: string };
      vectors: { path: string; sha256: string }[];
      checks: { id: string; status: string }[];
    };
    expect(evidence.profile).toBe("atum.app-conformance-evidence/1");
    expect(evidence.deployed_revision).toBe(deployedRev);
    expect(evidence.submission_digest).toBe(report.submission_digest);
    expect(evidence.live_target.url).toBe(deployedUrl);
    expect(evidence.live_target.verified_revision).toBe(deployedRev);
    expect(evidence.live_target.mock_interactions.launch_redeems).toBeGreaterThan(0);
    expect(evidence.live_target.mock_interactions.launch_authorizes).toBeGreaterThan(0);
    expect(evidence.live_target.mock_interactions.webhook_replies).toBeGreaterThan(0);
    expect(evidence.runner.identity).toBe("https://ci.example.test/runs/42");
    expect(evidence.runner.devkit.version).toBe("0.5.0");
    expect(evidence.runner.devkit.integrity).toMatch(/^sha512-/u);
    expect(evidence.protocol.version).toBe("0.4.0");
    expect(evidence.protocol.trusted_external).toBe(true);
    expect(evidence.protocol.installed_tree_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(evidence.vectors.length).toBeGreaterThanOrEqual(9);
    expect(evidence.checks.filter((c) => c.status === "fail" || c.status === "unavailable")).toEqual([]);

    // P0-1 negative tests:
    // 1. --attest MUST refuse local spawn (missing --url)
    await expect(
      runAsync(
        devkitBin,
        ["verify", "--attest", "--dir", appDir, "--deployed-revision", deployedRev, "--runner", "https://ci.example.test/runs/43"],
        installerDir,
      ),
    ).rejects.toThrow();

    // 2. --attest MUST refuse untrusted protocol inside appDir (invoking app-local devkit without external --trusted-protocol)
    const appDevkitBin = join(appDir, "node_modules", ".bin", "atum-app");
    await expect(
      runAsync(
        appDevkitBin,
        ["verify", "--attest", "--dir", appDir, "--url", deployedUrl, "--deployed-revision", deployedRev, "--runner", "https://ci.example.test/runs/44"],
        appDir,
      ),
    ).rejects.toThrow();
    await expect(
      runAsync(
        devkitBin,
        ["verify", "--attest", "--dir", appDir, "--url", deployedUrl, "--deployed-revision", deployedRev, "--runner", "https://ci.example.test/runs/45", "--trusted-protocol", appDir],
        installerDir,
      ),
    ).rejects.toThrow();

    // 2b. P0-1: Symlinked checkout root MUST NOT bypass trusted-protocol containment!
    const symlinkedAppDir = join(workRoot, "symlinked-app-checkout");
    symlinkSync(appDir, symlinkedAppDir);
    await expect(
      runAsync(
        devkitBin,
        [
          "verify",
          "--attest",
          "--dir",
          symlinkedAppDir,
          "--url",
          deployedUrl,
          "--deployed-revision",
          deployedRev,
          "--runner",
          "https://ci.example.test/runs/45a",
          "--trusted-protocol",
          appDir,
        ],
        installerDir,
      ),
    ).rejects.toThrow(/outside the target app checkout|inside target app checkout/u);
    await expect(
      runAsync(
        devkitBin,
        [
          "verify",
          "--attest",
          "--dir",
          appDir,
          "--url",
          deployedUrl,
          "--deployed-revision",
          deployedRev,
          "--runner",
          "https://ci.example.test/runs/45b",
          "--trusted-protocol",
          symlinkedAppDir,
        ],
        installerDir,
      ),
    ).rejects.toThrow(/outside the target app checkout|inside target app checkout/u);

    // 2c. P0-1: Health 3xx redirect MUST be refused in --attest even if the redirect target reports expected revision!
    const redirectHealthTarget = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "X-Atum-App-Revision": deployedRev });
      res.end(JSON.stringify({ ok: true, status: "ready", revision: deployedRev }));
    });
    const redirectHealthTargetPort = await allocateFreePort();
    await new Promise<void>((r) => redirectHealthTarget.listen(redirectHealthTargetPort, "127.0.0.1", r));
    const redirectHealthServer = createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${redirectHealthTargetPort}/healthz` });
      res.end();
    });
    const redirectHealthPort = await allocateFreePort();
    await new Promise<void>((r) => redirectHealthServer.listen(redirectHealthPort, "127.0.0.1", r));
    try {
      await expect(
        runAsync(
          devkitBin,
          [
            "verify",
            "--attest",
            "--dir",
            appDir,
            "--url",
            `http://127.0.0.1:${redirectHealthPort}`,
            "--deployed-revision",
            deployedRev,
            "--runner",
            "https://ci.example.test/runs/45c",
            "--trusted-protocol",
            installerDir,
            "--wait-ready-ms",
            "1000",
          ],
          installerDir,
        ),
      ).rejects.toThrow(/redirect HTTP 302/u);
    } finally {
      await new Promise<void>((r) => redirectHealthServer.close(() => r()));
      await new Promise<void>((r) => redirectHealthTarget.close(() => r()));
    }

    // 2d. P0-1: Mid-run deployed revision drift MUST be refused by post-probe health re-check!
    const driftBackendPort = await allocateFreePort();
    const driftProxyPort = await allocateFreePort();
    const driftProbeConfigFile = join(workRoot, "drift-probe-config.json");
    let healthCheckCount = 0;
    const driftProxy = createServer((req, res) => {
      void (async () => {
        const reqUrl = req.url ?? "/";
        if (reqUrl === "/healthz" || reqUrl === "/api/atum/health") {
          try {
            const backendHealth = await fetch(`http://127.0.0.1:${driftBackendPort}/healthz`, {
              signal: AbortSignal.timeout(500),
            });
            if (!backendHealth.ok) {
              res.writeHead(503);
              res.end("backend not ready");
              return;
            }
          } catch {
            res.writeHead(503);
            res.end("backend starting");
            return;
          }
          healthCheckCount += 1;
          const rev = healthCheckCount === 1 ? deployedRev : "git:0000000drifted";
          res.writeHead(200, { "Content-Type": "application/json", "X-Atum-App-Revision": rev });
          res.end(JSON.stringify({ ok: true, status: "ready", revision: rev }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        }
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined && k.toLowerCase() !== "host" && k.toLowerCase() !== "content-length") {
            headers[k] = Array.isArray(v) ? v.join(", ") : v;
          }
        }
        const upstreamInit: RequestInit = {
          method: req.method ?? "GET",
          headers,
          redirect: "manual",
          ...(req.method !== "GET" && req.method !== "HEAD" && body ? { body } : {}),
        };
        const upstream = await fetch(`http://127.0.0.1:${driftBackendPort}${reqUrl}`, upstreamInit);
        const outHeaders: Record<string, string | string[]> = {};
        upstream.headers.forEach((val, key) => {
          if (key.toLowerCase() === "set-cookie") return;
          outHeaders[key] = val;
        });
        const setCookies = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
        if (setCookies.length > 0) {
          outHeaders["set-cookie"] = setCookies;
        }
        const respBuf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, outHeaders);
        res.end(respBuf);
      })();
    });
    await new Promise<void>((r) => driftProxy.listen(driftProxyPort, "127.0.0.1", r));
    let driftBackendServer: ChildProcess | null = null;
    try {
      const driftAttestPromise = runAsync(
        devkitBin,
        [
          "verify",
          "--attest",
          "--dir",
          appDir,
          "--url",
          `http://127.0.0.1:${driftProxyPort}`,
          "--deployed-revision",
          deployedRev,
          "--runner",
          "https://ci.example.test/runs/45d",
          "--trusted-protocol",
          installerDir,
          "--probe-config-out",
          driftProbeConfigFile,
          "--wait-ready-ms",
          "15000",
          "--out",
          join(workRoot, "drift-evidence.json"),
        ],
        installerDir,
      );
      await waitForFile(driftProbeConfigFile, 10_000);
      const driftProbeCfg = JSON.parse(readFileSync(driftProbeConfigFile, "utf8")) as { env: Record<string, string> };
      driftBackendServer = spawn(process.execPath, [join(appDir, "src", "server.ts")], {
        cwd: appDir,
        env: { ...process.env, ...driftProbeCfg.env, PORT: String(driftBackendPort), ATUM_APP_REVISION: deployedRev },
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Wait briefly for backend to bind before HTTP probes hit it
      await new Promise((r) => setTimeout(r, 400));
      await expect(driftAttestPromise).rejects.toThrow(/0000000drifted|revision/u);
      expect(healthCheckCount).toBeGreaterThanOrEqual(2);
    } finally {
      await stopChild(driftBackendServer);
      await new Promise<void>((r) => driftProxy.close(() => r()));
    }

    // 3. --attest MUST refuse symlinked --out evidence path
    const symlinkEvidencePath = join(symlinkOut, "evidence.json");
    const mismatchPort = await allocateFreePort();
    const mismatchServer = spawn(process.execPath, [join(appDir, "src", "server.ts")], {
      cwd: appDir,
      env: { ...process.env, PORT: String(mismatchPort), ATUM_APP_REVISION: "git:0000000deadbeef" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      // Wait for healthz
      await new Promise((r) => setTimeout(r, 400));
      // 4. --attest MUST refuse mismatched live revision on /healthz
      await expect(
        runAsync(
          devkitBin,
          [
            "verify",
            "--attest",
            "--dir",
            appDir,
            "--url",
            `http://127.0.0.1:${mismatchPort}`,
            "--deployed-revision",
            deployedRev,
            "--runner",
            "https://ci.example.test/runs/46",
            "--trusted-protocol",
            installerDir,
            "--out",
            symlinkEvidencePath,
          ],
          installerDir,
        ),
      ).rejects.toThrow();
    } finally {
      await stopChild(mismatchServer);
    }

    // P1-4: Tampering with installed node_modules/@atum-platform/app-protocol/dist MUST be refused by handoff!
    const protoDistFile = join(appDir, "node_modules", "@atum-platform", "app-protocol", "dist", "cjs", "index.js");
    const origProtoDist = readFileSync(protoDistFile, "utf8");
    writeFileSync(protoDistFile, `${origProtoDist}\n// tampered\n`);
    expect(() => run("npm", ["run", "atum:handoff"], appDir)).toThrow();
    writeFileSync(protoDistFile, origProtoDist);

    // Handoff & --attest MUST refuse on dirty git tree (even with explicit --deployed-revision!)
    const aboutPath = join(appDir, "atum", "about.json");
    const origAbout = readFileSync(aboutPath, "utf8");
    writeFileSync(aboutPath, origAbout.replace("Alpha App", "Alpha App Edited"));
    expect(() => run("npm", ["run", "atum:handoff"], appDir)).toThrow();
    await expect(
      runAsync(
        devkitBin,
        [
          "verify",
          "--attest",
          "--dir",
          appDir,
          "--url",
          deployedUrl,
          "--deployed-revision",
          deployedRev,
          "--runner",
          "https://ci.example.test/runs/47",
          "--trusted-protocol",
          installerDir,
        ],
        installerDir,
      ),
    ).rejects.toThrow();

    // Handoff MUST also refuse after committing the edit without re-running atum:verify!
    commitAllInGit(appDir, "edit about without re-verify");
    expect(() => run("npm", ["run", "atum:handoff"], appDir)).toThrow();

    // Doctor check passes cleanly and confirms S2 capabilities.
    const doctorOut = JSON.parse(run(appDevkitBin, ["doctor"], appDir)) as {
      ok: boolean;
      capabilities: { l2Ready: boolean; protocolL2: boolean; adapterV2Launch: boolean; devkitL2: boolean };
      ownedFiles: { filename: string; status: string }[];
    };
    expect(doctorOut.ok).toBe(true);
    expect(doctorOut.capabilities).toEqual({
      protocolL2: true,
      adapterV2Launch: true,
      devkitL2: true,
      l2Ready: true,
    });
    expect(doctorOut.ownedFiles.every((f) => f.status === "intact")).toBe(true);
  }, 150_000);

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
      ["init", appDir, "--bootstrap-dir", bootstrapReleaseDir, "--slug", "betaapp", "--origin", "https://beta.example.test"],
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
    expect(report.protocol.version).toBe("0.4.0");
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
    // The isolated registry must also supply Sharp and the current host's native binaries.
    const sharpPackages = [
      "sharp", "detect-libc", "semver",
      ...readdirSync(join(repoRoot, "node_modules", "@img")).map((name) => `@img/${name}`),
    ].map((name) => {
      const { manifest, path } = packDirectory(join(repoRoot, "node_modules", name), registryPacksDir);
      return { name, version: String(manifest.version), path, manifest };
    });

    const registry = await startLocalRegistry([
      ...sharpPackages,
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
        ["init", appModified, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctora", "--origin", "https://doctora.example.test"],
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
      commitAllInGit(appModified, "registry mode baseline");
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
      // Unsubscribed: H9 is left out of the wire report.
      expect(reportA.checks.some((c) => c.id === "H9")).toBe(false);

      // Also exercise the freshly installed registry CLI, without a prior local-pack migration.
      const fresh = join(workRoot, "freshregistry");
      await runAsync(devkitBin, ["init", fresh, "--use-registry", "--registry", registry.url], installerDir);
      await runAsync("npm", ["ci", "--ignore-scripts", "--registry", registry.url], fresh);
      for (const enabled of ["", "1"]) {
        await runAsync("npm", ["run", "atum:verify"], fresh, { ...process.env, ATUM_CHIP_REFRESH_ENABLED: enabled });
        const report = JSON.parse(readFileSync(join(fresh, "atum", "conformance-report.json"), "utf8")) as typeof reportA;
        expect(report.protocol.mode).toBe("registry");
        expect(report.partial).toBe(false);
        expect(report.checks.find((c) => c.id === "H9")?.status).toBe(enabled ? "pass" : undefined);
      }
      rmSync(fresh, { recursive: true, force: true });

      // Clean registry handoff succeeds before tampering
      const regHandoffOk = runHandoff({ appDir: appModified, outDir: join(workRoot, "registry-handoff-ok") });
      expect(regHandoffOk.ok).toBe(true);

      // P1-4: Modifying an installed file under node_modules/@atum-platform/app-protocol/dist/ in registry mode
      // MUST cause BOTH verify AND handoff to refuse (even though no .tgz archive exists on disk)!
      const regProtoDistFile = join(
        appModified,
        "node_modules",
        "@atum-platform",
        "app-protocol",
        "dist",
        "cjs",
        "index.js",
      );
      const origRegProtoDist = readFileSync(regProtoDistFile, "utf8");
      writeFileSync(regProtoDistFile, `${origRegProtoDist}\n// registry-mode tampering\n`);
      try {
        await expect(runAsync("npm", ["run", "atum:verify"], appModified)).rejects.toThrow();
        const regHandoffTampered = runHandoff({
          appDir: appModified,
          outDir: join(workRoot, "registry-handoff-tampered"),
        });
        expect(regHandoffTampered.ok).toBe(false);
        if (!regHandoffTampered.ok) {
          expect(regHandoffTampered.reason).toBe("protocol_installed_integrity_mismatch");
        }
      } finally {
        writeFileSync(regProtoDistFile, origRegProtoDist);
      }

      // Sol R3 P1-4: Modifying a reviewed package.json field outside the old 9-key list (e.g. engines.node)
      // MUST also cause BOTH verify AND handoff to refuse in registry mode!
      const regProtoPkgPath = join(
        appModified,
        "node_modules",
        "@atum-platform",
        "app-protocol",
        "package.json",
      );
      const origRegProtoPkg = readFileSync(regProtoPkgPath, "utf8");
      const tamperedPkg = JSON.parse(origRegProtoPkg) as { engines?: { node?: string } };
      tamperedPkg.engines = { ...(tamperedPkg.engines ?? {}), node: ">=999" };
      writeFileSync(regProtoPkgPath, `${JSON.stringify(tamperedPkg, null, 2)}\n`);
      try {
        await expect(runAsync("npm", ["run", "atum:verify"], appModified)).rejects.toThrow();
        const regHandoffPkgTampered = runHandoff({
          appDir: appModified,
          outDir: join(workRoot, "registry-handoff-pkg-tampered"),
        });
        expect(regHandoffPkgTampered.ok).toBe(false);
        if (!regHandoffPkgTampered.ok) {
          expect(regHandoffPkgTampered.reason).toBe("protocol_installed_integrity_mismatch");
        }
      } finally {
        writeFileSync(regProtoPkgPath, origRegProtoPkg);
      }

      // Case B: read-only vendor/atum triggers rollback leaving package.json, package-lock.json, and vendor intact
      const appFail = join(workRoot, "app-doctor-fail");
      await runAsync(
        devkitBin,
        ["init", appFail, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctorfail", "--origin", "https://doctorfail.example.test"],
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
        ["init", appDirEntry, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctorc", "--origin", "https://doctorc.example.test"],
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

      // Case D (P1-10): Registry offering a stripped adapter lacking redeemLaunch/authorizeLaunch
      // MUST be refused by doctor --use-registry BEFORE modifying package.json!
      const strippedAdapterDir = join(workRoot, "stripped-adapter-pkg");
      mkdirSync(join(strippedAdapterDir, "dist"), { recursive: true });
      writeFileSync(
        join(strippedAdapterDir, "package.json"),
        JSON.stringify({
          name: "@anka-ventures/expert-atum",
          version: "0.5.0",
          type: "module",
          exports: {
            ".": "./dist/index.js",
            "./bot-api": "./dist/bot-api.js",
          },
        }),
      );
      writeFileSync(join(strippedAdapterDir, "dist", "index.js"), "export {};\n");
      writeFileSync(
        join(strippedAdapterDir, "dist", "bot-api.js"),
        "export function createAtumBotClient() { return { sendMessage() {} }; }\n",
      );
      const strippedPack = packDirectory(strippedAdapterDir, registryPacksDir);
      const brokenRegistry = await startLocalRegistry([
        ...sharpPackages,
        {
          name: bootstrapManifest.packages.protocol.name,
          version: bootstrapManifest.packages.protocol.version,
          path: regProtocol.path,
          manifest: protocolManifest,
        },
        {
          name: "@anka-ventures/expert-atum",
          version: "0.5.0",
          path: strippedPack.path,
          manifest: strippedPack.manifest,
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
        const appMissingExports = join(workRoot, "app-doctor-missing-s2");
        await runAsync(
          devkitBin,
          ["init", appMissingExports, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctord", "--origin", "https://doctord.example.test"],
          installerDir,
        );
        await runAsync("npm", ["ci", "--ignore-scripts"], appMissingExports);
        const pkgBeforeD = readFileSync(join(appMissingExports, "package.json"), "utf8");
        await expect(
          runAsync(
            join(appMissingExports, "node_modules", ".bin", "atum-app"),
            ["doctor", "--use-registry", "--registry", brokenRegistry.url],
            appMissingExports,
          ),
        ).rejects.toThrow(/redeemLaunch|authorizeLaunch/u);
        expect(readFileSync(join(appMissingExports, "package.json"), "utf8")).toBe(pkgBeforeD);
      } finally {
        await brokenRegistry.close();
      }

      // Case H (S1 P2 restored): On macOS, a deny-search ACL persists across chmod during post-commit
      // stage disposal. Conversion MUST still exit 0 with ok: true and a non-fatal cleanup warning.
      if (process.platform === "darwin") {
        const appAclDisposal = join(workRoot, "app-doctor-acl-disposal");
        await runAsync(
          devkitBin,
          ["init", appAclDisposal, "--bootstrap-dir", bootstrapLocalDir, "--slug", "doctorh", "--origin", "https://doctorh.example.test"],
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
  }, 240_000);
});
