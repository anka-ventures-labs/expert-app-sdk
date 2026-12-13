import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

function annotateLocalFileProtocol(
  resolvedAppDir: string,
  resolvedFileSpec: string,
  lockIntegrity: string | null,
): ProtocolProvenance {
  const relPath = resolvedFileSpec
    .slice("file:".length)
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "");

  let owned: OwnedVendorManifest | null = null;
  try {
    owned = readOwnedVendorManifest(resolvedAppDir);
  } catch {
    owned = null;
  }

  if (owned && relPath.startsWith("vendor/atum/")) {
    const filename = relPath.slice("vendor/atum/".length);
    const ownedEntry = owned.files[filename];
    if (
      ownedEntry &&
      ownedEntry.name === PROTOCOL_PACKAGE_NAME &&
      (lockIntegrity === null || lockIntegrity === ownedEntry.integrity)
    ) {
      return {
        integrity: lockIntegrity ?? ownedEntry.integrity,
        archiveSha256: ownedEntry.sha256,
        tarSha256: ownedEntry.tarSha256 ?? null,
        mode: ownedEntry.mode ?? owned.protocol_mode,
        resolved: resolvedFileSpec,
      };
    }
  }

  let archiveSha256: string | null = null;
  let tarSha256: string | null = null;
  let computedIntegrity: string | null = lockIntegrity;
  try {
    const candidatePath = resolve(resolvedAppDir, relPath);
    const stat = lstatSync(candidatePath);
    if (stat.isFile()) {
      const bytes = readFileSync(candidatePath);
      archiveSha256 = sha256Hex(bytes);
      tarSha256 = sha256Hex(gunzipSync(bytes));
      if (!computedIntegrity) computedIntegrity = sha512Integrity(bytes);
    }
  } catch {
    archiveSha256 = null;
    tarSha256 = null;
  }

  return {
    integrity: computedIntegrity,
    archiveSha256,
    tarSha256,
    mode: "local-pack",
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
    mode: "unknown",
    resolved: null,
  };
}
