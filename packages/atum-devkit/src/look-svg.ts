import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { assertNoSymlinksInPathChain, writeFileAtomicSafe } from "./safe-io.js";
import {
  NEEDS_PROTOCOL_020_REASON,
  resolveAppProtocol,
  type ResolvedProtocolInfo,
} from "./protocol.js";

export type LookSvgSanitizeFileStatus =
  | "unchanged"
  | "sanitized"
  | "would_update"
  | "invalid";

export interface LookSvgSanitizeFileResult {
  readonly file: string;
  readonly absolutePath: string;
  readonly status: LookSvgSanitizeFileStatus;
  readonly rawBytes: number;
  readonly canonicalBytes?: number | undefined;
  readonly sha256?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly reason?: string | undefined;
}

export interface RunLookSanitizeOptions {
  readonly appDir?: string | undefined;
  /** Explicit SVG paths to sanitize. When omitted, scans `atum/look/` (and `atum/icon.svg` if present). */
  readonly files?: readonly string[] | undefined;
  /** Dry-run check mode: never writes files; returns `ok: false` if any file needs rewriting or is invalid. */
  readonly check?: boolean | undefined;
  /** Pre-resolved app protocol (optional; resolved from `appDir` when omitted). */
  readonly protocol?: ResolvedProtocolInfo | undefined;
}

export interface RunLookSanitizeResult {
  readonly ok: boolean;
  readonly appDir: string;
  readonly check: boolean;
  readonly files: readonly LookSvgSanitizeFileResult[];
  readonly summary: string;
}

/**
 * Produce a human-readable explanation of why an SVG file's raw bytes differ
 * from the canonical output of `@atum-platform/app-protocol`'s `sanitizeLookPackSvg`.
 */
export function diagnoseLookPackSvgDiff(
  rawBytes: Uint8Array,
  canonicalBytes: Uint8Array,
): string {
  const rawBuf = Buffer.from(rawBytes);
  const canBuf = Buffer.from(canonicalBytes);
  if (rawBuf.equals(canBuf)) return "already canonical";

  const rawText = rawBuf.toString("utf8");
  const canText = canBuf.toString("utf8");
  const reasons: string[] = [];

  if (rawText.startsWith("\uFEFF")) {
    reasons.push("UTF-8 BOM prefix");
  }
  if (rawText.includes("\r\n")) {
    reasons.push("CRLF line endings");
  }
  if (/[\r\n\t ]+$/u.test(rawText) && rawText.trimEnd() === canText) {
    const trailing = rawText.slice(canText.length);
    const label = trailing === "\n" ? "trailing newline (\\n)" : trailing === "\r\n" ? "trailing CRLF (\\r\\n)" : `${trailing.length} trailing whitespace byte(s)`;
    reasons.push(label);
  } else {
    if (/[\r\n\t ]+$/u.test(rawText)) {
      reasons.push("trailing whitespace/newline");
    }
    if (/^<\?xml\b/iu.test(rawText.trimStart())) {
      reasons.push("XML declaration stripped during canonicalization");
    }
    if (/<!--[\s\S]*?-->/u.test(rawText)) {
      reasons.push("XML comments stripped");
    }
    if (/[\r\n]/u.test(rawText) && !/[\r\n]/u.test(canText)) {
      reasons.push("multi-line indentation/newlines collapsed");
    }
  }

  let firstDiff = 0;
  const minLen = Math.min(rawBuf.length, canBuf.length);
  while (firstDiff < minLen && rawBuf[firstDiff] === canBuf[firstDiff]) {
    firstDiff += 1;
  }

  if (reasons.length === 0) {
    reasons.push(
      `formatting or attribute canonicalization differs at byte ${firstDiff} (${rawBuf.length} bytes vs ${canBuf.length} canonical bytes)`,
    );
  }
  return reasons.join("; ");
}

export type SanitizeLookPackSvgResult =
  | {
      readonly ok: true;
      readonly canonical: boolean;
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly width: number;
      readonly height: number;
      readonly pathCommands: number;
      readonly diffReason?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly detail: string;
    };

/**
 * Convenience wrapper around `@atum-platform/app-protocol`'s `sanitizeLookPackSvg`
 * that reports whether the input is already byte-identical to canonical output and
 * provides an actionable diff diagnosis when it differs.
 */
export function sanitizeLookPackSvg(
  input: Uint8Array | string,
  options: { readonly appDir?: string | undefined; readonly protocol?: ResolvedProtocolInfo | undefined } = {},
): SanitizeLookPackSvgResult {
  const protocol = options.protocol ?? resolveAppProtocol(options.appDir ?? process.cwd());
  if (!protocol.supportsL2 || !protocol.api.sanitizeLookPackSvg) {
    return { ok: false, detail: `${NEEDS_PROTOCOL_020_REASON} (sanitizeLookPackSvg)` };
  }
  const rawBytes =
    typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const res = protocol.api.sanitizeLookPackSvg(rawBytes);
  if (!res.success) {
    return { ok: false, detail: res.detail };
  }
  const canonical = Buffer.from(res.bytes).equals(rawBytes);
  return {
    ok: true,
    canonical,
    bytes: res.bytes,
    sha256: res.sha256,
    width: res.width,
    height: res.height,
    pathCommands: res.pathCommands,
    ...(canonical ? {} : { diffReason: diagnoseLookPackSvgDiff(rawBytes, res.bytes) }),
  };
}

function collectSvgFilesRecursively(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  assertNoSymlinksInPathChain(dir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSvgFilesRecursively(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".svg")) {
      out.push(full);
    }
  }
}

function discoverLookSvgFiles(appDir: string): string[] {
  const found: string[] = [];
  collectSvgFilesRecursively(join(appDir, "atum", "look"), found);
  const iconSvg = join(appDir, "atum", "icon.svg");
  if (existsSync(iconSvg) && statSync(iconSvg).isFile()) {
    found.push(iconSvg);
  }
  return [...new Set(found)].sort();
}

/**
 * Sanitize Look Pack SVG files in-place (or verify canonical form with `check: true`)
 * so S6 never fails on opaque trailing-newline or formatting diffs.
 */
export function runLookSanitize(
  options: RunLookSanitizeOptions = {},
): RunLookSanitizeResult {
  const appDir = resolve(options.appDir ?? process.cwd());
  const check = Boolean(options.check);
  const protocol = options.protocol ?? resolveAppProtocol(appDir);

  if (!protocol.supportsL2 || !protocol.api.sanitizeLookPackSvg) {
    throw new Error(`${NEEDS_PROTOCOL_020_REASON} (sanitizeLookPackSvg)`);
  }

  const targets =
    options.files && options.files.length > 0
      ? options.files.map((file) => resolve(appDir, file))
      : discoverLookSvgFiles(appDir);

  const results: LookSvgSanitizeFileResult[] = [];
  let hasProblems = false;

  for (const absPath of targets) {
    const rel = relative(appDir, absPath) || absPath;
    if (!existsSync(absPath)) {
      hasProblems = true;
      results.push({
        file: rel,
        absolutePath: absPath,
        status: "invalid",
        rawBytes: 0,
        reason: "File not found",
      });
      continue;
    }

    assertNoSymlinksInPathChain(absPath);
    const rawBytes = readFileSync(absPath);
    const sanitized = sanitizeLookPackSvg(rawBytes, { protocol });
    if (!sanitized.ok) {
      hasProblems = true;
      results.push({
        file: rel,
        absolutePath: absPath,
        status: "invalid",
        rawBytes: rawBytes.byteLength,
        reason: sanitized.detail,
      });
      continue;
    }

    if (sanitized.canonical) {
      results.push({
        file: rel,
        absolutePath: absPath,
        status: "unchanged",
        rawBytes: rawBytes.byteLength,
        canonicalBytes: sanitized.bytes.byteLength,
        sha256: sanitized.sha256,
        width: sanitized.width,
        height: sanitized.height,
      });
      continue;
    }

    if (check) {
      hasProblems = true;
      results.push({
        file: rel,
        absolutePath: absPath,
        status: "would_update",
        rawBytes: rawBytes.byteLength,
        canonicalBytes: sanitized.bytes.byteLength,
        sha256: sanitized.sha256,
        width: sanitized.width,
        height: sanitized.height,
        reason: sanitized.diffReason,
      });
      continue;
    }

    writeFileAtomicSafe(absPath, Buffer.from(sanitized.bytes), { mode: statSync(absPath).mode & 0o777 });
    results.push({
      file: rel,
      absolutePath: absPath,
      status: "sanitized",
      rawBytes: rawBytes.byteLength,
      canonicalBytes: sanitized.bytes.byteLength,
      sha256: sanitized.sha256,
      width: sanitized.width,
      height: sanitized.height,
      reason: sanitized.diffReason,
    });
  }

  const sanitizedCount = results.filter((r) => r.status === "sanitized").length;
  const unchangedCount = results.filter((r) => r.status === "unchanged").length;
  const wouldUpdateCount = results.filter((r) => r.status === "would_update").length;
  const invalidCount = results.filter((r) => r.status === "invalid").length;

  const summary =
    results.length === 0
      ? "No Look Pack SVG files found."
      : check
        ? `Checked ${results.length} SVG file(s): ${unchangedCount} canonical, ${wouldUpdateCount} non-canonical, ${invalidCount} invalid.`
        : `Processed ${results.length} SVG file(s): ${sanitizedCount} sanitized, ${unchangedCount} already canonical, ${invalidCount} invalid.`;

  return {
    ok: !hasProblems,
    appDir,
    check,
    files: results,
    summary,
  };
}
