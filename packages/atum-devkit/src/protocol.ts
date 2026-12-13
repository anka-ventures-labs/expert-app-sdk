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

export interface ZodLikeError {
  readonly issues?: readonly { readonly path: readonly (string | number)[]; readonly message: string }[];
  toString(): string;
}

export interface ZodLikeSchema<T = unknown> {
  parse(value: unknown): T;
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: ZodLikeError };
}

export interface ProtocolRouteDescriptor {
  readonly id: string;
  readonly placements: readonly ("menu" | "composer")[];
  readonly session: "required" | "none";
}

export interface LookPackProblem {
  readonly reason: string;
  readonly path: string;
  readonly detail?: string;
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

  // 0.2.0 (L2) exports — present when supportsL2 === true:
  readonly APP_SUBMISSION_PROFILE?: string;
  readonly APP_CONFORMANCE_REPORT_PROFILE?: string;
  readonly APP_LAUNCH_PROFILE?: string;
  readonly APP_LAUNCH_V2_PROFILE?: string;
  readonly APP_LAUNCH_SIGNING_DOMAIN?: string;
  readonly APP_LAUNCH_V2_SIGNING_DOMAIN?: string;
  readonly APP_LIFECYCLE_V2_PROFILE?: string;
  readonly APP_LIFECYCLE_V2_SIGNING_DOMAIN?: string;
  readonly AppSurfaceDeclarationSchema?: ZodLikeSchema<unknown>;
  readonly appSurfaceGlyphIssues?: (surface: unknown) => readonly { path: string; name: string; issue: string }[];
  readonly projectAppSurfaceRoutes?: (
    surface: unknown,
    options?: { reviewed?: boolean; sessionRouteIds?: readonly string[] },
  ) => ProtocolRouteDescriptor[];
  readonly IOS_COMMERCE_ROUTE_IDS?: ReadonlySet<string>;
  readonly isIosCommerceRoute?: (idOrSegment: string) => boolean;
  readonly hasIosCommerceSegment?: (path: string) => boolean;
  readonly AppAboutSchema?: ZodLikeSchema<unknown>;
  readonly AppPublicUrlSchema?: ZodLikeSchema<string>;
  readonly isAppPublicUrl?: (value: string) => boolean;
  readonly AppManageSchema?: ZodLikeSchema<unknown>;
  readonly appManageSchemaForRoutes?: (routes: readonly ProtocolRouteDescriptor[], openRouteId?: string | null) => ZodLikeSchema<unknown>;
  readonly AppPanelSchema?: ZodLikeSchema<unknown>;
  readonly appPanelSchemaForRoutes?: (routes: readonly ProtocolRouteDescriptor[], openRouteId?: string | null) => ZodLikeSchema<unknown>;
  readonly AppSubmissionSchema?: ZodLikeSchema<unknown>;
  readonly AppSubmissionLaunchSchema?: ZodLikeSchema<unknown>;
  readonly AppConformanceReportSchema?: ZodLikeSchema<unknown>;
  readonly appSubmissionDigest?: (submission: unknown) => string;
  readonly LookPackSubmissionSchema?: ZodLikeSchema<unknown>;
  readonly validateLookPackSubmission?: (
    value: unknown,
    options?: {
      assets?: Readonly<Record<string, { bytes: Uint8Array; width?: number; height?: number; animated?: boolean }>>;
      groundWorst?: { light?: string; dark?: string };
    },
  ) => { success: true; data: unknown } | { success: false; problems: readonly LookPackProblem[] };
  readonly sanitizeLookPackSvg?: (
    input: Uint8Array | string,
  ) => { success: true; bytes: Uint8Array; sha256: string; width: number; height: number; pathCommands: number } | { success: false; detail: string };
  readonly lookPackCanonicalJson?: (value: unknown) => string;
  readonly appLaunchSigningInput?: (payloadBytes: Uint8Array | string) => Uint8Array;
  readonly appLaunchV2SigningInput?: (payloadBytes: Uint8Array | string) => Uint8Array;
  readonly parseAppLaunchEnvelope?: (input: unknown, expected: unknown) => unknown;
  readonly parseAppLaunchV2Envelope?: (input: unknown, expected: unknown) => unknown;
  readonly lifecycleSigningInput?: (payloadBytes: Uint8Array | string) => Uint8Array;
  readonly lifecycleV2SigningInput?: (payloadBytes: Uint8Array | string) => Uint8Array;
  readonly parseLifecycleEnvelope?: (input: unknown, expected: unknown) => unknown;
  readonly parseLifecycleV2Envelope?: (input: unknown, expected: unknown) => unknown;
}

export interface BotApiWireVectors {
  readonly version: string;
  readonly profile: string;
  readonly token: string;
  readonly updates: Readonly<Record<string, { readonly source: string; readonly update: Record<string, unknown> }>>;
  readonly cases: readonly Record<string, unknown>[];
}

export interface LoadedVectorFile {
  readonly path: string; // e.g. "vectors/bot-api-wire-1.json"
  readonly sha256: string;
  readonly bytes: number;
  readonly data: unknown;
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
  readonly vectorFiles: readonly LoadedVectorFile[];
  readonly vectorsByName: Readonly<Record<string, LoadedVectorFile>>;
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

const REQUIRED_L2_EXPORTS: readonly (keyof LoadedAppProtocolApi)[] = [
  "AppSurfaceDeclarationSchema",
  "appSurfaceGlyphIssues",
  "projectAppSurfaceRoutes",
  "IOS_COMMERCE_ROUTE_IDS",
  "isIosCommerceRoute",
  "hasIosCommerceSegment",
  "AppAboutSchema",
  "AppPublicUrlSchema",
  "AppManageSchema",
  "appManageSchemaForRoutes",
  "AppPanelSchema",
  "appPanelSchemaForRoutes",
  "AppSubmissionSchema",
  "AppSubmissionLaunchSchema",
  "AppConformanceReportSchema",
  "appSubmissionDigest",
  "LookPackSubmissionSchema",
  "validateLookPackSubmission",
  "sanitizeLookPackSvg",
  "appLaunchSigningInput",
  "appLaunchV2SigningInput",
  "parseAppLaunchEnvelope",
  "parseAppLaunchV2Envelope",
  "lifecycleV2SigningInput",
  "parseLifecycleV2Envelope",
];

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

  const supportsL2 = compareSemver(manifest.version, "0.2.0") >= 0;
  if (supportsL2) {
    const missing = REQUIRED_L2_EXPORTS.filter((key) => api[key] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `${PROTOCOL_PACKAGE_NAME}@${manifest.version} at ${packageJsonPath} is missing required L2 exports: ${missing.join(", ")}`,
      );
    }
  }

  const botApiVectorsPath = req.resolve(`${PROTOCOL_PACKAGE_NAME}/vectors/bot-api-wire-1.json`);
  const vectorBytes = readFileSync(botApiVectorsPath);
  const botApiVectorsSha256 = createHash("sha256").update(vectorBytes).digest("hex");
  const botApiVectors = JSON.parse(vectorBytes.toString("utf8")) as BotApiWireVectors;

  const vectorFiles: LoadedVectorFile[] = [];
  const vectorsByName: Record<string, LoadedVectorFile> = {};

  if (supportsL2) {
    const vectorManifestPath = req.resolve(`${PROTOCOL_PACKAGE_NAME}/vectors/manifest.json`);
    const manifestBytes = readFileSync(vectorManifestPath);
    const vectorManifest = JSON.parse(manifestBytes.toString("utf8")) as {
      files?: Record<string, { sha256: string; bytes: number }>;
    };
    const names = Object.keys(vectorManifest.files ?? {}).sort();
    for (const fileName of names) {
      const pin = vectorManifest.files![fileName]!;
      const resolvedFile = req.resolve(`${PROTOCOL_PACKAGE_NAME}/vectors/${fileName}`);
      const raw = readFileSync(resolvedFile);
      const digest = createHash("sha256").update(raw).digest("hex");
      if (raw.byteLength !== pin.bytes || digest !== pin.sha256) {
        throw new Error(
          `Installed ${PROTOCOL_PACKAGE_NAME} vector integrity mismatch for vectors/${fileName}`,
        );
      }
      const entry: LoadedVectorFile = {
        path: `vectors/${fileName}`,
        sha256: digest,
        bytes: raw.byteLength,
        data: JSON.parse(raw.toString("utf8")),
      };
      vectorFiles.push(entry);
      vectorsByName[fileName] = entry;
    }
  } else {
    const entry: LoadedVectorFile = {
      path: "vectors/bot-api-wire-1.json",
      sha256: botApiVectorsSha256,
      bytes: vectorBytes.byteLength,
      data: botApiVectors,
    };
    vectorFiles.push(entry);
    vectorsByName["bot-api-wire-1.json"] = entry;
  }

  return {
    name: manifest.name,
    version: manifest.version,
    packageJsonPath,
    appLocal,
    api: api as LoadedAppProtocolApi,
    botApiVectorsPath,
    botApiVectorsSha256,
    botApiVectors,
    vectorFiles,
    vectorsByName,
    supportsL2,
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
