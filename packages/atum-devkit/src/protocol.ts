import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";

export const PROTOCOL_PACKAGE_NAME = "@atum-platform/app-protocol";
export const ADAPTER_PACKAGE_NAME = "@anka-ventures/expert-atum";
export const DEVKIT_PACKAGE_NAME = "@anka-ventures/expert-atum-devkit";
export const S1_PARTIAL_NOTICE =
  "partial: static checks, webhook and unauthenticated behaviour only";
export const NEEDS_PROTOCOL_020_REASON = "needs app-protocol >= 0.2.0";

export interface ZodLikeSchema<T = unknown> {
  parse(value: unknown): T;
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown };
}

export interface LoadedAppProtocolApi {
  readonly AppRouteIdSchema: ZodLikeSchema<string>;
  readonly AppLaunchCodeSchema: ZodLikeSchema<string>;
  readonly isCanonicalAppLaunchOrigin: (value: string) => boolean;
  readonly appGlyphIssue: (name: string) => "unknown_glyph" | "app_review_excluded" | null;
  readonly resolveAppGlyph: (name: string) => string | null;
  readonly BotApiUpdateSchema: ZodLikeSchema<unknown>;
  readonly BotApiMethodRequestSchemas: Readonly<Record<string, ZodLikeSchema<unknown>>>;
  readonly BotApiMethodResponseSchemas: Readonly<Record<string, ZodLikeSchema<unknown>>>;
  readonly BotApiIdempotencyKeySchema: ZodLikeSchema<string>;
}

export interface BotApiWireVectors {
  readonly version: string;
  readonly profile: string;
  readonly token: string;
  readonly updates: Readonly<Record<string, { readonly source: string; readonly update: Record<string, unknown> }>>;
  readonly cases: readonly Record<string, unknown>[];
}

export interface ResolvedProtocolInfo {
  readonly name: string;
  readonly version: string;
  readonly packageJsonPath: string;
  readonly appLocal: boolean;
  readonly api: LoadedAppProtocolApi;
  readonly botApiVectorsPath: string;
  readonly botApiVectorsSha256: string;
  readonly botApiVectors: BotApiWireVectors;
  readonly supportsL2: boolean;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const clean = v.replace(/^[^0-9]*/, "").split("-")[0] ?? "0.0.0";
    const [maj = "0", min = "0", pat = "0"] = clean.split(".");
    return [Number.parseInt(maj, 10) || 0, Number.parseInt(min, 10) || 0, Number.parseInt(pat, 10) || 0];
  };
  const [aMaj, aMin, aPat] = parse(a);
  const [bMaj, bMin, bPat] = parse(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

export function isPathInside(childPath: string, parentDir: string): boolean {
  const resolvedChild = existsSync(childPath) ? realpathSync(childPath) : resolve(childPath);
  const resolvedParent = existsSync(parentDir) ? realpathSync(parentDir) : resolve(parentDir);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(`${resolvedParent}${sep}`);
}

/**
 * The ONLY module that resolves `@atum-platform/app-protocol`.
 * Always resolves from the target app's own `node_modules` and never falls back
 * to built-in schema copies.
 */
export function resolveAppProtocol(appDir: string): ResolvedProtocolInfo {
  const resolvedAppDir = resolve(appDir);
  const appPackageJson = join(resolvedAppDir, "package.json");
  if (!existsSync(appPackageJson)) {
    throw new Error(
      `No package.json found at ${resolvedAppDir}. Run "atum-app init <dir> --bootstrap-dir <dir>" first.`,
    );
  }

  const req = createRequire(appPackageJson);
  let packageJsonPath: string;
  try {
    packageJsonPath = req.resolve(`${PROTOCOL_PACKAGE_NAME}/package.json`);
  } catch {
    throw new Error(
      `Cannot resolve ${PROTOCOL_PACKAGE_NAME} from ${resolvedAppDir}. ` +
        `Run "npm ci --ignore-scripts" inside the app (or initialize with "atum-app init --bootstrap-dir <dir>").`,
    );
  }

  const appNodeModules = join(resolvedAppDir, "node_modules");
  const appLocal = existsSync(appNodeModules) && isPathInside(packageJsonPath, appNodeModules);
  if (!appLocal) {
    throw new Error(
      `${PROTOCOL_PACKAGE_NAME} resolved outside the app's own node_modules (${packageJsonPath}). ` +
        `Run "npm ci --ignore-scripts" inside ${resolvedAppDir} so the app owns its protocol installation.`,
    );
  }

  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== PROTOCOL_PACKAGE_NAME || typeof manifest.version !== "string") {
    throw new Error(`Unexpected manifest at ${packageJsonPath}`);
  }

  const api = req(PROTOCOL_PACKAGE_NAME) as Partial<LoadedAppProtocolApi>;
  if (
    !api.AppRouteIdSchema ||
    !api.AppLaunchCodeSchema ||
    typeof api.isCanonicalAppLaunchOrigin !== "function" ||
    typeof api.appGlyphIssue !== "function" ||
    typeof api.resolveAppGlyph !== "function" ||
    !api.BotApiUpdateSchema ||
    !api.BotApiMethodRequestSchemas ||
    !api.BotApiMethodResponseSchemas ||
    !api.BotApiIdempotencyKeySchema
  ) {
    throw new Error(
      `${PROTOCOL_PACKAGE_NAME}@${manifest.version} at ${packageJsonPath} is missing required L1 exports.`,
    );
  }

  const botApiVectorsPath = req.resolve(`${PROTOCOL_PACKAGE_NAME}/vectors/bot-api-wire-1.json`);
  const vectorBytes = readFileSync(botApiVectorsPath);
  const botApiVectorsSha256 = createHash("sha256").update(vectorBytes).digest("hex");
  const botApiVectors = JSON.parse(vectorBytes.toString("utf8")) as BotApiWireVectors;

  return {
    name: manifest.name,
    version: manifest.version,
    packageJsonPath,
    appLocal,
    api: api as LoadedAppProtocolApi,
    botApiVectorsPath,
    botApiVectorsSha256,
    botApiVectors,
    supportsL2: compareSemver(manifest.version, "0.2.0") >= 0,
  };
}

export function resolveAppLocalPackage(
  appDir: string,
  packageName: string,
): { readonly name: string; readonly version: string; readonly packageJsonPath: string; readonly appLocal: boolean } | null {
  const resolvedAppDir = resolve(appDir);
  const appNodeModules = join(resolvedAppDir, "node_modules");
  const candidate = join(appNodeModules, ...packageName.split("/"), "package.json");
  if (!existsSync(candidate)) return null;
  const appLocal = isPathInside(candidate, appNodeModules);
  const manifest = JSON.parse(readFileSync(candidate, "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== packageName || typeof manifest.version !== "string") return null;
  return { name: manifest.name, version: manifest.version, packageJsonPath: candidate, appLocal };
}
