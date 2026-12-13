import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readOwnedVendorManifest, sha256Hex } from "./bootstrap.js";
import {
  ADAPTER_PACKAGE_NAME,
  compareSemver,
  DEVKIT_PACKAGE_NAME,
  PROTOCOL_PACKAGE_NAME,
  resolveAppLocalPackage,
  resolveAppProtocol,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";

export interface DoctorOptions {
  readonly appDir: string;
  readonly useRegistry?: boolean | undefined;
  readonly registry?: string | undefined;
  readonly protocolVersion?: string | undefined;
  readonly adapterVersion?: string | undefined;
  readonly devkitVersion?: string | undefined;
  readonly minAdapterVersion?: string | undefined;
}

export interface DoctorCheckResult {
  readonly ok: boolean;
  readonly mode: "check";
  readonly notice: string;
  readonly protocol: { readonly version: string; readonly appLocal: boolean; readonly sourceMode: string } | null;
  readonly adapter: { readonly version: string; readonly appLocal: boolean } | null;
  readonly devkit: { readonly version: string; readonly appLocal: boolean } | null;
  readonly ownedFiles: readonly { readonly filename: string; readonly status: "intact" | "modified" | "missing" }[];
  readonly issues: readonly string[];
}

export interface DoctorRegistryResult {
  readonly ok: true;
  readonly mode: "use-registry";
  readonly notice: string;
  readonly installed: {
    readonly protocol: { readonly name: string; readonly version: string; readonly integrity: string };
    readonly adapter: { readonly name: string; readonly version: string; readonly integrity: string };
    readonly devkit: { readonly name: string; readonly version: string; readonly integrity: string };
  };
  readonly removedOwnedFiles: readonly string[];
  readonly preservedModifiedFiles: readonly string[];
  readonly removedVendorAtumDir: boolean;
}

interface PackageJsonShape {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

interface LockPackageEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
}

function runNpm(args: readonly string[], cwd: string, registry?: string): void {
  const fullArgs = [...args];
  if (registry) {
    fullArgs.push("--registry", registry);
  }
  execFileSync("npm", fullArgs, {
    cwd,
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function verifyTempInstalledPackage(
  tempDir: string,
  lockPackages: Record<string, LockPackageEntry>,
  pkgName: string,
  minVersion?: string,
): { readonly name: string; readonly version: string; readonly integrity: string } {
  const pkgJsonPath = join(tempDir, "node_modules", ...pkgName.split("/"), "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`Registry verification failed: ${pkgName} was not installed in temp verification directory.`);
  }
  const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== pkgName || typeof manifest.version !== "string") {
    throw new Error(`Registry verification failed: unexpected package metadata for ${pkgName}.`);
  }
  if (minVersion && compareSemver(manifest.version, minVersion) < 0) {
    throw new Error(
      `Registry verification failed: ${pkgName}@${manifest.version} is older than required minimum ${minVersion}.`,
    );
  }
  const lockEntry = lockPackages[`node_modules/${pkgName}`];
  if (!lockEntry || typeof lockEntry.integrity !== "string" || lockEntry.integrity.length === 0) {
    throw new Error(`Registry verification failed: missing lockfile integrity for ${pkgName}.`);
  }
  if (lockEntry.resolved && lockEntry.resolved.startsWith("file:")) {
    throw new Error(`Registry verification failed: ${pkgName} resolved from local file instead of registry.`);
  }
  return {
    name: manifest.name,
    version: manifest.version,
    integrity: lockEntry.integrity,
  };
}

function runDoctorUseRegistry(options: DoctorOptions): DoctorRegistryResult {
  const appDir = resolve(options.appDir);
  const pkgJsonPath = join(appDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`No package.json found at ${appDir}`);
  }
  const lockPath = join(appDir, "package-lock.json");
  const originalPkgRaw = readFileSync(pkgJsonPath, "utf8");
  const originalLockRaw = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
  const pkg = JSON.parse(originalPkgRaw) as PackageJsonShape;

  const owned = readOwnedVendorManifest(appDir);
  const ownedByName = new Map<string, string>();
  if (owned) {
    for (const entry of Object.values(owned.files)) {
      ownedByName.set(entry.name, entry.version);
    }
  }

  const targetProtocolSpec =
    options.protocolVersion ?? ownedByName.get(PROTOCOL_PACKAGE_NAME) ?? "0.1.0";
  const targetAdapterSpec =
    options.adapterVersion ?? ownedByName.get(ADAPTER_PACKAGE_NAME) ?? "0.1.0";
  const targetDevkitSpec =
    options.devkitVersion ?? ownedByName.get(DEVKIT_PACKAGE_NAME) ?? "0.1.0";

  // Step 1: Install into a clean temporary directory FIRST and verify name, version, and integrity.
  const tempDir = mkdtempSync(join(tmpdir(), "atum-doctor-registry-"));
  let verified: {
    protocol: { readonly name: string; readonly version: string; readonly integrity: string };
    adapter: { readonly name: string; readonly version: string; readonly integrity: string };
    devkit: { readonly name: string; readonly version: string; readonly integrity: string };
  };
  try {
    writeFileSync(
      join(tempDir, "package.json"),
      `${JSON.stringify(
        {
          name: "atum-doctor-registry-probe",
          private: true,
          type: "module",
          dependencies: {
            [PROTOCOL_PACKAGE_NAME]: targetProtocolSpec,
            [ADAPTER_PACKAGE_NAME]: targetAdapterSpec,
          },
          devDependencies: {
            [DEVKIT_PACKAGE_NAME]: targetDevkitSpec,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    runNpm(["install", "--ignore-scripts"], tempDir, options.registry);
    const tempLock = JSON.parse(readFileSync(join(tempDir, "package-lock.json"), "utf8")) as {
      packages?: Record<string, LockPackageEntry>;
    };
    const lockPackages = tempLock.packages ?? {};
    verified = {
      protocol: verifyTempInstalledPackage(tempDir, lockPackages, PROTOCOL_PACKAGE_NAME),
      adapter: verifyTempInstalledPackage(
        tempDir,
        lockPackages,
        ADAPTER_PACKAGE_NAME,
        options.minAdapterVersion,
      ),
      devkit: verifyTempInstalledPackage(tempDir, lockPackages, DEVKIT_PACKAGE_NAME),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // Step 2: Only after temp verification succeeds, rewrite the three specs and reinstall in appDir.
  const nextPkg: PackageJsonShape = {
    ...pkg,
    dependencies: {
      ...(pkg.dependencies ?? {}),
      [PROTOCOL_PACKAGE_NAME]: verified.protocol.version,
      [ADAPTER_PACKAGE_NAME]: verified.adapter.version,
    },
    devDependencies: {
      ...(pkg.devDependencies ?? {}),
      [DEVKIT_PACKAGE_NAME]: verified.devkit.version,
    },
  };
  writeFileSync(pkgJsonPath, `${JSON.stringify(nextPkg, null, 2)}\n`, "utf8");

  try {
    runNpm(["install", "--ignore-scripts"], appDir, options.registry);
  } catch (error) {
    // Roll back manifest and lockfile on failure; leave vendor/atum untouched.
    writeFileSync(pkgJsonPath, originalPkgRaw, "utf8");
    if (originalLockRaw !== null) {
      writeFileSync(lockPath, originalLockRaw, "utf8");
    }
    throw new Error(
      `Registry install inside ${appDir} failed; reverted package.json and left vendor/atum/ untouched: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // Step 3: Remove ONLY files listed in OWNED.json whose current SHA-256 still matches.
  const removedOwnedFiles: string[] = [];
  const preservedModifiedFiles: string[] = [];
  let removedVendorAtumDir = false;
  const vendorAtumDir = join(appDir, "vendor", "atum");
  const ownedPath = join(vendorAtumDir, "OWNED.json");

  if (owned && existsSync(vendorAtumDir)) {
    for (const [filename, entry] of Object.entries(owned.files)) {
      if (basename(filename) !== filename || filename.includes("..")) {
        continue;
      }
      const filePath = join(vendorAtumDir, filename);
      if (!existsSync(filePath)) continue;
      const currentSha = sha256Hex(readFileSync(filePath));
      if (currentSha === entry.sha256) {
        unlinkSync(filePath);
        removedOwnedFiles.push(filename);
      } else {
        preservedModifiedFiles.push(filename);
      }
    }

    // Remove OWNED.json once we finish processing owned files (or keep it if modified files remain?
    // Keeping OWNED.json only if modified files remain would leave vendor/atum non-empty either way;
    // removing OWNED.json when no modified files remain lets vendor/atum/ be cleaned if empty).
    if (preservedModifiedFiles.length === 0 && existsSync(ownedPath)) {
      unlinkSync(ownedPath);
    }

    // Step 4: Remove vendor/atum/ ONLY when it is now empty. NEVER remove vendor/.
    if (existsSync(vendorAtumDir) && readdirSync(vendorAtumDir).length === 0) {
      rmdirSync(vendorAtumDir);
      removedVendorAtumDir = true;
    }
  }

  return {
    ok: true,
    mode: "use-registry",
    notice: S1_PARTIAL_NOTICE,
    installed: verified,
    removedOwnedFiles,
    preservedModifiedFiles,
    removedVendorAtumDir,
  };
}

export function runDoctor(options: DoctorOptions): DoctorCheckResult | DoctorRegistryResult {
  if (options.useRegistry) {
    return runDoctorUseRegistry(options);
  }

  const appDir = resolve(options.appDir);
  const issues: string[] = [];

  let protocolInfo: { readonly version: string; readonly appLocal: boolean; readonly sourceMode: string } | null = null;
  try {
    const resolved = resolveAppProtocol(appDir);
    const owned = readOwnedVendorManifest(appDir);
    protocolInfo = {
      version: resolved.version,
      appLocal: resolved.appLocal,
      sourceMode: owned ? owned.protocol_mode : "registry",
    };
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }

  const adapter = resolveAppLocalPackage(appDir, ADAPTER_PACKAGE_NAME);
  if (!adapter || !adapter.appLocal) {
    issues.push(
      `${ADAPTER_PACKAGE_NAME} is not installed inside ${appDir}/node_modules. Run "npm ci --ignore-scripts".`,
    );
  }

  const devkit = resolveAppLocalPackage(appDir, DEVKIT_PACKAGE_NAME);
  if (!devkit || !devkit.appLocal) {
    issues.push(
      `${DEVKIT_PACKAGE_NAME} is not installed inside ${appDir}/node_modules. Run "npm ci --ignore-scripts".`,
    );
  }

  const ownedFiles: { filename: string; status: "intact" | "modified" | "missing" }[] = [];
  const owned = readOwnedVendorManifest(appDir);
  if (owned) {
    const vendorAtumDir = join(appDir, "vendor", "atum");
    for (const [filename, entry] of Object.entries(owned.files)) {
      const filePath = join(vendorAtumDir, filename);
      if (!existsSync(filePath)) {
        ownedFiles.push({ filename, status: "missing" });
        issues.push(`Owned vendor file missing: vendor/atum/${filename}`);
      } else {
        const currentSha = sha256Hex(readFileSync(filePath));
        if (currentSha === entry.sha256) {
          ownedFiles.push({ filename, status: "intact" });
        } else {
          ownedFiles.push({ filename, status: "modified" });
          issues.push(`Owned vendor file modified locally: vendor/atum/${filename}`);
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    mode: "check",
    notice: S1_PARTIAL_NOTICE,
    protocol: protocolInfo,
    adapter: adapter ? { version: adapter.version, appLocal: adapter.appLocal } : null,
    devkit: devkit ? { version: devkit.version, appLocal: devkit.appLocal } : null,
    ownedFiles,
    issues,
  };
}
