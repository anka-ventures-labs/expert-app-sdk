import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readOwnedVendorManifest, sha256Hex } from "./bootstrap.js";
import type { CheckResult } from "./checks/static.js";
import {
  ADAPTER_PACKAGE_NAME,
  DEVKIT_PACKAGE_NAME,
  PROTOCOL_PACKAGE_NAME,
  resolveAppLocalPackage,
  type ResolvedProtocolInfo,
  S1_PARTIAL_NOTICE,
} from "./protocol.js";

export interface ConformanceReport {
  readonly profile: "atum.app-conformance-report/1";
  readonly mode: "partial" | "complete";
  readonly partial_notice: string | null;
  readonly scope_limit: string;
  readonly generated_at: string;
  readonly app: {
    readonly slug: string | null;
    readonly declared_origin: string | null;
    readonly git_revision: string | null;
    readonly git_clean: boolean | null;
  };
  readonly toolchain: {
    readonly devkit: {
      readonly name: string;
      readonly version: string;
      readonly app_local: boolean;
    };
    readonly protocol: {
      readonly name: string;
      readonly version: string;
      readonly integrity: string | null;
      readonly archive_sha256: string | null;
      readonly mode: "release" | "local-pack" | "registry" | "unknown";
      readonly app_local: boolean;
    };
    readonly adapter: {
      readonly name: string;
      readonly version: string | null;
      readonly app_local: boolean;
    };
    readonly node_version: string;
  };
  readonly inputs: Readonly<Record<string, string>>;
  readonly vectors: Readonly<Record<string, string>>;
  readonly summary: {
    readonly level: "L1" | "L2";
    readonly pass: number;
    readonly fail: number;
    readonly unavailable: number;
    readonly platform_side: number;
    readonly all_l1_passed: boolean;
    readonly handoff_ready: boolean;
  };
  readonly checks: readonly CheckResult[];
}

function collectInputHashes(appDir: string): Record<string, string> {
  const atumDir = join(appDir, "atum");
  if (!existsSync(atumDir)) return {};
  const entries: [string, string][] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const rel = relative(appDir, fullPath).split("\\").join("/");
      if (rel === "atum/conformance-report.json" || rel === "atum/submission" || rel.startsWith("atum/submission/")) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        entries.push([rel, sha256Hex(readFileSync(fullPath))]);
      }
    }
  }

  walk(atumDir);
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function readGitState(appDir: string): { revision: string | null; clean: boolean | null } {
  try {
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (inside !== "true") return { revision: null, clean: null };
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { revision: revision || null, clean: porcelain.length === 0 };
  } catch {
    return { revision: null, clean: null };
  }
}

function readProtocolIntegrity(appDir: string): {
  integrity: string | null;
  archiveSha256: string | null;
  mode: "release" | "local-pack" | "registry" | "unknown";
} {
  try {
    const owned = readOwnedVendorManifest(appDir);
    if (owned) {
      for (const entry of Object.values(owned.files)) {
        if (entry.name === PROTOCOL_PACKAGE_NAME) {
          return {
            integrity: entry.integrity,
            archiveSha256: entry.sha256,
            mode: entry.mode ?? owned.protocol_mode,
          };
        }
      }
    }
  } catch {
    // Fall back to package-lock.json inspection.
  }

  const lockPath = join(appDir, "package-lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        packages?: Record<string, { integrity?: string; resolved?: string }>;
      };
      const entry = lock.packages?.[`node_modules/${PROTOCOL_PACKAGE_NAME}`];
      if (entry) {
        const isFile = typeof entry.resolved === "string" && entry.resolved.startsWith("file:");
        return {
          integrity: typeof entry.integrity === "string" ? entry.integrity : null,
          archiveSha256: null,
          mode: isFile ? "local-pack" : "registry",
        };
      }
    } catch {
      // Ignore unparseable lockfile here.
    }
  }

  return { integrity: null, archiveSha256: null, mode: "unknown" };
}

function readRunningDevkitVersion(): string {
  const pkgPath = resolve(import.meta.dirname, "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  return pkg.version ?? "0.1.0";
}

export function buildConformanceReport(options: {
  readonly appDir: string;
  readonly declaredOrigin: string | null;
  readonly protocol: ResolvedProtocolInfo;
  readonly checks: readonly CheckResult[];
}): ConformanceReport {
  const appDir = resolve(options.appDir);
  const appPkgPath = join(appDir, "package.json");
  let slug: string | null = null;
  if (existsSync(appPkgPath)) {
    try {
      const appPkg = JSON.parse(readFileSync(appPkgPath, "utf8")) as { name?: unknown };
      if (typeof appPkg.name === "string") slug = appPkg.name;
    } catch {
      // ignore
    }
  }

  const git = readGitState(appDir);
  const protocolMeta = readProtocolIntegrity(appDir);
  const appLocalDevkit = resolveAppLocalPackage(appDir, DEVKIT_PACKAGE_NAME);
  const appLocalAdapter = resolveAppLocalPackage(appDir, ADAPTER_PACKAGE_NAME);

  const pass = options.checks.filter((c) => c.status === "pass").length;
  const fail = options.checks.filter((c) => c.status === "fail").length;
  const unavailable = options.checks.filter((c) => c.status === "unavailable").length;
  const platformSide = options.checks.filter((c) => c.status === "platform_side").length;
  const allL1Passed = options.checks
    .filter((c) => c.level === "L1")
    .every((c) => c.status === "pass");
  const isPartial = !options.protocol.supportsL2 || unavailable > 0;

  return {
    profile: "atum.app-conformance-report/1",
    mode: isPartial ? "partial" : "complete",
    partial_notice: isPartial ? S1_PARTIAL_NOTICE : null,
    scope_limit:
      "This report is developer feedback and a submission attachment only. It proves the app's side of each executed check and never proves platform projection or serves as conformance_evidence_digest.",
    generated_at: new Date().toISOString(),
    app: {
      slug,
      declared_origin: options.declaredOrigin,
      git_revision: git.revision,
      git_clean: git.clean,
    },
    toolchain: {
      devkit: {
        name: DEVKIT_PACKAGE_NAME,
        version: appLocalDevkit?.version ?? readRunningDevkitVersion(),
        app_local: Boolean(appLocalDevkit?.appLocal),
      },
      protocol: {
        name: options.protocol.name,
        version: options.protocol.version,
        integrity: protocolMeta.integrity,
        archive_sha256: protocolMeta.archiveSha256,
        mode: protocolMeta.mode,
        app_local: options.protocol.appLocal,
      },
      adapter: {
        name: ADAPTER_PACKAGE_NAME,
        version: appLocalAdapter?.version ?? null,
        app_local: Boolean(appLocalAdapter?.appLocal),
      },
      node_version: process.version,
    },
    inputs: collectInputHashes(appDir),
    vectors: {
      "@atum-platform/app-protocol/vectors/bot-api-wire-1.json": options.protocol.botApiVectorsSha256,
    },
    summary: {
      level: options.protocol.supportsL2 ? "L2" : "L1",
      pass,
      fail,
      unavailable,
      platform_side: platformSide,
      all_l1_passed: allL1Passed,
      handoff_ready: !isPartial && fail === 0 && unavailable === 0,
    },
    checks: options.checks,
  };
}

export function writeConformanceReport(appDir: string, report: ConformanceReport): string {
  const outPath = join(resolve(appDir), "atum", "conformance-report.json");
  mkdirSync(join(resolve(appDir), "atum"), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return outPath;
}
