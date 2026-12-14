import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { sha256Hex } from "./bootstrap.js";
import { isPathInside } from "./protocol.js";

export interface AtumInputViolation {
  readonly path: string;
  readonly reason: "symlink" | "non_regular_file" | "outside_atum_root";
  readonly detail: string;
}

export interface AtumInputFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface AtumInputInspection {
  readonly files: readonly AtumInputFileEntry[];
  readonly hashes: Readonly<Record<string, string>>;
  readonly violations: readonly AtumInputViolation[];
}

export type SafeAtumFileResult =
  | { readonly ok: true; readonly bytes: Buffer; readonly content: string; readonly sha256: string }
  | { readonly ok: false; readonly error: string; readonly violation?: AtumInputViolation };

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

function isIgnoredOutputRelPath(rel: string): boolean {
  return (
    rel === "atum/conformance-report.json" ||
    rel === "atum/submission" ||
    rel.startsWith("atum/submission/")
  );
}

/**
 * Inspects `<appDir>/atum/` under a strict regular-file-only policy.
 * Rejects any symbolic link, non-regular file (FIFO/socket/device), or path resolving outside `atum/`.
 */
export function inspectAtumInputs(appDir: string): AtumInputInspection {
  const resolvedAppDir = resolve(appDir);
  const atumDir = join(resolvedAppDir, "atum");
  const atumStat = lstatOrNull(atumDir);

  if (!atumStat) {
    return { files: [], hashes: {}, violations: [] };
  }
  if (atumStat.isSymbolicLink()) {
    return {
      files: [],
      hashes: {},
      violations: [
        {
          path: "atum",
          reason: "symlink",
          detail: "atum/ must be a regular directory, not a symbolic link.",
        },
      ],
    };
  }
  if (!atumStat.isDirectory()) {
    return {
      files: [],
      hashes: {},
      violations: [
        {
          path: "atum",
          reason: "non_regular_file",
          detail: "atum must be a regular directory.",
        },
      ],
    };
  }

  const atumRealDir = realpathSync(atumDir);
  const files: AtumInputFileEntry[] = [];
  const violations: AtumInputViolation[] = [];

  function walk(dir: string): void {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const fullPath = join(dir, name);
      const rel = relative(resolvedAppDir, fullPath).split("\\").join("/");
      if (isIgnoredOutputRelPath(rel)) {
        continue;
      }

      const st = lstatOrNull(fullPath);
      if (!st) continue;

      if (st.isSymbolicLink()) {
        violations.push({
          path: rel,
          reason: "symlink",
          detail: `${rel} is a symbolic link; only regular files inside atum/ are permitted.`,
        });
        continue;
      }

      if (st.isDirectory()) {
        const realDir = realpathSync(fullPath);
        if (!isPathInside(realDir, atumRealDir)) {
          violations.push({
            path: rel,
            reason: "outside_atum_root",
            detail: `${rel} resolves outside atum/.`,
          });
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (st.isFile()) {
        const realFile = realpathSync(fullPath);
        if (!isPathInside(realFile, atumRealDir)) {
          violations.push({
            path: rel,
            reason: "outside_atum_root",
            detail: `${rel} resolves outside atum/.`,
          });
          continue;
        }
        const rawBytes = readFileSync(fullPath);
        files.push({
          path: rel,
          sha256: sha256Hex(rawBytes),
          bytes: rawBytes.byteLength,
        });
        continue;
      }

      violations.push({
        path: rel,
        reason: "non_regular_file",
        detail: `${rel} is not a regular file; only regular files inside atum/ are permitted.`,
      });
    }
  }

  walk(atumDir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  violations.sort((a, b) => a.path.localeCompare(b.path));

  return {
    files,
    hashes: Object.fromEntries(files.map((f) => [f.path, f.sha256])),
    violations,
  };
}

/**
 * Reads a single input file under `<appDir>/atum/` using the same strict
 * regular-file-only + realpath-boundary policy as `inspectAtumInputs`.
 */
export function readSafeAtumFile(appDir: string, relInsideAtum: string): SafeAtumFileResult {
  const normalizedRel = relInsideAtum.replace(/\\/gu, "/");
  const segments = normalizedRel.split("/");
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    return { ok: false, error: `Invalid atum input path: ${relInsideAtum}` };
  }

  const displayPath = `atum/${normalizedRel}`;
  const resolvedAppDir = resolve(appDir);
  const atumDir = join(resolvedAppDir, "atum");
  const atumStat = lstatOrNull(atumDir);

  if (!atumStat) {
    return { ok: false, error: `Missing file: ${displayPath}` };
  }
  if (atumStat.isSymbolicLink()) {
    const violation: AtumInputViolation = {
      path: "atum",
      reason: "symlink",
      detail: "atum/ must be a regular directory, not a symbolic link.",
    };
    return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
  }
  if (!atumStat.isDirectory()) {
    const violation: AtumInputViolation = {
      path: "atum",
      reason: "non_regular_file",
      detail: "atum must be a regular directory.",
    };
    return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
  }

  const atumRealDir = realpathSync(atumDir);
  let currentPath = atumDir;

  for (let i = 0; i < segments.length - 1; i += 1) {
    currentPath = join(currentPath, segments[i]!);
    const segDisplay = `atum/${segments.slice(0, i + 1).join("/")}`;
    const segStat = lstatOrNull(currentPath);
    if (!segStat) {
      return { ok: false, error: `Missing file: ${displayPath}` };
    }
    if (segStat.isSymbolicLink()) {
      const violation: AtumInputViolation = {
        path: segDisplay,
        reason: "symlink",
        detail: `${segDisplay} is a symbolic link; only regular directories inside atum/ are permitted.`,
      };
      return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
    }
    if (!segStat.isDirectory()) {
      const violation: AtumInputViolation = {
        path: segDisplay,
        reason: "non_regular_file",
        detail: `${segDisplay} is not a regular directory.`,
      };
      return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
    }
  }

  const fullPath = join(currentPath, segments[segments.length - 1]!);
  const fileStat = lstatOrNull(fullPath);
  if (!fileStat) {
    return { ok: false, error: `Missing file: ${displayPath}` };
  }
  if (fileStat.isSymbolicLink()) {
    const violation: AtumInputViolation = {
      path: displayPath,
      reason: "symlink",
      detail: `${displayPath} is a symbolic link; only regular files inside atum/ are permitted.`,
    };
    return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
  }
  if (!fileStat.isFile()) {
    const violation: AtumInputViolation = {
      path: displayPath,
      reason: "non_regular_file",
      detail: `${displayPath} is not a regular file.`,
    };
    return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
  }

  const realFile = realpathSync(fullPath);
  if (!isPathInside(realFile, atumRealDir)) {
    const violation: AtumInputViolation = {
      path: displayPath,
      reason: "outside_atum_root",
      detail: `${displayPath} resolves outside atum/.`,
    };
    return { ok: false, error: `Rejected ${displayPath}: ${violation.detail}`, violation };
  }

  const bytes = readFileSync(fullPath);
  return {
    ok: true,
    bytes,
    content: bytes.toString("utf8"),
    sha256: sha256Hex(bytes),
  };
}

function canonicalSortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      out[key] = canonicalSortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Computes the canonical SHA-256 of the bundle's sorted input-file list (`files`),
 * matching the starter's `computeAppDeclarationsSha256` for §2.13 live-probe parity.
 */
export function computeDeclarationsSha256(
  files: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[],
  canonicalJson?: (value: unknown) => string,
): string {
  const normalized = [...files]
    .map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const serialized = canonicalJson ? canonicalJson(normalized) : JSON.stringify(canonicalSortKeys(normalized));
  return sha256Hex(Buffer.from(serialized, "utf8"));
}
