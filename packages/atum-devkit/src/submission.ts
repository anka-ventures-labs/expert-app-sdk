import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { readSafeAtumFile } from "./inputs.js";
import type { ResolvedProtocolInfo } from "./protocol.js";

/**
 * Source icon constraints matching Atum's app-icon rendition pipeline:
 * - Accepted source formats: PNG, JPEG, WebP, SVG.
 * - Raster icons must be square, single-frame, <= 1,500,000 bytes, >= 256x256 px
 *   (512x512 px square PNG recommended), <= 4,096 px per side, <= 12,000,000 pixels.
 * - SVG icons must pass Look Pack SVG sanitization, be square, <= 192 KiB raw,
 *   and <= 64 KiB gzipped.
 */
export const APP_ICON_SOURCE_LIMITS = Object.freeze({
  minimumSourceSide: 256,
  recommendedSide: 512,
  maxEncodedBytes: 131_072,
  maxRasterSide: 4_096,
  maxRasterPixels: 12_000_000,
  maxRasterBytes: 1_500_000,
  maxVectorRawBytes: 192 * 1024,
  maxVectorGzipBytes: 64 * 1024,
} as const);

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let crc32Table: Uint32Array | null = null;

function computeCrc32(bytes: Uint8Array): number {
  if (!crc32Table) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
      }
      table[i] = c;
    }
    crc32Table = table;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = crc32Table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export type ParsedPngInfoResult =
  | { readonly ok: true; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly reason: "icon_invalid" | "icon_animated"; readonly detail: string };

/**
 * Parses and integrity-checks a PNG byte buffer (signature, IHDR dimensions,
 * chunk bounds + CRC-32, APNG `acTL` rejection, and zero-length `IEND` at EOF).
 */
export function parsePngInfo(bytes: Uint8Array): ParsedPngInfoResult {
  if (bytes.byteLength < 8) {
    return { ok: false, reason: "icon_invalid", detail: "PNG is truncated" };
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: "icon_invalid", detail: "invalid PNG signature" };
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width: number | null = null;
  let height: number | null = null;
  let hasImageData = false;
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (type === "acTL") {
      return { ok: false, reason: "icon_animated", detail: "animated APNG icons are not supported" };
    }
    const length = view.getUint32(offset, false);
    const end = offset + 8 + length;
    if (end + 4 > bytes.byteLength) {
      return { ok: false, reason: "icon_invalid", detail: "truncated PNG chunk" };
    }
    const expectedCrc = view.getUint32(end, false);
    if (computeCrc32(bytes.subarray(offset + 4, end)) !== expectedCrc) {
      return { ok: false, reason: "icon_invalid", detail: `corrupt PNG ${type} chunk CRC` };
    }
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) {
        return { ok: false, reason: "icon_invalid", detail: "PNG must begin with a 13-byte IHDR chunk" };
      }
      width = view.getUint32(offset + 8, false);
      height = view.getUint32(offset + 12, false);
    } else if (type === "IDAT" && length > 0) {
      hasImageData = true;
    }
    offset = end + 4;
    if (type === "IEND") {
      if (!hasImageData) {
        return { ok: false, reason: "icon_invalid", detail: "PNG is missing image data" };
      }
      if (length !== 0 || offset !== bytes.byteLength) {
        return { ok: false, reason: "icon_invalid", detail: "PNG has trailing bytes or invalid IEND chunk" };
      }
      if (width === null || height === null || width < 1 || height < 1) {
        return { ok: false, reason: "icon_invalid", detail: "PNG has invalid IHDR dimensions" };
      }
      return { ok: true, width, height };
    }
  }
  return { ok: false, reason: "icon_invalid", detail: "PNG is missing IEND terminator" };
}

function sniffIconKind(bytes: Uint8Array): "svg" | "png" | "webp" | "jpeg" | null {
  const head = bytes.subarray(0, 64);
  const text = new TextDecoder().decode(head).replace(/^\uFEFF/u, "").trimStart();
  if (text.startsWith("<svg") || text.startsWith("<?xml")) return "svg";
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  ) {
    return "png";
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "webp";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "jpeg";
  }
  return null;
}

/**
 * Validates app icon source bytes locally against Atum's icon intake rules
 * (format, byte caps, integrity, SVG sanitization, dimensions, animation and
 * full decode to a size-limited PNG). Returns null on success or
 * an actionable error string on failure.
 */
export function validateSubmissionIconBytes(
  bytes: Uint8Array,
  iconFile: string,
  protocol?: Pick<ResolvedProtocolInfo, "api">,
): string | null {
  const label = `atum/${iconFile}`;
  const kind = sniffIconKind(bytes);
  if (!kind) {
    return `${label} has an unsupported image format (accepted types are PNG, JPEG, WebP, and SVG)`;
  }
  let source = bytes;
  let density: number | undefined;
  if (kind === "svg") {
    if (bytes.byteLength > APP_ICON_SOURCE_LIMITS.maxVectorRawBytes) {
      return `${label} exceeds the ${APP_ICON_SOURCE_LIMITS.maxVectorRawBytes}-byte SVG source limit`;
    }
    if (!protocol?.api.sanitizeLookPackSvg) {
      return `${label} requires app-protocol SVG sanitization`;
    }
    const sanitized = protocol.api.sanitizeLookPackSvg(bytes);
    if (!sanitized.success) {
      return `${label} failed SVG sanitization: ${sanitized.detail}`;
    }
    if (gzipSync(sanitized.bytes).byteLength > APP_ICON_SOURCE_LIMITS.maxVectorGzipBytes) {
      return `${label} exceeds the ${APP_ICON_SOURCE_LIMITS.maxVectorGzipBytes}-byte gzipped SVG limit`;
    }
    if (sanitized.width !== sanitized.height) {
      return `${label} SVG viewBox (${sanitized.width}x${sanitized.height}) must be square`;
    }
    source = sanitized.bytes;
    density = Math.min(2400, Math.max(1, Math.ceil(72 * APP_ICON_SOURCE_LIMITS.recommendedSide / sanitized.width)));
  } else if (bytes.byteLength > APP_ICON_SOURCE_LIMITS.maxRasterBytes) {
    return `${label} exceeds the ${APP_ICON_SOURCE_LIMITS.maxRasterBytes}-byte raster source limit`;
  }

  if (kind === "png") {
    const info = parsePngInfo(bytes);
    if (!info.ok) {
      return `${label} is invalid (${info.reason}: ${info.detail})`;
    }
  }

  if (kind === "jpeg") {
    if (bytes.byteLength < 4 || bytes[bytes.byteLength - 2] !== 0xff || bytes[bytes.byteLength - 1] !== 0xd9) {
      return `${label} is invalid (icon_invalid: JPEG is missing EOI terminator)`;
    }
  }

  // Assembly and handoff are synchronous APIs. Run Sharp's async decoder in
  // a bounded child and pass only raster bytes or sanitized SVG on stdin.
  const decoder = fileURLToPath(new URL("./icon-decoder.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [decoder, JSON.stringify({ kind, density, limits: APP_ICON_SOURCE_LIMITS })], {
    input: source, encoding: "utf8", timeout: 30_000, maxBuffer: 16_384,
  });
  if (result.status !== 0 || !result.stdout) {
    return `${label} could not be checked. Verify the devkit's Sharp installation and image limits.`;
  }
  return result.stdout === "ok" ? null : `${label} ${result.stdout}`;
}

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
        const iconIssue = validateSubmissionIconBytes(safeIcon.bytes, iconFile, protocol);
        if (iconIssue) {
          errors.push(iconIssue);
        }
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
