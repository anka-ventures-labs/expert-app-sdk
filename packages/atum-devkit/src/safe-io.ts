import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";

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

function isAllowedDarwinSystemSymlink(currentPath: string): boolean {
  if (process.platform !== "darwin") return false;
  if (currentPath !== "/var" && currentPath !== "/tmp" && currentPath !== "/etc") {
    return false;
  }
  try {
    const linkTarget = readlinkSync(currentPath);
    const expected = currentPath.slice(1); // "var", "tmp", "etc"
    return linkTarget === `private/${expected}` || linkTarget === `/private/${expected}`;
  } catch {
    return false;
  }
}

/**
 * Walks EVERY component of `targetPath` from filesystem root to leaf via `lstatSync`
 * and refuses any symbolic link (allowing only macOS's top-level `/var`, `/tmp`, `/etc`
 * OS symlinks to `/private/*`) as well as any non-directory ancestor.
 */
export function assertNoSymlinksInPathChain(targetPath: string): string {
  const resolved = resolve(targetPath);
  const parsed = parse(resolved);
  const remainder = resolved.slice(parsed.root.length);
  const segments = remainder.split(sep).filter(Boolean);

  let current = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const st = lstatOrNull(current);
    if (!st) {
      // Remaining segments do not exist yet; nothing below here can be a symlink.
      break;
    }
    if (st.isSymbolicLink()) {
      if (isAllowedDarwinSystemSymlink(current)) {
        continue;
      }
      throw new Error(`Refusing unsafe output path: ${current} is a symbolic link.`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new Error(`Refusing unsafe output path: ${current} is not a regular directory.`);
    }
  }
  return resolved;
}

/**
 * Safely creates `dirPath` and any missing parent directories one component at a time
 * without following any symbolic link in the chain.
 */
export function ensureSafeDir(dirPath: string): string {
  const resolved = assertNoSymlinksInPathChain(dirPath);
  const parsed = parse(resolved);
  const remainder = resolved.slice(parsed.root.length);
  const segments = remainder.split(sep).filter(Boolean);

  let current = parsed.root;
  for (const segment of segments) {
    current = join(current, segment);
    const st = lstatOrNull(current);
    if (!st) {
      mkdirSync(current);
      continue;
    }
    if (st.isSymbolicLink()) {
      if (isAllowedDarwinSystemSymlink(current)) {
        continue;
      }
      throw new Error(`Refusing unsafe output path: ${current} is a symbolic link.`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing unsafe output path: ${current} is not a regular directory.`);
    }
  }
  return resolved;
}

/**
 * Atomically writes a regular file using parent-chain no-symlink validation,
 * exclusive (`wx`) sibling temp-file creation, and atomic rename.
 */
export function writeFileAtomicSafe(
  outPath: string,
  content: Buffer | string,
  options: { readonly mode?: number | undefined } = {},
): string {
  const resolved = assertNoSymlinksInPathChain(outPath);
  const existing = lstatOrNull(resolved);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing unsafe output path: ${resolved} is not a regular file.`);
    }
  }

  const parentDir = ensureSafeDir(dirname(resolved));
  const tmpPath = join(
    parentDir,
    `.atum-tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  try {
    if (typeof content === "string") {
      writeFileSync(tmpPath, content, {
        encoding: "utf8",
        flag: "wx",
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
      });
    } else {
      writeFileSync(tmpPath, content, {
        flag: "wx",
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
      });
    }
    // Re-validate chain immediately before swapping into place.
    assertNoSymlinksInPathChain(resolved);
    renameSync(tmpPath, resolved);
    return resolved;
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

/**
 * Atomically publishes a replacement directory via sibling staging + backup + rename + rollback.
 * Never deletes an existing destination before the complete replacement is staged.
 */
export function replaceDirectoryAtomicSafe(options: {
  readonly destDir: string;
  readonly validateExisting: (existingDir: string) => void;
  readonly populateStage: (stageDir: string) => void;
  readonly beforeSwap?: ((stageDir: string) => void) | undefined;
  readonly afterBackupBeforeSwap?: ((info: { readonly stageDir: string; readonly backupDir: string | null }) => void) | undefined;
}): string {
  const resolvedDest = assertNoSymlinksInPathChain(options.destDir);
  const existingStat = lstatOrNull(resolvedDest);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new Error(`Refusing unsafe output directory: ${resolvedDest} is not a regular directory.`);
    }
    options.validateExisting(resolvedDest);
  }

  const parentDir = ensureSafeDir(dirname(resolvedDest));
  const stageDir = mkdtempSync(join(parentDir, ".atum-handoff-stage-"));
  let backupDir: string | null = null;
  let movedExistingToBackup = false;

  try {
    options.populateStage(stageDir);
    options.beforeSwap?.(stageDir);

    assertNoSymlinksInPathChain(resolvedDest);
    const currentStat = lstatOrNull(resolvedDest);
    if (currentStat) {
      if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
        throw new Error(`Refusing unsafe output directory: ${resolvedDest} changed to non-directory.`);
      }
      // Re-validate ownership IMMEDIATELY before moving destDir -> backupDir so an unowned directory
      // created or modified during staging is refused completely untouched.
      options.validateExisting(resolvedDest);
      backupDir = join(
        parentDir,
        `.atum-handoff-backup-${process.pid}-${randomBytes(8).toString("hex")}`,
      );
      renameSync(resolvedDest, backupDir);
      movedExistingToBackup = true;
    }

    options.afterBackupBeforeSwap?.({ stageDir, backupDir });
    renameSync(stageDir, resolvedDest);
  } catch (error) {
    if (movedExistingToBackup && backupDir) {
      try {
        if (!lstatOrNull(resolvedDest)) {
          renameSync(backupDir, resolvedDest);
          movedExistingToBackup = false;
        }
      } catch {
        // Backup stays in backupDir if restore fails.
      }
    }
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of failed stage dir.
    }
    throw error;
  }

  // Commit succeeded: dispose backup directory best-effort after swap.
  if (backupDir) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort post-commit cleanup.
    }
  }
  return resolvedDest;
}
