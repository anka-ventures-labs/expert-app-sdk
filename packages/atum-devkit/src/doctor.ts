import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  readOwnedVendorManifest,
  resolveProtocolProvenance,
  sha256Hex,
} from "./bootstrap.js";
import {
  ADAPTER_PACKAGE_NAME,
  compareSemver,
  DEVKIT_PACKAGE_NAME,
  PROTOCOL_PACKAGE_NAME,
  REQUIRED_L2_EXPORTS,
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

export interface S2CapabilityProbe {
  readonly protocolL2: boolean;
  readonly adapterV2Launch: boolean;
  readonly devkitL2: boolean;
  readonly l2Ready: boolean;
}

export interface DoctorCheckResult {
  readonly ok: boolean;
  readonly mode: "check";
  readonly notice: string;
  readonly capabilities: S2CapabilityProbe;
  readonly protocol: { readonly version: string; readonly appLocal: boolean; readonly sourceMode: string } | null;
  readonly adapter: { readonly version: string; readonly appLocal: boolean } | null;
  readonly devkit: { readonly version: string; readonly appLocal: boolean } | null;
  readonly ownedFiles: readonly { readonly filename: string; readonly status: "intact" | "modified" | "missing" }[];
  readonly issues: readonly string[];
}

export interface VerifiedRegistryPackage {
  readonly name: string;
  readonly version: string;
  readonly resolved: string;
  readonly integrity: string;
}

export interface DoctorRegistryResult {
  readonly ok: true;
  readonly mode: "use-registry";
  readonly notice: string;
  readonly capabilities: S2CapabilityProbe;
  readonly installed: {
    readonly protocol: VerifiedRegistryPackage;
    readonly adapter: VerifiedRegistryPackage;
    readonly devkit: VerifiedRegistryPackage;
  };
  readonly removedOwnedFiles: readonly string[];
  readonly preservedModifiedFiles: readonly string[];
  readonly removedVendorAtumDir: boolean;
  readonly warnings?: readonly string[] | undefined;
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
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

interface PackageLockShape {
  packages?: Record<string, LockPackageEntry>;
  dependencies?: Record<string, { version?: string; resolved?: string; integrity?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

const TARGET_PACKAGE_NAMES = [
  PROTOCOL_PACKAGE_NAME,
  ADAPTER_PACKAGE_NAME,
  DEVKIT_PACKAGE_NAME,
] as const;

const VENDOR_ATUM_RE = /(?:^|[\\/])vendor[\\/]atum(?:[\\/]|$)/u;

function runNpm(args: readonly string[], cwd: string, options: { registry?: string | undefined; cacheDir?: string | undefined } = {}): void {
  const fullArgs = [...args];
  if (options.cacheDir) {
    fullArgs.push("--cache", options.cacheDir);
  }
  if (options.registry) {
    fullArgs.push("--registry", options.registry);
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

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function verifyTempInstalledPackage(
  tempDir: string,
  lockPackages: Record<string, LockPackageEntry>,
  pkgName: string,
  minVersion?: string,
): VerifiedRegistryPackage {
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
  if (typeof lockEntry.resolved !== "string" || lockEntry.resolved.length === 0) {
    throw new Error(`Registry verification failed: missing lockfile resolved URL for ${pkgName}.`);
  }
  if (lockEntry.resolved.startsWith("file:")) {
    throw new Error(`Registry verification failed: ${pkgName} resolved from local file instead of registry.`);
  }
  if (lockEntry.version !== manifest.version) {
    throw new Error(
      `Registry verification failed: lockfile version ${String(lockEntry.version)} does not match installed ${manifest.version} for ${pkgName}.`,
    );
  }
  return {
    name: manifest.name,
    version: manifest.version,
    resolved: lockEntry.resolved,
    integrity: lockEntry.integrity,
  };
}

function isTargetLockKey(lockKey: string, pkgName: string): boolean {
  return lockKey === `node_modules/${pkgName}` || lockKey.endsWith(`/node_modules/${pkgName}`);
}

function stripStaleLockEntries(
  originalLockRaw: string,
  nextPkg: PackageJsonShape,
  registry?: string,
): string | null {
  let lock: PackageLockShape;
  try {
    lock = JSON.parse(originalLockRaw) as PackageLockShape;
  } catch {
    return null;
  }
  if (!lock || typeof lock !== "object") return null;

  let targetRegistryOrigin: string | null = null;
  if (registry) {
    try {
      targetRegistryOrigin = new URL(registry).origin;
    } catch {
      targetRegistryOrigin = null;
    }
  }

  const isDifferentRegistryUrl = (urlStr: unknown): boolean => {
    if (!targetRegistryOrigin || typeof urlStr !== "string" || urlStr.startsWith("file:")) {
      return false;
    }
    try {
      return new URL(urlStr).origin !== targetRegistryOrigin;
    } catch {
      return false;
    }
  };

  if (lock.packages && typeof lock.packages === "object") {
    const rootEntry = lock.packages[""];
    if (rootEntry && typeof rootEntry === "object") {
      if (nextPkg.dependencies) {
        rootEntry.dependencies = { ...nextPkg.dependencies };
      }
      if (nextPkg.devDependencies) {
        rootEntry.devDependencies = { ...nextPkg.devDependencies };
      }
    }

    for (const key of Object.keys(lock.packages)) {
      if (key === "") continue;
      const entry = lock.packages[key];
      const matchesTarget = TARGET_PACKAGE_NAMES.some((pkgName) => isTargetLockKey(key, pkgName));
      const referencesVendorAtum =
        VENDOR_ATUM_RE.test(key) ||
        (typeof entry?.resolved === "string" && VENDOR_ATUM_RE.test(entry.resolved));
      if (matchesTarget || referencesVendorAtum || isDifferentRegistryUrl(entry?.resolved)) {
        delete lock.packages[key];
      }
    }
  }

  if (lock.dependencies && typeof lock.dependencies === "object") {
    for (const key of Object.keys(lock.dependencies)) {
      const entry = lock.dependencies[key];
      const isTarget = (TARGET_PACKAGE_NAMES as readonly string[]).includes(key);
      const referencesVendorAtum =
        (typeof entry?.version === "string" && VENDOR_ATUM_RE.test(entry.version)) ||
        (typeof entry?.resolved === "string" && VENDOR_ATUM_RE.test(entry.resolved));
      if (isTarget || referencesVendorAtum || isDifferentRegistryUrl(entry?.resolved)) {
        delete lock.dependencies[key];
      }
    }
  }

  return `${JSON.stringify(lock, null, 2)}\n`;
}

function validateConvertedLockAndInstall(
  appDir: string,
  verified: {
    readonly protocol: VerifiedRegistryPackage;
    readonly adapter: VerifiedRegistryPackage;
    readonly devkit: VerifiedRegistryPackage;
  },
): void {
  const lockPath = join(appDir, "package-lock.json");
  if (!existsSync(lockPath)) {
    throw new Error("Post-install validation failed: package-lock.json was not generated.");
  }

  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as PackageLockShape;
  const packages = lock.packages;
  if (!packages || typeof packages !== "object") {
    throw new Error("Post-install validation failed: package-lock.json is missing packages map.");
  }

  const expectedList: readonly VerifiedRegistryPackage[] = [
    verified.protocol,
    verified.adapter,
    verified.devkit,
  ];

  for (const expected of expectedList) {
    const lockKey = `node_modules/${expected.name}`;
    const entry = packages[lockKey];
    if (!entry) {
      throw new Error(`Post-install validation failed: package-lock.json is missing ${lockKey}.`);
    }
    if (entry.version !== expected.version) {
      throw new Error(
        `Post-install validation failed: ${expected.name} locked version ${String(entry.version)} does not match probed version ${expected.version}.`,
      );
    }
    if (typeof entry.resolved !== "string" || entry.resolved.length === 0 || entry.resolved.startsWith("file:")) {
      throw new Error(
        `Post-install validation failed: ${expected.name} resolved to ${JSON.stringify(entry.resolved)} instead of a registry tarball.`,
      );
    }
    if (entry.resolved !== expected.resolved) {
      throw new Error(
        `Post-install validation failed: ${expected.name} resolved URL ${entry.resolved} does not match probed ${expected.resolved}.`,
      );
    }
    if (typeof entry.integrity !== "string" || entry.integrity !== expected.integrity) {
      throw new Error(
        `Post-install validation failed: ${expected.name} integrity ${JSON.stringify(entry.integrity)} does not match probed ${expected.integrity}.`,
      );
    }

    const installed = resolveAppLocalPackage(appDir, expected.name);
    if (!installed || !installed.appLocal || installed.version !== expected.version) {
      throw new Error(
        `Post-install validation failed: ${expected.name}@${expected.version} is not installed inside ${appDir}/node_modules.`,
      );
    }
  }

  // Ensure zero remaining vendor/atum or local file: references for any target package anywhere in package-lock.json.
  const rootEntry = packages[""];
  for (const depMap of [rootEntry?.dependencies, rootEntry?.devDependencies]) {
    if (!depMap || typeof depMap !== "object") continue;
    for (const pkgName of TARGET_PACKAGE_NAMES) {
      const spec = depMap[pkgName];
      if (typeof spec === "string" && (spec.startsWith("file:") || VENDOR_ATUM_RE.test(spec))) {
        throw new Error(
          `Post-install validation failed: root package-lock.json still references ${spec} for ${pkgName}.`,
        );
      }
    }
  }

  for (const [key, entry] of Object.entries(packages)) {
    if (key === "") continue;
    if (VENDOR_ATUM_RE.test(key)) {
      throw new Error(`Post-install validation failed: package-lock.json still contains vendor/atum key ${key}.`);
    }
    if (typeof entry?.resolved === "string" && VENDOR_ATUM_RE.test(entry.resolved)) {
      throw new Error(
        `Post-install validation failed: package-lock.json entry ${key} still references ${entry.resolved}.`,
      );
    }
    if (
      TARGET_PACKAGE_NAMES.some((pkgName) => isTargetLockKey(key, pkgName)) &&
      typeof entry?.resolved === "string" &&
      entry.resolved.startsWith("file:")
    ) {
      throw new Error(
        `Post-install validation failed: package-lock.json entry ${key} still resolves via file: (${entry.resolved}).`,
      );
    }
  }

  if (lock.dependencies && typeof lock.dependencies === "object") {
    for (const [key, entry] of Object.entries(lock.dependencies)) {
      if (
        (typeof entry?.version === "string" && VENDOR_ATUM_RE.test(entry.version)) ||
        (typeof entry?.resolved === "string" && VENDOR_ATUM_RE.test(entry.resolved))
      ) {
        throw new Error(
          `Post-install validation failed: legacy lockfile dependency ${key} still references vendor/atum.`,
        );
      }
      if (
        (TARGET_PACKAGE_NAMES as readonly string[]).includes(key) &&
        ((typeof entry?.version === "string" && entry.version.startsWith("file:")) ||
          (typeof entry?.resolved === "string" && entry.resolved.startsWith("file:")))
      ) {
        throw new Error(
          `Post-install validation failed: legacy lockfile dependency ${key} still resolves via file:.`,
        );
      }
    }
  }
}

interface CleanupCandidate {
  readonly filename: string;
  readonly expectedSha256: string;
}

function inspectOwnedCleanupPlan(
  vendorAtumDir: string,
  owned: ReturnType<typeof readOwnedVendorManifest>,
): {
  readonly vendorAtumIsRegularDir: boolean;
  readonly eligibleForDeletion: readonly CleanupCandidate[];
  readonly preservedFiles: readonly string[];
} {
  if (!owned) {
    return { vendorAtumIsRegularDir: false, eligibleForDeletion: [], preservedFiles: [] };
  }

  const dirStat = lstatOrNull(vendorAtumDir);
  if (!dirStat || !dirStat.isDirectory()) {
    // Missing or replaced by a symlink/non-directory: never mutate vendor/atum.
    return {
      vendorAtumIsRegularDir: false,
      eligibleForDeletion: [],
      preservedFiles: dirStat ? Object.keys(owned.files) : [],
    };
  }

  const eligibleForDeletion: CleanupCandidate[] = [];
  const preservedFiles: string[] = [];

  for (const [filename, entry] of Object.entries(owned.files)) {
    if (basename(filename) !== filename || filename.includes("..")) {
      continue;
    }
    const filePath = join(vendorAtumDir, filename);
    const stat = lstatOrNull(filePath);
    if (!stat) {
      continue;
    }
    if (!stat.isFile()) {
      // Directory, symlink, FIFO, socket, etc.: preserve untouched!
      preservedFiles.push(filename);
      continue;
    }
    const currentSha = sha256Hex(readFileSync(filePath));
    if (currentSha === entry.sha256) {
      eligibleForDeletion.push({ filename, expectedSha256: entry.sha256 });
    } else {
      preservedFiles.push(filename);
    }
  }

  return {
    vendorAtumIsRegularDir: true,
    eligibleForDeletion,
    preservedFiles,
  };
}

function makeStageDirsWritable(dirPath: string): void {
  let stat: ReturnType<typeof lstatOrNull>;
  try {
    stat = lstatOrNull(dirPath);
  } catch {
    return;
  }
  if (!stat || !stat.isDirectory()) return;
  try {
    chmodSync(dirPath, stat.mode | 0o700);
  } catch {
    // Best-effort permission relaxation for stage disposal only.
  }
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of entries) {
    const child = join(dirPath, name);
    let childStat: ReturnType<typeof lstatOrNull>;
    try {
      childStat = lstatOrNull(child);
    } catch {
      continue;
    }
    if (childStat && childStat.isDirectory()) {
      makeStageDirsWritable(child);
    }
  }
}

function disposeStageDirBestEffort(stageDir: string): string | null {
  try {
    rmSync(stageDir, { recursive: true, force: true });
    return null;
  } catch {
    try {
      makeStageDirsWritable(stageDir);
      rmSync(stageDir, { recursive: true, force: true });
      return null;
    } catch (error) {
      return `Could not remove staging backup directory ${stageDir}: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }
}

function probeInstalledS2Capabilities(targetDir: string): S2CapabilityProbe {
  const probeScript = `
    import { existsSync } from "node:fs";
    import { createRequire } from "node:module";
    import { join } from "node:path";
    const requiredL2 = ${JSON.stringify(REQUIRED_L2_EXPORTS)};
    const out = { protocolL2: false, adapterV2Launch: false, devkitL2: false };
    try {
      const req = createRequire(join(process.cwd(), "package.json"));
      const protoPkg = req("@atum-platform/app-protocol/package.json");
      const proto = await import("@atum-platform/app-protocol");
      const hasManifest = existsSync(req.resolve("@atum-platform/app-protocol/vectors/manifest.json"));
      const [maj = 0, min = 0] = String(protoPkg.version || "0.0.0").split(".").map((n) => Number.parseInt(n, 10) || 0);
      out.protocolL2 = (maj > 0 || min >= 2) && hasManifest && requiredL2.every((k) => proto[k] !== undefined);
    } catch {}
    try {
      const botApi = await import("@anka-ventures/expert-atum/bot-api");
      const client = botApi.createAtumBotClient({ token: "probe_s2_token_0001" });
      out.adapterV2Launch = typeof client.redeemLaunch === "function" && typeof client.authorizeLaunch === "function";
    } catch {}
    try {
      const devkit = await import("@anka-ventures/expert-atum-devkit");
      out.devkitL2 = typeof devkit.runVerify === "function"
        && typeof devkit.runHandoff === "function"
        && typeof devkit.buildConformanceEvidence === "function";
    } catch {}
    process.stdout.write(JSON.stringify(out));
  `;
  try {
    const raw = execFileSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const parsed = JSON.parse(raw) as {
      protocolL2?: boolean;
      adapterV2Launch?: boolean;
      devkitL2?: boolean;
    };
    const protocolL2 = parsed.protocolL2 === true;
    const adapterV2Launch = parsed.adapterV2Launch === true;
    const devkitL2 = parsed.devkitL2 === true;
    return {
      protocolL2,
      adapterV2Launch,
      devkitL2,
      l2Ready: protocolL2 && adapterV2Launch && devkitL2,
    };
  } catch {
    return { protocolL2: false, adapterV2Launch: false, devkitL2: false, l2Ready: false };
  }
}

function runDoctorUseRegistry(options: DoctorOptions): DoctorRegistryResult {
  const appDir = resolve(options.appDir);
  const pkgJsonPath = join(appDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`No package.json found at ${appDir}`);
  }
  const lockPath = join(appDir, "package-lock.json");
  const nodeModulesPath = join(appDir, "node_modules");
  const vendorAtumDir = join(appDir, "vendor", "atum");
  const ownedPath = join(vendorAtumDir, "OWNED.json");

  const originalPkgRaw = readFileSync(pkgJsonPath, "utf8");
  const originalLockRaw = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
  const pkg = JSON.parse(originalPkgRaw) as PackageJsonShape;

  // Step 0: Inspect OWNED.json and EVERY cleanup candidate via lstatSync BEFORE mutating anything.
  const owned = readOwnedVendorManifest(appDir);
  const cleanupPlan = inspectOwnedCleanupPlan(vendorAtumDir, owned);

  const ownedByName = new Map<string, string>();
  if (owned) {
    for (const entry of Object.values(owned.files)) {
      ownedByName.set(entry.name, entry.version);
    }
  }

  const targetProtocolSpec =
    options.protocolVersion ?? ownedByName.get(PROTOCOL_PACKAGE_NAME) ?? "0.2.0";
  const targetAdapterSpec =
    options.adapterVersion ?? ownedByName.get(ADAPTER_PACKAGE_NAME) ?? "0.2.0";
  const targetDevkitSpec =
    options.devkitVersion ?? ownedByName.get(DEVKIT_PACKAGE_NAME) ?? "0.2.0";
  const expectsL2 =
    !options.protocolVersion || compareSemver(options.protocolVersion, "0.2.0") >= 0;
  const effectiveMinAdapterVersion =
    options.minAdapterVersion ?? (expectsL2 ? "0.2.0" : undefined);
  const effectiveMinDevkitVersion = expectsL2 ? "0.2.0" : undefined;

  // Step 1: Install into a clean temporary directory FIRST with a fresh cache and verify
  // name, version, resolved URL, integrity, AND actual S2 runtime exports!
  const tempDir = mkdtempSync(join(tmpdir(), "atum-doctor-registry-"));
  const tempCacheDir = join(tempDir, ".npm-cache");
  let verified: {
    protocol: VerifiedRegistryPackage;
    adapter: VerifiedRegistryPackage;
    devkit: VerifiedRegistryPackage;
  };
  let capabilities: S2CapabilityProbe;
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
    runNpm(["install", "--ignore-scripts", "--package-lock"], tempDir, {
      registry: options.registry,
      cacheDir: tempCacheDir,
    });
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
        effectiveMinAdapterVersion,
      ),
      devkit: verifyTempInstalledPackage(
        tempDir,
        lockPackages,
        DEVKIT_PACKAGE_NAME,
        effectiveMinDevkitVersion,
      ),
    };
    capabilities = probeInstalledS2Capabilities(tempDir);
    if (expectsL2) {
      if (!capabilities.protocolL2) {
        throw new Error(
          `Registry verification failed: ${PROTOCOL_PACKAGE_NAME}@${verified.protocol.version} does not export required L2 protocol APIs and vector manifest.`,
        );
      }
      if (!capabilities.adapterV2Launch) {
        throw new Error(
          `Registry verification failed: ${ADAPTER_PACKAGE_NAME}@${verified.adapter.version} does not export required S2 launch methods (redeemLaunch, authorizeLaunch).`,
        );
      }
      if (!capabilities.devkitL2) {
        throw new Error(
          `Registry verification failed: ${DEVKIT_PACKAGE_NAME}@${verified.devkit.version} does not export required S2 L2 conformance APIs (runVerify, runHandoff, buildConformanceEvidence).`,
        );
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // Step 2: Stage conversion + strict post-install validation + vendor cleanup atomically.
  // Any failure after this point restores package.json, package-lock.json, node_modules, OWNED.json, and vendor files.
  const stageDir = mkdtempSync(join(appDir, ".atum-doctor-stage-"));
  const stageNodeModulesPath = join(stageDir, "node_modules.bak");
  const stageVendorBackupDir = join(stageDir, "vendor-backup");
  const stageNpmCacheDir = join(stageDir, "npm-cache");

  let stagedNodeModules = false;
  let mutatedPackageJson = false;
  let mutatedLockfile = false;
  const movedVendorFiles: { originalPath: string; backupPath: string }[] = [];
  let removedVendorAtumDir = false;
  const removedOwnedFiles: string[] = [];
  const preservedModifiedFiles: string[] = [...cleanupPlan.preservedFiles];

  try {
    const nodeModulesStat = lstatOrNull(nodeModulesPath);
    if (nodeModulesStat) {
      renameSync(nodeModulesPath, stageNodeModulesPath);
      stagedNodeModules = true;
    }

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
    mutatedPackageJson = true;

    if (originalLockRaw !== null) {
      const strippedLock = stripStaleLockEntries(originalLockRaw, nextPkg, options.registry);
      if (strippedLock !== null) {
        writeFileSync(lockPath, strippedLock, "utf8");
      } else {
        unlinkSync(lockPath);
      }
      mutatedLockfile = true;
    }

    runNpm(["install", "--ignore-scripts", "--package-lock"], appDir, {
      registry: options.registry,
      cacheDir: stageNpmCacheDir,
    });
    mutatedLockfile = true;

    // Strictly validate that all three packages resolved from the registry with matching resolved URL + integrity
    // and zero remaining vendor/atum references in package-lock.json BEFORE touching any vendor file.
    validateConvertedLockAndInstall(appDir, verified);

    // Step 3: Clean up ONLY regular files listed in OWNED.json whose current SHA-256 still matches.
    // Stage moves into stageVendorBackupDir first so every backup stays intact through the last fallible step.
    if (owned && cleanupPlan.vendorAtumIsRegularDir) {
      mkdirSync(stageVendorBackupDir, { recursive: true });

      for (const candidate of cleanupPlan.eligibleForDeletion) {
        const filePath = join(vendorAtumDir, candidate.filename);
        const stat = lstatOrNull(filePath);
        if (!stat) continue;
        if (!stat.isFile()) {
          preservedModifiedFiles.push(candidate.filename);
          continue;
        }
        const currentSha = sha256Hex(readFileSync(filePath));
        if (currentSha !== candidate.expectedSha256) {
          preservedModifiedFiles.push(candidate.filename);
          continue;
        }
        const backupPath = join(stageVendorBackupDir, candidate.filename);
        renameSync(filePath, backupPath);
        movedVendorFiles.push({ originalPath: filePath, backupPath });
        removedOwnedFiles.push(candidate.filename);
      }

      if (preservedModifiedFiles.length === 0) {
        const ownedStat = lstatOrNull(ownedPath);
        if (ownedStat && ownedStat.isFile()) {
          const ownedBackupPath = join(stageVendorBackupDir, "OWNED.json");
          renameSync(ownedPath, ownedBackupPath);
          movedVendorFiles.push({ originalPath: ownedPath, backupPath: ownedBackupPath });
        }
      }

      // Step 4: Remove vendor/atum/ ONLY when it is now empty and still a regular directory. NEVER remove vendor/.
      const currentVendorStat = lstatOrNull(vendorAtumDir);
      if (currentVendorStat && currentVendorStat.isDirectory() && readdirSync(vendorAtumDir).length === 0) {
        rmdirSync(vendorAtumDir);
        removedVendorAtumDir = true;
      }
    }
  } catch (error) {
    const rollbackErrors: string[] = [];

    try {
      if (removedVendorAtumDir) {
        mkdirSync(vendorAtumDir, { recursive: true });
      }
    } catch (e) {
      rollbackErrors.push(`restore vendor/atum dir: ${e instanceof Error ? e.message : String(e)}`);
    }

    for (let i = movedVendorFiles.length - 1; i >= 0; i -= 1) {
      const moved = movedVendorFiles[i]!;
      try {
        renameSync(moved.backupPath, moved.originalPath);
      } catch (e) {
        rollbackErrors.push(`restore ${moved.originalPath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (mutatedPackageJson) {
      try {
        writeFileSync(pkgJsonPath, originalPkgRaw, "utf8");
      } catch (e) {
        rollbackErrors.push(`restore package.json: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (mutatedLockfile) {
      try {
        if (originalLockRaw !== null) {
          writeFileSync(lockPath, originalLockRaw, "utf8");
        } else if (existsSync(lockPath)) {
          unlinkSync(lockPath);
        }
      } catch (e) {
        rollbackErrors.push(`restore package-lock.json: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (stagedNodeModules) {
      try {
        rmSync(nodeModulesPath, { recursive: true, force: true });
        renameSync(stageNodeModulesPath, nodeModulesPath);
      } catch (e) {
        rollbackErrors.push(`restore node_modules: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // Only dispose of stageDir when every backup was restored cleanly; otherwise retain backups intact.
    if (rollbackErrors.length === 0) {
      const disposalWarning = disposeStageDirBestEffort(stageDir);
      if (disposalWarning) {
        rollbackErrors.push(disposalWarning);
      }
    } else {
      rollbackErrors.push(`backups retained in ${stageDir}`);
    }

    const rollbackSuffix =
      rollbackErrors.length > 0 ? ` (rollback warnings: ${rollbackErrors.join("; ")})` : "";
    throw new Error(
      `Registry conversion inside ${appDir} failed; restored package.json, package-lock.json, node_modules, and vendor/atum/${rollbackSuffix}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // Conversion has committed: dispose of staging backups AFTER the rollback boundary.
  // A backup-disposal issue must never roll back a committed conversion.
  const warnings: string[] = [];
  const disposalWarning = disposeStageDirBestEffort(stageDir);
  if (disposalWarning) {
    warnings.push(disposalWarning);
  }

  return {
    ok: true,
    mode: "use-registry",
    notice: capabilities.l2Ready ? "full L2 conformance ready" : S1_PARTIAL_NOTICE,
    capabilities,
    installed: verified,
    removedOwnedFiles,
    preservedModifiedFiles,
    removedVendorAtumDir,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function getActiveVendorFilenamesFromLock(appDir: string): Set<string> {
  const active = new Set<string>();
  const lockPath = join(appDir, "package-lock.json");
  const lockStat = lstatOrNull(lockPath);
  if (lockStat && lockStat.isFile()) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as PackageLockShape;
      if (lock.packages && typeof lock.packages === "object") {
        for (const entry of Object.values(lock.packages)) {
          if (typeof entry?.resolved === "string" && entry.resolved.startsWith("file:")) {
            const rel = entry.resolved
              .slice("file:".length)
              .replace(/\\/gu, "/")
              .replace(/^\.\//u, "");
            if (rel.startsWith("vendor/atum/")) {
              active.add(rel.slice("vendor/atum/".length));
            }
          }
        }
      }
      return active;
    } catch {
      // Fall through to package.json inspection.
    }
  }

  const pkgPath = join(appDir, "package.json");
  const pkgStat = lstatOrNull(pkgPath);
  if (pkgStat && pkgStat.isFile()) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJsonShape;
      for (const deps of [pkg.dependencies, pkg.devDependencies]) {
        if (!deps || typeof deps !== "object") continue;
        for (const spec of Object.values(deps)) {
          if (typeof spec === "string" && spec.startsWith("file:")) {
            const rel = spec
              .slice("file:".length)
              .replace(/\\/gu, "/")
              .replace(/^\.\//u, "");
            if (rel.startsWith("vendor/atum/")) {
              active.add(rel.slice("vendor/atum/".length));
            }
          }
        }
      }
    } catch {
      // Ignore parse error here.
    }
  }
  return active;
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
    const provenance = resolveProtocolProvenance(appDir);
    protocolInfo = {
      version: resolved.version,
      appLocal: resolved.appLocal,
      sourceMode: provenance.mode,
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
    const activeVendorFiles = getActiveVendorFilenamesFromLock(appDir);
    for (const [filename, entry] of Object.entries(owned.files)) {
      const filePath = join(vendorAtumDir, filename);
      const stat = lstatOrNull(filePath);
      const isReferenced = activeVendorFiles.has(filename);
      if (!stat) {
        ownedFiles.push({ filename, status: "missing" });
        if (isReferenced) {
          issues.push(`Owned vendor file missing: vendor/atum/${filename}`);
        }
      } else if (!stat.isFile()) {
        ownedFiles.push({ filename, status: "modified" });
        if (isReferenced) {
          issues.push(`Owned vendor file replaced by non-regular entry: vendor/atum/${filename}`);
        }
      } else {
        const currentSha = sha256Hex(readFileSync(filePath));
        if (currentSha === entry.sha256) {
          ownedFiles.push({ filename, status: "intact" });
        } else {
          ownedFiles.push({ filename, status: "modified" });
          if (isReferenced) {
            issues.push(`Owned vendor file modified locally: vendor/atum/${filename}`);
          }
        }
      }
    }
  }

  const capabilities = probeInstalledS2Capabilities(appDir);
  return {
    ok: issues.length === 0,
    mode: "check",
    notice: capabilities.l2Ready ? "full L2 conformance ready" : S1_PARTIAL_NOTICE,
    capabilities,
    protocol: protocolInfo,
    adapter: adapter ? { version: adapter.version, appLocal: adapter.appLocal } : null,
    devkit: devkit ? { version: devkit.version, appLocal: devkit.appLocal } : null,
    ownedFiles,
    issues,
  };
}
