import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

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

  // 0.3.0 (app-submission/2 + app-intake/1) exports — present when supportsV2Submission === true:
  readonly APP_SUBMISSION_V2_PROFILE?: string;
  readonly APP_SUBMISSION_BUNDLE_V2_PROFILE?: string;
  readonly APP_SUBMISSION_BUNDLE_V2_PATHS?: Readonly<{
    manifest: string;
    submission: string;
    report: string;
    source: string;
  }>;
  readonly APP_SUBMISSION_V2_LIMITS?: Readonly<{
    returnPaths: number;
    capabilities: number;
    memoryCategories: number;
    inputFiles: number;
    assets: number;
    bundleBytes: number;
    sourceBytes: number;
  }>;
  readonly AppSubmissionV2Schema?: ZodLikeSchema<unknown>;
  readonly appSubmissionV2EndpointProfile?: (submission: unknown) => "account_linking" | "chat_only";
  readonly appSubmissionV2Digest?: (submission: unknown) => string;
  readonly appSubmissionV2FileText?: (submission: unknown) => string;
  readonly resolveAppSubmissionV2Endpoint?: (declaredOrigin: string, path: string) => string | null;
  readonly AppSubmissionBundleV2Schema?: ZodLikeSchema<unknown>;
  readonly appSubmissionBundleV2Id?: (bundle: unknown) => string;
  readonly appSubmissionBundleV2ManifestText?: (manifest: unknown) => string;
  readonly appSubmissionBundleV2ExpectedFiles?: (
    manifest: unknown,
  ) => readonly { role: string; path: string; sha256: string; bytes: number }[];
  readonly appSubmissionBundleV2Issues?: (
    submission: unknown,
    manifest: unknown,
  ) => readonly { path: readonly (string | number)[]; message: string }[];
  readonly APP_INTAKE_ROUTES?: Readonly<Record<string, { readonly method: string; readonly path: string }>>;
  readonly APP_INTAKE_DOMAIN_PROOF_PATH_PREFIX?: string;
  readonly appIntakeDomainProofPath?: (submissionId: string) => string;
  readonly AppIntakeBeginRequestSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeEmptyRequestSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeVerifyDomainRequestSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeReviewRequestSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeSubmissionSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeSubmissionResponseSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeSubmissionListResponseSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeFileStoredResponseSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeVerifyDomainResponseSchema?: ZodLikeSchema<unknown>;
  readonly AppIntakeErrorSchema?: ZodLikeSchema<unknown>;
  readonly APP_INTAKE_ERROR_STATUS?: Readonly<Record<string, number>>;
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
  readonly packageDir: string;
  readonly appLocal: boolean;
  readonly trustedExternal: boolean;
  readonly installedTreeSha256: string;
  readonly installedTreeIntegrity: string;
  readonly api: LoadedAppProtocolApi;
  readonly botApiVectorsPath: string;
  readonly botApiVectorsSha256: string;
  readonly botApiVectors: BotApiWireVectors;
  readonly vectorFiles: readonly LoadedVectorFile[];
  readonly vectorsByName: Readonly<Record<string, LoadedVectorFile>>;
  readonly supportsL2: boolean;
  readonly supportsV2Submission: boolean;
}

export interface RunningDevkitIdentity {
  readonly name: string;
  readonly version: string;
  readonly packageDir: string;
  readonly integrity: string;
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

export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) {
      return abs;
    }
    trailing.unshift(basename(cur));
    cur = parent;
  }
  const realBase = realpathSync(cur);
  return trailing.length === 0 ? realBase : join(realBase, ...trailing);
}

export function isPathInside(childPath: string, parentDir: string): boolean {
  const resolvedChild = canonicalizePath(childPath);
  const resolvedParent = canonicalizePath(parentDir);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(`${resolvedParent}${sep}`);
}

export const REQUIRED_L2_EXPORTS: readonly (keyof LoadedAppProtocolApi)[] = [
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

export const REQUIRED_V2_SUBMISSION_EXPORTS: readonly (keyof LoadedAppProtocolApi)[] = [
  "AppSubmissionV2Schema",
  "appSubmissionV2EndpointProfile",
  "appSubmissionV2Digest",
  "appSubmissionV2FileText",
  "AppSubmissionBundleV2Schema",
  "appSubmissionBundleV2Id",
  "appSubmissionBundleV2ManifestText",
  "appSubmissionBundleV2ExpectedFiles",
  "appSubmissionBundleV2Issues",
  "AppIntakeBeginRequestSchema",
  "AppIntakeSubmissionSchema",
  "AppIntakeSubmissionResponseSchema",
  "AppIntakeSubmissionListResponseSchema",
  "AppIntakeFileStoredResponseSchema",
  "AppIntakeVerifyDomainResponseSchema",
  "AppIntakeErrorSchema",
];

function computePackageTreeDigests(packageDir: string): {
  readonly treeSha256: string;
  readonly treeIntegrity: string;
  readonly files: ReadonlyMap<string, { readonly sha256: string; readonly bytes: number }>;
} {
  const root = resolve(packageDir);
  const files = new Map<string, { readonly sha256: string; readonly bytes: number }>();

  function walk(dir: string): void {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const fullPath = join(dir, name);
      const rel = relative(root, fullPath).split("\\").join("/");
      if (rel === "node_modules" || rel.startsWith("node_modules/")) continue;
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link inside package installation: ${fullPath}`);
      }
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile()) {
        const bytes = readFileSync(fullPath);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        files.set(rel, { sha256, bytes: bytes.byteLength });
      } else {
        throw new Error(`Refusing non-regular file inside package installation: ${fullPath}`);
      }
    }
  }

  walk(root);
  const canonical = [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, info]) => `${rel}:${info.bytes}:${info.sha256}\n`)
    .join("");
  const buf = Buffer.from(canonical, "utf8");
  return {
    treeSha256: createHash("sha256").update(buf).digest("hex"),
    treeIntegrity: `sha512-${createHash("sha512").update(buf).digest("base64")}`,
    files,
  };
}

function loadValidatedProtocolFromPackageJson(
  packageJsonPath: string,
  req: NodeRequire,
  options: {
    readonly appLocal: boolean;
    readonly trustedExternal: boolean;
    readonly referencePath?: string | undefined;
    readonly forbiddenRootDir?: string | undefined;
  },
): ResolvedProtocolInfo {
  const realPackageJsonPath = realpathSync(packageJsonPath);
  const packageDir = realpathSync(dirname(realPackageJsonPath));
  const canonicalForbidden = options.forbiddenRootDir ? realpathSync(options.forbiddenRootDir) : null;

  if (canonicalForbidden) {
    if (isPathInside(realPackageJsonPath, canonicalForbidden) || isPathInside(packageDir, canonicalForbidden)) {
      throw new Error(
        `Refusing --attest: resolved ${PROTOCOL_PACKAGE_NAME} (${packageDir}) is inside target app checkout (${canonicalForbidden}).`,
      );
    }
  }

  const tree = computePackageTreeDigests(packageDir);

  if (options.referencePath) {
    const ref = JSON.parse(readFileSync(options.referencePath, "utf8")) as {
      reviewedArchive?: { files?: Record<string, { size: number; sha256: string }> };
    };
    const expectedFiles = ref.reviewedArchive?.files ?? {};
    for (const [name, pin] of Object.entries(expectedFiles)) {
      const installed = tree.files.get(name);
      if (!installed) {
        throw new Error(`Trusted ${PROTOCOL_PACKAGE_NAME} is missing reviewed file: ${name}`);
      }
      if (installed.bytes !== pin.size || installed.sha256 !== pin.sha256) {
        throw new Error(
          `Trusted ${PROTOCOL_PACKAGE_NAME} file ${name} does not match reference.json reviewed digest.`,
        );
      }
    }
  }

  const manifest = JSON.parse(readFileSync(realPackageJsonPath, "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== PROTOCOL_PACKAGE_NAME || typeof manifest.version !== "string") {
    throw new Error(`Unexpected manifest at ${realPackageJsonPath}`);
  }

  const entrySpecifier = options.trustedExternal ? packageDir : PROTOCOL_PACKAGE_NAME;
  const resolvedEntryRaw = req.resolve(entrySpecifier);
  const realEntryPath = realpathSync(resolvedEntryRaw);
  if (!isPathInside(realEntryPath, packageDir)) {
    throw new Error(
      `Refusing to load ${PROTOCOL_PACKAGE_NAME}: resolved entry (${realEntryPath}) escapes package directory (${packageDir}).`,
    );
  }
  if (canonicalForbidden && isPathInside(realEntryPath, canonicalForbidden)) {
    throw new Error(
      `Refusing --attest: resolved ${PROTOCOL_PACKAGE_NAME} entry (${realEntryPath}) is inside target app checkout (${canonicalForbidden}).`,
    );
  }

  const api = req(realEntryPath) as Partial<LoadedAppProtocolApi>;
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
  const supportsV2Submission = compareSemver(manifest.version, "0.3.0") >= 0;
  if (supportsL2) {
    const missing = REQUIRED_L2_EXPORTS.filter((key) => api[key] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `${PROTOCOL_PACKAGE_NAME}@${manifest.version} at ${packageJsonPath} is missing required L2 exports: ${missing.join(", ")}`,
      );
    }
  }
  if (supportsV2Submission) {
    const missingV2 = REQUIRED_V2_SUBMISSION_EXPORTS.filter((key) => api[key] === undefined);
    if (missingV2.length > 0) {
      throw new Error(
        `${PROTOCOL_PACKAGE_NAME}@${manifest.version} at ${packageJsonPath} is missing required 0.3.0 submission/intake exports: ${missingV2.join(", ")}`,
      );
    }
  }

  const botApiVectorsPath = join(packageDir, "vectors", "bot-api-wire-1.json");
  if (!existsSync(botApiVectorsPath)) {
    throw new Error(`Missing vectors/bot-api-wire-1.json in ${packageDir}`);
  }
  const vectorBytes = readFileSync(botApiVectorsPath);
  const botApiVectorsSha256 = createHash("sha256").update(vectorBytes).digest("hex");
  const botApiVectors = JSON.parse(vectorBytes.toString("utf8")) as BotApiWireVectors;

  const vectorFiles: LoadedVectorFile[] = [];
  const vectorsByName: Record<string, LoadedVectorFile> = {};

  if (supportsL2) {
    const manifestFilesToLoad = ["manifest.json"];
    if (supportsV2Submission && existsSync(join(packageDir, "vectors", "manifest-submission-v2.json"))) {
      manifestFilesToLoad.push("manifest-submission-v2.json");
    }
    for (const manifestFileName of manifestFilesToLoad) {
      const vectorManifestPath = join(packageDir, "vectors", manifestFileName);
      if (!existsSync(vectorManifestPath)) {
        throw new Error(`Missing vectors/${manifestFileName} in ${packageDir}`);
      }
      const manifestBytes = readFileSync(vectorManifestPath);
      const vectorManifest = JSON.parse(manifestBytes.toString("utf8")) as {
        files?: Record<string, { sha256: string; bytes: number }>;
      };
      const names = Object.keys(vectorManifest.files ?? {}).sort();
      for (const fileName of names) {
        if (vectorsByName[fileName]) continue;
        const pin = vectorManifest.files![fileName]!;
        const resolvedFile = join(packageDir, "vectors", fileName);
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
    }
    vectorFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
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
    packageDir,
    appLocal: options.appLocal,
    trustedExternal: options.trustedExternal,
    installedTreeSha256: tree.treeSha256,
    installedTreeIntegrity: tree.treeIntegrity,
    api: api as LoadedAppProtocolApi,
    botApiVectorsPath,
    botApiVectorsSha256,
    botApiVectors,
    vectorFiles,
    vectorsByName,
    supportsL2,
    supportsV2Submission,
  };
}

/**
 * The ONLY module that resolves `@atum-platform/app-protocol`.
 * For developer `verify` / `handoff`, resolves from the target app's own `node_modules`
 * and never falls back to built-in schema copies.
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

  return loadValidatedProtocolFromPackageJson(packageJsonPath, req, {
    appLocal: true,
    trustedExternal: false,
  });
}

/**
 * Resolves `@atum-platform/app-protocol` for `--attest` from an operator-controlled
 * installation strictly OUTSIDE the target app checkout. Never executes untrusted code
 * from `appDir/node_modules`.
 */
export function resolveTrustedAppProtocol(options: {
  readonly appDir: string;
  readonly trustedProtocolPath?: string | undefined;
  readonly referencePath?: string | undefined;
}): ResolvedProtocolInfo {
  const rawAppDir = resolve(options.appDir);
  if (!existsSync(rawAppDir)) {
    throw new Error(`Refusing --attest: target app directory does not exist (${rawAppDir}).`);
  }
  const canonicalAppDir = realpathSync(rawAppDir);
  let packageJsonPath: string;

  if (options.trustedProtocolPath) {
    const rawCandidate = resolve(options.trustedProtocolPath);
    if (!existsSync(rawCandidate)) {
      throw new Error(`Refusing --attest: --trusted-protocol path does not exist (${rawCandidate}).`);
    }
    const canonicalCandidate = realpathSync(rawCandidate);
    if (isPathInside(canonicalCandidate, canonicalAppDir)) {
      throw new Error(
        `Refusing --attest: --trusted-protocol (${canonicalCandidate}) must reside outside the target app checkout (${canonicalAppDir}).`,
      );
    }
    const directPkgJson = join(canonicalCandidate, "package.json");
    const nestedPkgJson = join(canonicalCandidate, "node_modules", ...PROTOCOL_PACKAGE_NAME.split("/"), "package.json");
    if (existsSync(nestedPkgJson)) {
      packageJsonPath = nestedPkgJson;
    } else if (existsSync(directPkgJson)) {
      const parsed = JSON.parse(readFileSync(directPkgJson, "utf8")) as { name?: unknown };
      if (parsed.name !== PROTOCOL_PACKAGE_NAME) {
        throw new Error(
          `Refusing --attest: --trusted-protocol path ${canonicalCandidate} does not contain ${PROTOCOL_PACKAGE_NAME}.`,
        );
      }
      packageJsonPath = directPkgJson;
    } else {
      throw new Error(
        `Refusing --attest: --trusted-protocol path ${canonicalCandidate} does not contain ${PROTOCOL_PACKAGE_NAME}/package.json.`,
      );
    }
  } else {
    const executingDevkitPkgJson = realpathSync(resolve(import.meta.dirname, "..", "package.json"));
    const devkitReq = createRequire(executingDevkitPkgJson);
    try {
      packageJsonPath = devkitReq.resolve(`${PROTOCOL_PACKAGE_NAME}/package.json`);
    } catch {
      throw new Error(
        `Refusing --attest: executing devkit has no trusted ${PROTOCOL_PACKAGE_NAME} installation. ` +
          `Install ${PROTOCOL_PACKAGE_NAME} alongside the operator devkit or pass --trusted-protocol <path>.`,
      );
    }
  }

  const realPkgJson = realpathSync(packageJsonPath);
  const canonicalPkgDir = realpathSync(dirname(realPkgJson));
  if (isPathInside(realPkgJson, canonicalAppDir) || isPathInside(canonicalPkgDir, canonicalAppDir)) {
    throw new Error(
      `Refusing --attest: resolved ${PROTOCOL_PACKAGE_NAME} (${canonicalPkgDir}) is inside target app checkout (${canonicalAppDir}). ` +
        `Run --attest from an operator-controlled devkit outside the app checkout or pass --trusted-protocol <path>.`,
    );
  }

  // Root require at the canonical trusted protocol manifest so entry & dependency resolution stay anchored there.
  const trustedReq = createRequire(realPkgJson);

  // Auto-detect adjacent reference.json if trustedProtocolPath is a release/app-protocol/package checkout.
  const resolvedRefPath =
    options.referencePath ??
    (existsSync(resolve(canonicalPkgDir, "..", "reference.json"))
      ? resolve(canonicalPkgDir, "..", "reference.json")
      : undefined);

  return loadValidatedProtocolFromPackageJson(realPkgJson, trustedReq, {
    appLocal: false,
    trustedExternal: true,
    referencePath: resolvedRefPath,
    forbiddenRootDir: canonicalAppDir,
  });
}

/**
 * Identifies the EXECUTING devkit package root (never the target app's installed copy)
 * and computes its real SHA-512 integrity over the installed files.
 */
export function readRunningDevkitIdentity(): RunningDevkitIdentity {
  const pkgPath = resolve(import.meta.dirname, "..", "package.json");
  const pkgDir = dirname(realpathSync(pkgPath));
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string; version?: string };
  const tree = computePackageTreeDigests(pkgDir);
  return {
    name: typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : DEVKIT_PACKAGE_NAME,
    version: typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.5.0",
    packageDir: pkgDir,
    integrity: tree.treeIntegrity,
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
