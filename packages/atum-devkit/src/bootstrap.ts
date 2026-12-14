import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { ADAPTER_PACKAGE_NAME, DEVKIT_PACKAGE_NAME, PROTOCOL_PACKAGE_NAME } from "./protocol.js";

export type ProtocolArchiveMode = "release" | "local-pack";

export interface BootstrapArchiveEntry {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly sha256: string;
  readonly integrity: string;
}

export interface BootstrapProtocolEntry extends BootstrapArchiveEntry {
  readonly tarSha256: string;
  readonly mode: ProtocolArchiveMode;
}

export interface BootstrapManifest {
  readonly profile: "atum.devkit-bootstrap-manifest/1";
  readonly protocol_mode: ProtocolArchiveMode;
  readonly generated_at: string;
  readonly packages: {
    readonly protocol: BootstrapProtocolEntry;
    readonly adapter: BootstrapArchiveEntry;
    readonly devkit: BootstrapArchiveEntry;
  };
}

export interface OwnedVendorFileEntry {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly integrity: string;
  readonly tarSha256?: string;
  readonly mode?: ProtocolArchiveMode;
}

export interface OwnedVendorManifest {
  readonly profile: "atum.devkit-owned-vendor/1";
  readonly protocol_mode: ProtocolArchiveMode;
  readonly managed_by: string;
  readonly files: Readonly<Record<string, OwnedVendorFileEntry>>;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha512Integrity(bytes: Buffer): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function assertSafeArchiveFilename(filename: unknown, label: string): string {
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    basename(filename) !== filename ||
    filename.includes("..") ||
    !filename.endsWith(".tgz")
  ) {
    throw new Error(`Invalid archive filename for ${label}: ${JSON.stringify(filename)}`);
  }
  return filename;
}

function assertHex64(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`Invalid SHA-256 hex digest for ${label}`);
  }
  return value;
}

function assertIntegrity(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^sha512-[A-Za-z0-9+/]+=*$/u.test(value)) {
    throw new Error(`Invalid SRI integrity string for ${label}`);
  }
  return value;
}

function validateEntry(
  raw: unknown,
  expectedName: string,
  label: string,
): BootstrapArchiveEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Missing bootstrap package entry for ${label}`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.name !== expectedName) {
    throw new Error(`Expected ${label} name ${expectedName}, got ${JSON.stringify(obj.name)}`);
  }
  if (typeof obj.version !== "string" || obj.version.length === 0) {
    throw new Error(`Missing version for ${label}`);
  }
  return {
    name: obj.name,
    version: obj.version,
    filename: assertSafeArchiveFilename(obj.filename, label),
    sha256: assertHex64(obj.sha256, `${label}.sha256`),
    integrity: assertIntegrity(obj.integrity, `${label}.integrity`),
  };
}

export function loadAndVerifyBootstrapManifest(options: {
  bootstrapDir?: string | undefined;
  bootstrapManifest?: string | undefined;
}): { readonly manifestDir: string; readonly manifestPath: string; readonly manifest: BootstrapManifest } {
  let manifestPath: string;
  if (options.bootstrapManifest) {
    manifestPath = resolve(options.bootstrapManifest);
  } else if (options.bootstrapDir) {
    manifestPath = join(resolve(options.bootstrapDir), "BOOTSTRAP-MANIFEST.json");
  } else {
    throw new Error("Missing --bootstrap-dir or --bootstrap-manifest");
  }

  if (!existsSync(manifestPath)) {
    throw new Error(`Bootstrap manifest not found at ${manifestPath}`);
  }

  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  if (raw.profile !== "atum.devkit-bootstrap-manifest/1") {
    throw new Error(`Unsupported bootstrap manifest profile: ${JSON.stringify(raw.profile)}`);
  }
  if (raw.protocol_mode !== "release" && raw.protocol_mode !== "local-pack") {
    throw new Error(`Invalid bootstrap protocol_mode: ${JSON.stringify(raw.protocol_mode)}`);
  }
  if (!raw.packages || typeof raw.packages !== "object" || Array.isArray(raw.packages)) {
    throw new Error("Bootstrap manifest is missing packages");
  }
  const pkgs = raw.packages as Record<string, unknown>;

  const protocolBase = validateEntry(pkgs.protocol, PROTOCOL_PACKAGE_NAME, "protocol");
  const protocolRaw = pkgs.protocol as Record<string, unknown>;
  if (protocolRaw.mode !== raw.protocol_mode) {
    throw new Error("Protocol entry mode does not match top-level protocol_mode");
  }
  const protocol: BootstrapProtocolEntry = {
    ...protocolBase,
    tarSha256: assertHex64(protocolRaw.tarSha256, "protocol.tarSha256"),
    mode: raw.protocol_mode,
  };
  const adapter = validateEntry(pkgs.adapter, ADAPTER_PACKAGE_NAME, "adapter");
  const devkit = validateEntry(pkgs.devkit, DEVKIT_PACKAGE_NAME, "devkit");

  const manifestDir = dirname(manifestPath);
  const toVerify: readonly { entry: BootstrapArchiveEntry; tarSha256?: string }[] = [
    { entry: protocol, tarSha256: protocol.tarSha256 },
    { entry: adapter },
    { entry: devkit },
  ];

  for (const { entry, tarSha256 } of toVerify) {
    const filePath = join(manifestDir, entry.filename);
    if (!existsSync(filePath)) {
      throw new Error(`Bootstrap archive missing: ${filePath}`);
    }
    const bytes = readFileSync(filePath);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `Bootstrap archive ${entry.filename} SHA-256 mismatch: expected ${entry.sha256}, got ${actualSha}`,
      );
    }
    const actualIntegrity = sha512Integrity(bytes);
    if (actualIntegrity !== entry.integrity) {
      throw new Error(
        `Bootstrap archive ${entry.filename} integrity mismatch: expected ${entry.integrity}, got ${actualIntegrity}`,
      );
    }
    if (tarSha256 !== undefined) {
      const actualTarSha = sha256Hex(gunzipSync(bytes));
      if (actualTarSha !== tarSha256) {
        throw new Error(
          `Bootstrap protocol archive ${entry.filename} tarSha256 mismatch: expected ${tarSha256}, got ${actualTarSha}`,
        );
      }
    }
  }

  return {
    manifestDir,
    manifestPath,
    manifest: {
      profile: "atum.devkit-bootstrap-manifest/1",
      protocol_mode: raw.protocol_mode,
      generated_at: typeof raw.generated_at === "string" ? raw.generated_at : "",
      packages: { protocol, adapter, devkit },
    },
  };
}

export function readOwnedVendorManifest(appDir: string): OwnedVendorManifest | null {
  const ownedPath = join(resolve(appDir), "vendor", "atum", "OWNED.json");
  let stat;
  try {
    stat = lstatSync(ownedPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const raw = JSON.parse(readFileSync(ownedPath, "utf8")) as Record<string, unknown>;
  if (raw.profile !== "atum.devkit-owned-vendor/1") {
    throw new Error(`Unsupported vendor/atum/OWNED.json profile: ${JSON.stringify(raw.profile)}`);
  }
  if (raw.protocol_mode !== "release" && raw.protocol_mode !== "local-pack") {
    throw new Error(`Invalid protocol_mode in OWNED.json: ${JSON.stringify(raw.protocol_mode)}`);
  }
  if (!raw.files || typeof raw.files !== "object" || Array.isArray(raw.files)) {
    throw new Error("Invalid files map in vendor/atum/OWNED.json");
  }
  return raw as unknown as OwnedVendorManifest;
}

export interface ProtocolProvenance {
  readonly integrity: string | null;
  readonly archiveSha256: string | null;
  readonly tarSha256: string | null;
  readonly archivePath: string | null;
  readonly lockIntegrityMismatch: boolean;
  readonly mode: "release" | "local-pack" | "registry" | "unknown";
  readonly resolved: string | null;
}

function readRegularJson(filePath: string): unknown {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Minimal ustar reader for verifying installed `node_modules/@atum-platform/app-protocol`
 * files byte-for-byte against a local `.tgz` archive.
 */
export function readTgzPackageEntries(tgzBytes: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(tgzBytes);
  const entries = new Map<string, Buffer>();
  const field = (header: Buffer, start: number, length: number) =>
    header.subarray(start, start + length).toString("utf8").replace(/\0.*$/su, "");
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = field(header, 345, 155);
    const rawPath = prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100);
    const type = field(header, 156, 1);
    const size = Number.parseInt(field(header, 124, 12).trim(), 8);
    if ((type !== "0" && type !== "") || !rawPath.startsWith("package/") || rawPath.includes("..")) {
      throw new Error(`Unexpected tarball entry ${JSON.stringify(rawPath)} (type ${JSON.stringify(type)})`);
    }
    const name = rawPath.slice("package/".length);
    if (entries.has(name)) {
      throw new Error(`Duplicate tarball entry ${name}`);
    }
    entries.set(name, Buffer.from(tar.subarray(offset + 512, offset + 512 + size)));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/**
 * Computes a deterministic SHA-512 SRI digest over all regular files inside a package
 * installation (`package.json`, `dist/**`, `vectors/**`), rejecting symlinks/non-regular files.
 */
export function hashInstalledPackageTree(packageRootDir: string): {
  readonly fileCount: number;
  readonly treeSha256: string;
  readonly treeIntegrity: string;
  readonly files: ReadonlyMap<string, { readonly sha256: string; readonly bytes: number }>;
} {
  const root = resolve(packageRootDir);
  const files = new Map<string, { readonly sha256: string; readonly bytes: number }>();

  function walkDir(dir: string): void {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const fullPath = join(dir, name);
      const rel = relative(root, fullPath).split("\\").join("/");
      if (rel === "node_modules" || rel.startsWith("node_modules/")) continue;
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside installed package tree: ${fullPath}`);
      }
      if (st.isDirectory()) {
        walkDir(fullPath);
      } else if (st.isFile()) {
        const bytes = readFileSync(fullPath);
        files.set(rel, { sha256: sha256Hex(bytes), bytes: bytes.byteLength });
      } else {
        throw new Error(`Refusing non-regular file inside installed package tree: ${fullPath}`);
      }
    }
  }

  walkDir(root);
  const canonicalLines = [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, info]) => `${rel}:${info.bytes}:${info.sha256}\n`)
    .join("");
  const manifestBuf = Buffer.from(canonicalLines, "utf8");
  return {
    fileCount: files.size,
    treeSha256: sha256Hex(manifestBuf),
    treeIntegrity: sha512Integrity(manifestBuf),
    files,
  };
}

export interface BundledProtocolContentReference {
  readonly name: string;
  readonly version: string;
  readonly files: Readonly<Record<string, { readonly size: number; readonly sha256: string }>>;
  readonly manifest?: Readonly<Record<string, unknown>> | undefined;
  readonly manifestChanges?: Readonly<Record<string, unknown>> | undefined;
}

function parseReferenceFile(filePath: string): BundledProtocolContentReference | null {
  const raw = readRegularJson(filePath) as {
    name?: unknown;
    version?: unknown;
    files?: Record<string, { size: number; sha256: string }>;
    manifest?: Record<string, unknown>;
    manifestChanges?: Record<string, unknown>;
    reviewedArchive?: {
      files?: Record<string, { size: number; sha256: string }>;
      manifest?: Record<string, unknown>;
    };
  } | null;
  if (!raw || typeof raw !== "object") return null;
  const files = raw.files ?? raw.reviewedArchive?.files;
  if (
    raw.name !== PROTOCOL_PACKAGE_NAME ||
    typeof raw.version !== "string" ||
    !files ||
    typeof files !== "object"
  ) {
    return null;
  }
  return {
    name: raw.name,
    version: raw.version,
    files,
    manifest: raw.manifest ?? raw.reviewedArchive?.manifest,
    manifestChanges: raw.manifestChanges,
  };
}

/**
 * Loads the trusted installed-content file-hash reference bundled with the executing devkit
 * (generated at build time from `release/app-protocol/reference.json`), matching the exact version.
 */
export function loadTrustedProtocolContentReference(
  version: string,
  explicitReferencePath?: string | null | undefined,
): BundledProtocolContentReference | null {
  const candidates = explicitReferencePath
    ? [resolve(explicitReferencePath)]
    : [
        resolve(import.meta.dirname, "protocol-reference.json"),
        resolve(import.meta.dirname, "..", "dist", "protocol-reference.json"),
        resolve(import.meta.dirname, "..", "..", "..", "release", "app-protocol", "reference.json"),
      ];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const parsed = parseReferenceFile(candidate);
    if (parsed && parsed.version === version) {
      return parsed;
    }
  }
  return null;
}

const NPM_INJECTED_MANIFEST_KEYS = new Set([
  "gitHead",
  "readme",
  "readmeFilename",
]);

function normalizePackageManifest(manifest: Record<string, unknown>): unknown {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(canonicalize);
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort()) {
        out[key] = canonicalize(obj[key]);
      }
      return out;
    }
    return value;
  };
  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(manifest).sort()) {
    if (key.startsWith("_") || NPM_INJECTED_MANIFEST_KEYS.has(key)) continue;
    filtered[key] = canonicalize(manifest[key]);
  }
  return filtered;
}

/**
 * Verifies installed `@atum-platform/app-protocol` files on disk against a local archive
 * (when present) and/or against a trusted installed-content reference (required in `registry`
 * mode when no `.tgz` archive exists on disk, or whenever `referencePath` is provided).
 */
export function verifyInstalledProtocolIntegrity(options: {
  readonly protocolPackageDir: string;
  readonly protocolVersion?: string | undefined;
  readonly mode?: "release" | "local-pack" | "registry" | "unknown" | undefined;
  readonly archivePath?: string | null | undefined;
  readonly referencePath?: string | null | undefined;
  readonly trustedExternal?: boolean | undefined;
}): {
  readonly treeSha256: string;
  readonly treeIntegrity: string;
  readonly fileCount: number;
  readonly verifiedAgainstReference: boolean;
} {
  const tree = hashInstalledPackageTree(options.protocolPackageDir);
  let verifiedAgainstReference = false;

  if (options.archivePath) {
    const archiveStat = lstatSync(options.archivePath);
    if (archiveStat.isSymbolicLink() || !archiveStat.isFile()) {
      throw new Error(`Protocol archive is not a regular file: ${options.archivePath}`);
    }
    const entries = readTgzPackageEntries(readFileSync(options.archivePath));
    for (const [name, expectedBytes] of entries.entries()) {
      const installed = tree.files.get(name);
      if (!installed) {
        throw new Error(`Installed @atum-platform/app-protocol is missing file from archive: ${name}`);
      }
      const expectedSha = sha256Hex(expectedBytes);
      if (installed.bytes !== expectedBytes.byteLength || installed.sha256 !== expectedSha) {
        throw new Error(
          `Installed @atum-platform/app-protocol file ${name} does not match archive bytes (tampered node_modules).`,
        );
      }
    }
    for (const installedRel of tree.files.keys()) {
      if (!entries.has(installedRel)) {
        throw new Error(
          `Installed @atum-platform/app-protocol contains unexpected extra file not in archive: ${installedRel}`,
        );
      }
    }
  }

  const requireTrustedReference = Boolean(
    options.referencePath || (!options.trustedExternal && options.mode === "registry" && !options.archivePath),
  );
  if (requireTrustedReference) {
    const installedManifestRaw = readRegularJson(join(resolve(options.protocolPackageDir), "package.json")) as
      | Record<string, unknown>
      | null;
    const targetVersion =
      options.protocolVersion ??
      (typeof installedManifestRaw?.version === "string" ? installedManifestRaw.version : "0.3.0");
    const ref = loadTrustedProtocolContentReference(targetVersion, options.referencePath);
    if (!ref) {
      throw new Error(
        `Refusing unverified ${PROTOCOL_PACKAGE_NAME}@${targetVersion} installation: no trusted content reference available for registry-mode verification.`,
      );
    }

    const expectedFiles = ref.files;
    for (const [name, pin] of Object.entries(expectedFiles)) {
      const installed = tree.files.get(name);
      if (!installed) {
        throw new Error(`Installed ${PROTOCOL_PACKAGE_NAME} is missing reviewed file: ${name}`);
      }
      if (installed.bytes !== pin.size || installed.sha256 !== pin.sha256) {
        throw new Error(
          `Installed ${PROTOCOL_PACKAGE_NAME} file ${name} does not match trusted content reference digest (tampered node_modules).`,
        );
      }
    }
    for (const installedRel of tree.files.keys()) {
      if (installedRel !== "package.json" && !(installedRel in expectedFiles)) {
        throw new Error(
          `Installed ${PROTOCOL_PACKAGE_NAME} contains unexpected extra file not in trusted content reference: ${installedRel}`,
        );
      }
    }
    if (!installedManifestRaw) {
      throw new Error(`Installed ${PROTOCOL_PACKAGE_NAME} is missing readable package.json.`);
    }
    if (ref.manifest) {
      const expectedManifest: Record<string, unknown> = {
        ...ref.manifest,
        ...(ref.manifestChanges ?? {}),
      };
      const normalizedInstalled = normalizePackageManifest(installedManifestRaw);
      const normalizedExpected = normalizePackageManifest(expectedManifest);
      const installedObj = normalizedInstalled as Record<string, unknown>;
      const expectedObj = normalizedExpected as Record<string, unknown>;
      const allKeys = new Set([...Object.keys(expectedObj), ...Object.keys(installedObj)]);
      for (const key of [...allKeys].sort()) {
        if (JSON.stringify(installedObj[key]) !== JSON.stringify(expectedObj[key])) {
          throw new Error(
            `Installed ${PROTOCOL_PACKAGE_NAME} package.json field "${key}" does not match trusted content reference.`,
          );
        }
      }
    }
    verifiedAgainstReference = true;
  }

  return {
    treeSha256: tree.treeSha256,
    treeIntegrity: tree.treeIntegrity,
    fileCount: tree.fileCount,
    verifiedAgainstReference,
  };
}

function annotateLocalFileProtocol(
  resolvedAppDir: string,
  resolvedFileSpec: string,
  lockIntegrity: string | null,
): ProtocolProvenance {
  const relPath = resolvedFileSpec
    .slice("file:".length)
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "");

  // ALWAYS read and SHA-256 / SHA-512 hash the actual archive bytes on disk.
  // Never trust OWNED.json or lockfile metadata without reading the real tarball bytes!
  let archiveSha256: string | null = null;
  let tarSha256: string | null = null;
  let actualIntegrity: string | null = null;
  let archivePath: string | null = null;
  try {
    const candidatePath = resolve(resolvedAppDir, relPath);
    const stat = lstatSync(candidatePath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      const bytes = readFileSync(candidatePath);
      archivePath = candidatePath;
      archiveSha256 = sha256Hex(bytes);
      tarSha256 = sha256Hex(gunzipSync(bytes));
      actualIntegrity = sha512Integrity(bytes);
    }
  } catch {
    archiveSha256 = null;
    tarSha256 = null;
    actualIntegrity = null;
    archivePath = null;
  }

  const lockIntegrityMismatch = Boolean(
    lockIntegrity !== null && actualIntegrity !== null && lockIntegrity !== actualIntegrity,
  );

  // Only consult OWNED.json to recognize verified "release" mode when ALL recomputed
  // archive digests (SHA-256, SHA-512 integrity, tar SHA-256) match OWNED.json verbatim.
  let mode: "release" | "local-pack" = "local-pack";
  if (archiveSha256 && actualIntegrity && !lockIntegrityMismatch && relPath.startsWith("vendor/atum/")) {
    let owned: OwnedVendorManifest | null = null;
    try {
      owned = readOwnedVendorManifest(resolvedAppDir);
    } catch {
      owned = null;
    }
    if (owned) {
      const filename = relPath.slice("vendor/atum/".length);
      const ownedEntry = owned.files[filename];
      if (
        ownedEntry &&
        ownedEntry.name === PROTOCOL_PACKAGE_NAME &&
        ownedEntry.sha256 === archiveSha256 &&
        ownedEntry.integrity === actualIntegrity &&
        (ownedEntry.tarSha256 === undefined || ownedEntry.tarSha256 === tarSha256)
      ) {
        mode = ownedEntry.mode ?? owned.protocol_mode;
      }
    }
  }

  return {
    integrity: actualIntegrity,
    archiveSha256,
    tarSha256,
    archivePath,
    lockIntegrityMismatch,
    mode,
    resolved: resolvedFileSpec,
  };
}

export function resolvePackageLockIntegrity(appDir: string, packageName: string): string | null {
  const lock = readRegularJson(join(resolve(appDir), "package-lock.json")) as {
    packages?: Record<string, { integrity?: unknown; resolved?: unknown }>;
  } | null;
  const entry = lock?.packages?.[`node_modules/${packageName}`];
  if (typeof entry?.integrity === "string" && entry.integrity.length > 0) {
    return entry.integrity;
  }
  if (typeof entry?.resolved === "string" && entry.resolved.startsWith("file:")) {
    const rel = entry.resolved.slice("file:".length);
    try {
      const target = resolve(appDir, rel);
      if (lstatSync(target).isFile()) {
        return sha512Integrity(readFileSync(target));
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Derive installed protocol provenance from `package-lock.json` first,
 * using `vendor/atum/OWNED.json` only to annotate matching `file:` entries.
 */
export function resolveProtocolProvenance(appDir: string): ProtocolProvenance {
  const resolvedAppDir = resolve(appDir);
  const lock = readRegularJson(join(resolvedAppDir, "package-lock.json")) as {
    packages?: Record<
      string,
      {
        resolved?: unknown;
        integrity?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      }
    >;
  } | null;

  const pkg = readRegularJson(join(resolvedAppDir, "package.json")) as {
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  } | null;

  const lockEntry = lock?.packages?.[`node_modules/${PROTOCOL_PACKAGE_NAME}`];
  if (lockEntry && typeof lockEntry === "object") {
    const resolved =
      typeof lockEntry.resolved === "string" && lockEntry.resolved.length > 0
        ? lockEntry.resolved
        : null;
    const integrity =
      typeof lockEntry.integrity === "string" && lockEntry.integrity.length > 0
        ? lockEntry.integrity
        : null;

    if (resolved) {
      if (resolved.startsWith("file:")) {
        return annotateLocalFileProtocol(resolvedAppDir, resolved, integrity);
      }
      return {
        integrity,
        archiveSha256: null,
        tarSha256: null,
        archivePath: null,
        lockIntegrityMismatch: false,
        mode: "registry",
        resolved,
      };
    }

    const rootDeps = lock?.packages?.[""]?.dependencies ?? pkg?.dependencies;
    const rootSpec = rootDeps?.[PROTOCOL_PACKAGE_NAME];
    if (typeof rootSpec === "string" && rootSpec.startsWith("file:")) {
      return annotateLocalFileProtocol(resolvedAppDir, rootSpec, integrity);
    }

    return {
      integrity,
      archiveSha256: null,
      tarSha256: null,
      archivePath: null,
      lockIntegrityMismatch: false,
      mode: "registry",
      resolved: null,
    };
  }

  const pkgSpec =
    pkg?.dependencies?.[PROTOCOL_PACKAGE_NAME] ?? pkg?.devDependencies?.[PROTOCOL_PACKAGE_NAME];
  if (typeof pkgSpec === "string" && pkgSpec.startsWith("file:")) {
    return annotateLocalFileProtocol(resolvedAppDir, pkgSpec, null);
  }

  return {
    integrity: null,
    archiveSha256: null,
    tarSha256: null,
    archivePath: null,
    lockIntegrityMismatch: false,
    mode: "unknown",
    resolved: null,
  };
}
