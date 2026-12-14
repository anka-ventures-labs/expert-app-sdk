import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readSafeAtumFile } from "./inputs.js";
import type { ResolvedProtocolInfo } from "./protocol.js";

export interface AssembledLookAsset {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly rawBytes: Buffer;
}

export interface AssembledEndpoints {
  readonly authorize_path: string | null;
  readonly lifecycle_path: string | null;
  readonly launch_path: string | null;
  readonly return_paths: readonly string[];
}

export interface AssembledSubmissionResult {
  readonly ok: boolean;
  readonly submissionVersion: 1 | 2;
  readonly endpointProfile: "account_linking" | "chat_only";
  readonly submission: Record<string, unknown> | null;
  readonly submissionDigest: string | null;
  readonly declaredOrigin: string | null;
  readonly iconAsset: AssembledLookAsset | null;
  readonly lookAssets: readonly AssembledLookAsset[];
  readonly endpoints: AssembledEndpoints | null;
  readonly errors: readonly string[];
}

const DEFAULT_PLACEHOLDER_REVISION = "0".repeat(40);
const FULL_40_HEX_RE = /^[0-9a-f]{40}$/u;

function readOptionalJson(
  appDir: string,
  relInsideAtum: string,
): { present: false } | { present: true; ok: true; value: unknown } | { present: true; ok: false; error: string } {
  const fullPath = join(resolve(appDir), "atum", ...relInsideAtum.split("/"));
  if (!existsSync(fullPath)) {
    return { present: false };
  }
  const safe = readSafeAtumFile(appDir, relInsideAtum);
  if (!safe.ok) {
    return { present: true, ok: false, error: safe.error };
  }
  try {
    return { present: true, ok: true, value: JSON.parse(safe.content) };
  } catch (error) {
    return {
      present: true,
      ok: false,
      error: `Invalid JSON in atum/${relInsideAtum}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function collectReferencedLookAssetFiles(lookSubmission: unknown): string[] {
  if (!lookSubmission || typeof lookSubmission !== "object" || Array.isArray(lookSubmission)) {
    return [];
  }
  const pack = lookSubmission as {
    chat?: { background?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } } };
    start_card?: { band?: { layers?: unknown[] } };
    panel?: {
      background?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } };
      chrome?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } };
    };
  };
  const layers = [
    ...(pack.chat?.background?.light?.layers ?? []),
    ...(pack.chat?.background?.dark?.layers ?? []),
    ...(pack.start_card?.band?.layers ?? []),
    ...(pack.panel?.background?.light?.layers ?? []),
    ...(pack.panel?.background?.dark?.layers ?? []),
    ...(pack.panel?.chrome?.light?.layers ?? []),
    ...(pack.panel?.chrome?.dark?.layers ?? []),
  ];
  const files = new Set<string>();
  for (const layer of layers) {
    const asset = (layer as { asset?: { file?: unknown } })?.asset;
    if (asset && typeof asset.file === "string") {
      files.add(asset.file);
    }
  }
  return [...files].sort();
}

export function detectProjectSubmissionVersion(appDir: string): 1 | 2 {
  const appJsonPath = join(resolve(appDir), "atum", "app.json");
  if (!existsSync(appJsonPath)) return 1;
  const safe = readSafeAtumFile(appDir, "app.json");
  if (!safe.ok) return 2;
  try {
    const parsed = JSON.parse(safe.content) as { profile?: unknown };
    if (parsed && typeof parsed === "object" && parsed.profile === "atum.app-submission/2") {
      return 2;
    }
  } catch {
    return 2;
  }
  return 1;
}

function assembleLookSection(
  appDir: string,
  errors: string[],
): { look: { submission: unknown; assets: { file: string; sha256: string; bytes: number }[] } | undefined; lookAssets: AssembledLookAsset[] } {
  const lookAssets: AssembledLookAsset[] = [];
  const lookLoaded = readOptionalJson(appDir, "look/submission.json");
  if (!lookLoaded.present) {
    return { look: undefined, lookAssets };
  }
  if (!lookLoaded.ok) {
    errors.push(lookLoaded.error);
    return { look: undefined, lookAssets };
  }
  const referencedFiles = collectReferencedLookAssetFiles(lookLoaded.value);
  const assetMeta: { file: string; sha256: string; bytes: number }[] = [];
  for (const file of referencedFiles) {
    if (file.includes("/") || file.includes("\\") || file === "." || file === "..") {
      errors.push(`Invalid look asset filename: ${file}`);
      continue;
    }
    const safeAsset = readSafeAtumFile(appDir, `look/${file}`);
    if (!safeAsset.ok) {
      errors.push(safeAsset.error);
      continue;
    }
    lookAssets.push({
      file,
      sha256: safeAsset.sha256,
      bytes: safeAsset.bytes.byteLength,
      rawBytes: safeAsset.bytes,
    });
    assetMeta.push({
      file,
      sha256: safeAsset.sha256,
      bytes: safeAsset.bytes.byteLength,
    });
  }
  return {
    look: {
      submission: lookLoaded.value,
      assets: assetMeta,
    },
    lookAssets,
  };
}

function assembleAppSubmissionV2(
  appDir: string,
  protocol: ResolvedProtocolInfo,
  appRevision?: string | null,
): AssembledSubmissionResult {
  const errors: string[] = [];
  let iconAsset: AssembledLookAsset | null = null;

  const appFile = readSafeAtumFile(appDir, "app.json");
  if (!appFile.ok) {
    return {
      ok: false,
      submissionVersion: 2,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: [appFile.error],
    };
  }

  let rawApp: unknown;
  try {
    rawApp = JSON.parse(appFile.content);
  } catch (error) {
    return {
      ok: false,
      submissionVersion: 2,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: [`Invalid JSON in atum/app.json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!rawApp || typeof rawApp !== "object" || Array.isArray(rawApp)) {
    return {
      ok: false,
      submissionVersion: 2,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: ["atum/app.json must be a JSON object"],
    };
  }

  const appObj = structuredClone(rawApp) as Record<string, unknown>;
  const declaredOrigin = typeof appObj.declared_origin === "string" ? appObj.declared_origin : null;

  // Hash icon file listed in app.json identity.icon.file
  const identityObj =
    appObj.identity && typeof appObj.identity === "object" && !Array.isArray(appObj.identity)
      ? (appObj.identity as Record<string, unknown>)
      : null;
  if (identityObj && identityObj.icon && typeof identityObj.icon === "object" && !Array.isArray(identityObj.icon)) {
    const iconObj = identityObj.icon as Record<string, unknown>;
    const iconFile = typeof iconObj.file === "string" ? iconObj.file : "";
    if (!iconFile || iconFile.includes("/") || iconFile.includes("\\") || iconFile === "." || iconFile === "..") {
      errors.push(`Invalid icon filename in atum/app.json: ${JSON.stringify(iconFile)}`);
    } else {
      const safeIcon = readSafeAtumFile(appDir, iconFile);
      if (!safeIcon.ok) {
        errors.push(safeIcon.error);
      } else {
        iconAsset = {
          file: iconFile,
          sha256: safeIcon.sha256,
          bytes: safeIcon.bytes.byteLength,
          rawBytes: safeIcon.bytes,
        };
        identityObj.icon = {
          file: iconFile,
          sha256: safeIcon.sha256,
          bytes: safeIcon.bytes.byteLength,
        };
      }
    }
  } else {
    errors.push("atum/app.json must declare identity.icon.file");
  }

  // Load optional surface.json (null for chat-only apps without an embedded surface)
  let surfaceValue: unknown = null;
  const surfaceLoaded = readOptionalJson(appDir, "surface.json");
  if (surfaceLoaded.present) {
    if (!surfaceLoaded.ok) {
      errors.push(surfaceLoaded.error);
    } else if (surfaceLoaded.value && typeof surfaceLoaded.value === "object" && !Array.isArray(surfaceLoaded.value)) {
      const surfaceCopy = { ...(surfaceLoaded.value as Record<string, unknown>) };
      if (
        typeof surfaceCopy.declared_origin === "string" &&
        declaredOrigin &&
        surfaceCopy.declared_origin !== declaredOrigin
      ) {
        errors.push(
          `atum/surface.json declared_origin (${surfaceCopy.declared_origin}) differs from atum/app.json declared_origin (${declaredOrigin})`,
        );
      }
      delete surfaceCopy.declared_origin;
      surfaceValue = surfaceCopy;
    } else {
      errors.push("atum/surface.json must be a JSON object");
    }
  }

  const { look, lookAssets } = assembleLookSection(appDir, errors);

  const effectiveRevision =
    appRevision && FULL_40_HEX_RE.test(appRevision) ? appRevision : DEFAULT_PLACEHOLDER_REVISION;

  // Preserve any stray keys on appObj so strict AppSubmissionV2Schema rejects forbidden operator keys!
  const candidate: Record<string, unknown> = {
    ...appObj,
    profile: protocol.api.APP_SUBMISSION_V2_PROFILE ?? "atum.app-submission/2",
    app_revision: effectiveRevision,
    surface: surfaceValue,
    ...(look ? { look } : {}),
  };

  const rawEp =
    appObj.endpoints && typeof appObj.endpoints === "object" && !Array.isArray(appObj.endpoints)
      ? (appObj.endpoints as Record<string, unknown>)
      : null;
  const parsedEndpoints: AssembledEndpoints | null = rawEp
    ? {
        authorize_path: typeof rawEp.authorize_path === "string" ? rawEp.authorize_path : null,
        lifecycle_path: typeof rawEp.lifecycle_path === "string" ? rawEp.lifecycle_path : null,
        launch_path: typeof rawEp.launch_path === "string" ? rawEp.launch_path : null,
        return_paths: Array.isArray(rawEp.return_paths)
          ? rawEp.return_paths.filter((p): p is string => typeof p === "string")
          : [],
      }
    : null;
  const fallbackEndpointProfile: "account_linking" | "chat_only" =
    parsedEndpoints && parsedEndpoints.authorize_path === null && parsedEndpoints.lifecycle_path === null
      ? "chat_only"
      : "account_linking";

  if (
    errors.length > 0 ||
    !protocol.supportsV2Submission ||
    !protocol.api.AppSubmissionV2Schema ||
    !protocol.api.appSubmissionV2Digest ||
    !protocol.api.appSubmissionV2EndpointProfile
  ) {
    return {
      ok: false,
      submissionVersion: 2,
      endpointProfile: fallbackEndpointProfile,
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      iconAsset,
      lookAssets,
      endpoints: parsedEndpoints,
      errors:
        errors.length > 0
          ? errors
          : ["AppSubmissionV2Schema requires @atum-platform/app-protocol >= 0.3.0"],
    };
  }

  const parsed = protocol.api.AppSubmissionV2Schema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues ?? [];
    const issueMessages =
      issues.length > 0
        ? issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        : [String(parsed.error)];
    return {
      ok: false,
      submissionVersion: 2,
      endpointProfile: fallbackEndpointProfile,
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      iconAsset,
      lookAssets,
      endpoints: parsedEndpoints,
      errors: issueMessages,
    };
  }

  const submission = parsed.data as Record<string, unknown>;
  const submissionDigest = protocol.api.appSubmissionV2Digest(submission);
  const endpointProfile = protocol.api.appSubmissionV2EndpointProfile(submission);

  return {
    ok: true,
    submissionVersion: 2,
    endpointProfile,
    submission,
    submissionDigest,
    declaredOrigin,
    iconAsset,
    lookAssets,
    endpoints: submission.endpoints as AssembledEndpoints,
    errors: [],
  };
}

/**
 * Version-aware submission assembler: selects `atum.app-submission/2` when `atum/app.json`
 * is present, and preserves `atum.app-submission/1` unchanged for existing `/1` projects.
 */
export function assembleAppSubmission(
  appDir: string,
  protocol: ResolvedProtocolInfo,
  options: { readonly appRevision?: string | null | undefined } = {},
): AssembledSubmissionResult {
  if (detectProjectSubmissionVersion(appDir) === 2) {
    return assembleAppSubmissionV2(appDir, protocol, options.appRevision);
  }

  const errors: string[] = [];

  const surfaceFile = readSafeAtumFile(appDir, "surface.json");
  if (!surfaceFile.ok) {
    return {
      ok: false,
      submissionVersion: 1,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: [surfaceFile.error],
    };
  }

  let surfaceRaw: unknown;
  try {
    surfaceRaw = JSON.parse(surfaceFile.content);
  } catch (error) {
    return {
      ok: false,
      submissionVersion: 1,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: [`Invalid JSON in atum/surface.json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!surfaceRaw || typeof surfaceRaw !== "object" || Array.isArray(surfaceRaw)) {
    return {
      ok: false,
      submissionVersion: 1,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      iconAsset: null,
      lookAssets: [],
      endpoints: null,
      errors: ["atum/surface.json must be a JSON object"],
    };
  }

  const surfaceObj = { ...(surfaceRaw as Record<string, unknown>) };
  const declaredOrigin = typeof surfaceObj.declared_origin === "string" ? surfaceObj.declared_origin : null;
  delete surfaceObj.declared_origin;

  const candidate: Record<string, unknown> = {
    profile: protocol.api.APP_SUBMISSION_PROFILE ?? "atum.app-submission/1",
    declared_origin: declaredOrigin,
    surface: surfaceObj,
  };

  for (const [key, rel] of [
    ["about", "about.json"],
    ["manage", "manage.json"],
    ["launch", "launch.json"],
    ["panel", "panel.json"],
  ] as const) {
    const loaded = readOptionalJson(appDir, rel);
    if (loaded.present) {
      if (!loaded.ok) {
        errors.push(loaded.error);
      } else {
        candidate[key] = loaded.value;
      }
    }
  }

  const { look, lookAssets } = assembleLookSection(appDir, errors);
  if (look) {
    candidate.look = look;
  }

  if (errors.length > 0 || !protocol.supportsL2 || !protocol.api.AppSubmissionSchema || !protocol.api.appSubmissionDigest) {
    return {
      ok: false,
      submissionVersion: 1,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      iconAsset: null,
      lookAssets,
      endpoints: null,
      errors: errors.length > 0 ? errors : ["AppSubmissionSchema requires @atum-platform/app-protocol >= 0.2.0"],
    };
  }

  const parsed = protocol.api.AppSubmissionSchema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues ?? [];
    const issueMessages =
      issues.length > 0
        ? issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        : [String(parsed.error)];
    return {
      ok: false,
      submissionVersion: 1,
      endpointProfile: "account_linking",
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      iconAsset: null,
      lookAssets,
      endpoints: null,
      errors: issueMessages,
    };
  }

  const submission = parsed.data as Record<string, unknown>;
  const submissionDigest = protocol.api.appSubmissionDigest(submission);

  return {
    ok: true,
    submissionVersion: 1,
    endpointProfile: "account_linking",
    submission,
    submissionDigest,
    declaredOrigin,
    iconAsset: null,
    lookAssets,
    endpoints: null,
    errors: [],
  };
}
