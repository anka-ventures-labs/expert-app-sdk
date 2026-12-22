import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  diagnoseLookPackSvgDiff,
  resolveAppProtocol,
  runLookSanitize,
  sanitizeLookPackSvg,
} from "../src/index.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliBin = resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atum-look-svg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("devkit S6 Look Pack SVG ergonomics", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-svg-bootstrap-"));
  const appDir = join(workRoot, "app");
  let protocol: ReturnType<typeof resolveAppProtocol>;

  // Clean SDK checkouts have no compiled protocol. Exercise the same isolated
  // archive as the starter instead of requiring an ignored release build.
  beforeAll(() => {
    const bootstrap = join(workRoot, "bootstrap");
    execFileSync(process.execPath, [
      join(repoRoot, "scripts/build-devkit-bootstrap.mjs"), "--out", bootstrap,
      "--skip-build", "--skip-protocol-tests", "--local-pack",
    ], { stdio: "pipe" });
    execFileSync(process.execPath, [cliBin, "init", appDir, "--bootstrap-dir", bootstrap]);
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit"], { cwd: appDir });
    protocol = resolveAppProtocol(appDir);
  }, 120_000);
  afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

  it("diagnoses trailing newline and formatting differences clearly", () => {
    const rawWithNewline =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <rect x="0" y="0" width="64" height="64" fill="#111111" />\n</svg>\n';
    const first = sanitizeLookPackSvg(rawWithNewline, { protocol });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(first.canonical).toBe(false);
    expect(first.diffReason).toMatch(/newline|whitespace|indentation/i);

    // Re-sanitizing canonical bytes is strictly idempotent.
    const second = sanitizeLookPackSvg(first.bytes, { protocol });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.canonical).toBe(true);
      expect(second.diffReason).toBeUndefined();
    }

    // Trailing single \n on an otherwise canonical SVG produces an exact trailing-newline diagnosis.
    const withTrailingNl = Buffer.concat([
      Buffer.from(first.bytes),
      Buffer.from("\n"),
    ]);
    expect(diagnoseLookPackSvgDiff(withTrailingNl, first.bytes)).toContain(
      "trailing newline",
    );

    // Unsafe SVG is rejected cleanly.
    const unsafe = sanitizeLookPackSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script></svg>',
      { protocol },
    );
    expect(unsafe.ok).toBe(false);
  });

  it("runLookSanitize supports --check dry-run and in-place canonical rewrite", () => {
    const appDir = makeTempDir();
    const lookDir = join(appDir, "atum", "look");
    mkdirSync(lookDir, { recursive: true });
    const svgPath = join(lookDir, "bg.svg");
    const nonCanonical =
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- header -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">\n  <rect x="0" y="0" width="100" height="100" fill="#ffffff"/>\n</svg>\n';
    writeFileSync(svgPath, nonCanonical, "utf8");

    // Dry-run check detects non-canonical SVG without modifying it.
    const checkBefore = runLookSanitize({ appDir, check: true, protocol });
    expect(checkBefore.ok).toBe(false);
    expect(checkBefore.files[0]?.status).toBe("would_update");
    expect(readFileSync(svgPath, "utf8")).toBe(nonCanonical);

    // Default write rewrites canonically.
    const written = runLookSanitize({ appDir, protocol });
    expect(written.ok).toBe(true);
    expect(written.files[0]?.status).toBe("sanitized");

    // Subsequent --check passes with unchanged status.
    const checkAfter = runLookSanitize({ appDir, check: true, protocol });
    expect(checkAfter.ok).toBe(true);
    expect(checkAfter.files[0]?.status).toBe("unchanged");
  });

  it("refuses to rewrite a linked icon outside the app", () => {
    const app = makeTempDir();
    const target = join(workRoot, "other.svg");
    const original = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#111111" /></svg>\n';
    writeFileSync(target, original);
    mkdirSync(join(app, "atum"));
    symlinkSync(target, join(app, "atum/icon.svg"));
    expect(() => runLookSanitize({ appDir: app, protocol })).toThrow(/symbolic link/);
    expect(readFileSync(target, "utf8")).toBe(original);
  });

  it("exposes `atum-app look sanitize` in the CLI help output", () => {
    const help = execFileSync(process.execPath, [cliBin, "--help"], {
      encoding: "utf8",
    });
    expect(help).toContain("atum-app look sanitize");
  });
});
