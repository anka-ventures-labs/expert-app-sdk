import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import { utf16Max } from "./utf16.js";

export const LOOK_PACK_PROFILE = "atum.look-pack/1" as const;
export const LOOK_PACK_NEGOTIATION_HEADER = "x-atum-look-pack" as const;
export const LOOK_PACK_NEGOTIATION_VALUE = "1" as const;

export const LOOK_PACK_LIMITS = Object.freeze({
  publishedBytes: 16 * 1024,
  assets: 6,
  vectorRawBytes: 192 * 1024,
  vectorGzipBytes: 64 * 1024,
  vectorPathCommands: 20_000,
  rasterBytes: 1_500_000,
  rasterSide: 4_096,
  rasterPixels: 12_000_000,
  variants: 6,
  layers: 2,
  locales: 16,
  panelRoutes: 128, // Two placements of 32 parents, each with at most one iOS variant.
  nameScalars: 40,
} as const);

export const LOOK_PACK_REFUSAL_REASONS = Object.freeze([
  "schema_invalid",
  "code_not_allowed",
  "asset_type",
  "svg_unsafe",
  "raster_invalid",
  "contrast_ground",
  "tone_mismatch",
  "contrast_tokens",
  "contrast_accent",
  "font_unknown",
] as const);
export const LookPackRefusalReasonSchema = z.enum(LOOK_PACK_REFUSAL_REASONS);
export type LookPackRefusalReason = z.infer<typeof LookPackRefusalReasonSchema>;

export const LOOK_PACK_SVG_ALLOWED_ELEMENTS = Object.freeze([
  "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect",
  "title", "desc", "defs", "linearGradient", "radialGradient", "stop", "clipPath",
] as const);

export const LOOK_PACK_SVG_ALLOWED_ATTRIBUTES = Object.freeze([
  "xmlns", "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy",
  "r", "rx", "ry", "d", "points", "transform", "fill", "fill-rule", "fill-opacity", "stroke",
  "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray",
  "stroke-dashoffset", "stroke-opacity", "opacity", "id", "clip-path", "gradientUnits",
  "gradientTransform", "spreadMethod", "offset", "stop-color", "stop-opacity", "fx", "fy", "fr",
] as const);

const Hex6Schema = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);
const Hex8Schema = z.string().regex(/^#[0-9A-Fa-f]{8}$/u);
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const UUIDSchema = z.string().uuid();
const scalarLength = (value: string) => [...value].length;
const LookLocalizedCopySchema = z.record(
  z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u),
  z.string().trim().min(1).refine(value => scalarLength(value) <= LOOK_PACK_LIMITS.nameScalars,
    `labels are at most ${LOOK_PACK_LIMITS.nameScalars} Unicode scalars`),
).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= LOOK_PACK_LIMITS.locales,
  `look names require 1 to ${LOOK_PACK_LIMITS.locales} locales`);

export const LookPackAssetVariantSchema = z.object({
  mime: z.enum(["image/svg+xml", "image/webp", "image/png"]),
  sha256: Sha256Schema,
  bytes: z.number().int().positive().max(LOOK_PACK_LIMITS.rasterBytes),
  width: z.number().int().positive().max(LOOK_PACK_LIMITS.rasterSide),
  height: z.number().int().positive().max(LOOK_PACK_LIMITS.rasterSide),
  use: z.enum(["full", "thumb"]),
}).strict();

export const LookPackPublishedAssetRefSchema = z.object({
  sha256: Sha256Schema,
  kind: z.enum(["vector", "raster"]),
  width: z.number().int().positive().max(LOOK_PACK_LIMITS.rasterSide),
  height: z.number().int().positive().max(LOOK_PACK_LIMITS.rasterSide),
  variants: z.array(LookPackAssetVariantSchema).min(1).max(LOOK_PACK_LIMITS.variants),
}).strict().superRefine((asset, context) => {
  if (asset.width * asset.height > LOOK_PACK_LIMITS.rasterPixels) {
    context.addIssue({ code: "custom", path: ["width"], message: "asset exceeds the pixel limit" });
  }
  const keys = asset.variants.map(variant => `${variant.use}:${variant.mime}:${variant.width}x${variant.height}`);
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: "custom", path: ["variants"], message: "asset variants must be unique" });
  }
});

export const LookPackSubmissionAssetRefSchema = z.union([
  z.object({ file: z.string().trim().min(1).check(utf16Max(255)).regex(/^[^/\\\x00-\x1f\x7f]+$/u) }).strict(),
  z.object({ url: z.string().trim().check(utf16Max(4_096)).url().refine(value => {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  }, "look assets require credential-free HTTPS URLs") }).strict(),
]);

const LookFitSchema = z.enum(["cover", "contain", "tile"]);
const LookPositionSchema = z.enum(["center", "top", "bottom", "start", "end"]);
function layerSchema<T extends z.ZodTypeAny>(asset: T) {
  return z.object({
    asset,
    fit: LookFitSchema,
    tile_px: z.number().int().min(32).max(1_200).nullable(),
    position: LookPositionSchema,
    opacity: z.number().min(0.05).max(1).multipleOf(0.01),
  }).strict().superRefine((layer, context) => {
    if ((layer.fit === "tile") !== (layer.tile_px !== null)) {
      context.addIssue({ code: "custom", path: ["tile_px"], message: "tile_px is required exactly for tile fit" });
    }
  });
}

function groundSchema<T extends z.ZodTypeAny>(asset: T) {
  return z.object({
    tone: z.enum(["dark", "light"]),
    base: Hex6Schema,
    layers: z.array(layerSchema(asset)).max(LOOK_PACK_LIMITS.layers),
  }).strict();
}

export const LookPackSubmissionGroundSchema = groundSchema(LookPackSubmissionAssetRefSchema);
export const LookPackPublishedGroundSchema = groundSchema(LookPackPublishedAssetRefSchema);

export const LookPackFontSchema = z.enum(["system-sans", "system-serif", "be-vietnam-pro", "literata"]);
export const LookPackRadiusSchema = z.enum(["none", "sm", "md", "lg", "xl", "pill", "xl-tail-start", "xl-tail-end"]);
export const LookPackChatTokensSchema = z.object({
  colors: z.object({
    foreground: Hex6Schema,
    background: Hex6Schema,
    owner_bubble: Hex6Schema,
    app_bubble: Hex6Schema,
    bubble_foreground: Hex6Schema,
    border: Hex6Schema,
  }).strict(),
  radii: z.object({
    owner_bubble: LookPackRadiusSchema,
    app_bubble: LookPackRadiusSchema,
    composer: LookPackRadiusSchema,
  }).strict(),
  fonts: z.object({ ui: LookPackFontSchema, body: LookPackFontSchema }).strict(),
  composer: z.object({ fill: Hex6Schema, ink: Hex6Schema, action: Hex6Schema, action_ink: Hex6Schema }).strict().nullable(),
}).strict();

export const LookPackDerivedGroundSchema = z.object({
  worst: Hex6Schema,
  ink: Hex8Schema,
  ink_soft: Hex8Schema,
  ink_muted: Hex8Schema,
  ink_faint: Hex8Schema,
  line: Hex8Schema,
  scrim: Hex6Schema,
}).strict();

const AccentSchema = z.object({ light: Hex6Schema, dark: Hex6Schema.nullable() }).strict().nullable();
const submissionBackgroundSchema = z.object({
  light: LookPackSubmissionGroundSchema,
  dark: LookPackSubmissionGroundSchema.nullable(),
}).strict().nullable();
const publishedBackgroundSchema = z.object({
  light: LookPackPublishedGroundSchema,
  dark: LookPackPublishedGroundSchema.nullable(),
}).strict().nullable();

// Sibling of panel so even strict legacy artwork decoders can keep their panel.
const panelChoice = z.enum(["light", "dark", "automatic"]);
export const LookPanelAppearanceSchema = z.object({
  default: panelChoice.optional(),
  routes: z.record(AppRouteIdSchema, panelChoice).refine(routes => {
    const size = Object.keys(routes).length;
    return size > 0 && size <= LOOK_PACK_LIMITS.panelRoutes;
  }, "expected 1–128 panel routes").optional(),
}).strict().refine(value => value.default !== undefined || value.routes !== undefined,
  "expected a panel default or route preference");

const pageBaseSchema = z.object({ light: Hex6Schema, dark: Hex6Schema.nullable() }).strict();
const submissionChromeSchema = z.object({
  light: LookPackSubmissionGroundSchema.extend({ layers: z.array(layerSchema(LookPackSubmissionAssetRefSchema)).max(1) }),
  dark: LookPackSubmissionGroundSchema.extend({ layers: z.array(layerSchema(LookPackSubmissionAssetRefSchema)).max(1) }).nullable(),
}).strict();
const publishedChromeGroundSchema = LookPackPublishedGroundSchema.extend({
  layers: z.array(layerSchema(LookPackPublishedAssetRefSchema).refine(layer => layer.opacity <= 0.35, "chrome opacity exceeds 0.35")).max(1),
});
const publishedChromeSchema = z.object({ light: publishedChromeGroundSchema, dark: publishedChromeGroundSchema.nullable() }).strict();
const derivedAppearancesSchema = z.object({ light: LookPackDerivedGroundSchema.optional(), dark: LookPackDerivedGroundSchema.optional() }).strict();

export const LookPackSubmissionSchema = z.object({
  profile: z.literal(LOOK_PACK_PROFILE),
  name: LookLocalizedCopySchema,
  accent: AccentSchema,
  // tokens_dark is an optional sibling of tokens: shipped clients pin closed keys inside tokens but ignore unknown chat keys.
  chat: z.object({ background: submissionBackgroundSchema, tokens: LookPackChatTokensSchema.nullable(),
    tokens_dark: LookPackChatTokensSchema.nullable().optional() }).strict().nullable(),
  panel_appearance: LookPanelAppearanceSchema.optional(),
  panel: z.object({ background: submissionBackgroundSchema, chrome: submissionChromeSchema.optional(), page_base: pageBaseSchema.optional() }).strict().nullable().optional(),
  start_card: z.object({ band: LookPackSubmissionGroundSchema.nullable() }).strict().nullable(),
  regions: z.object({}).strict(),
}).strict();

// Both the published schema and direct digest callers must use the same representation as the decoder.
function normalizePublishedChat<T extends { tokens_dark?: unknown }>(chat: T): T {
  if (chat.tokens_dark !== null) return chat;
  const normalized = { ...chat };
  delete normalized.tokens_dark;
  return normalized;
}

const LookPackPublishedWithoutDigestSchema = z.object({
  profile: z.literal(LOOK_PACK_PROFILE),
  pack_id: UUIDSchema,
  version: z.number().int().positive().max(2_147_483_647),
  publisher: z.union([
    z.object({ kind: z.literal("app"), app_id: UUIDSchema }).strict(),
    z.object({ kind: z.literal("atum") }).strict(),
  ]),
  name: LookLocalizedCopySchema,
  accent: AccentSchema,
  chat: z.object({ background: publishedBackgroundSchema, tokens: LookPackChatTokensSchema.nullable(),
    tokens_dark: LookPackChatTokensSchema.nullable().optional() }).strict().overwrite(normalizePublishedChat).nullable(),
  panel_appearance: LookPanelAppearanceSchema.optional(),
  panel: z.object({ background: publishedBackgroundSchema, chrome: publishedChromeSchema.optional(), chrome_derived: derivedAppearancesSchema.optional(), page_base: pageBaseSchema.optional(), derived: z.object({ light: LookPackDerivedGroundSchema.optional(), dark: LookPackDerivedGroundSchema.optional() }).strict() }).strict().nullable().optional(),
  start_card: z.object({ band: LookPackPublishedGroundSchema.nullable() }).strict().nullable(),
  regions: z.object({}).strict(),
  derived: z.object({ light: LookPackDerivedGroundSchema.optional(), dark: LookPackDerivedGroundSchema.optional() }).strict(),
}).strict();

export const LookPackPublishedSchema = LookPackPublishedWithoutDigestSchema.extend({ digest: Sha256Schema }).strict()
  .superRefine((pack, context) => {
    if (pack.panel_appearance && pack.publisher.kind !== "app") {
      context.addIssue({ code: "custom", path: ["panel_appearance"], message: "requires an app publisher" });
    }
    if (pack.chat?.tokens_dark && !pack.chat.tokens) {
      context.addIssue({ code: "custom", path: ["chat", "tokens_dark"], message: "dark chat tokens require chat.tokens" });
    }
    let encoded: Uint8Array;
    try { encoded = new TextEncoder().encode(lookPackCanonicalJson(pack)); }
    catch {
      context.addIssue({ code: "custom", message: "published look is not canonical JSON compatible" });
      return;
    }
    if (encoded.byteLength > LOOK_PACK_LIMITS.publishedBytes) {
      context.addIssue({ code: "custom", message: "published look exceeds 16 KiB" });
    }
    const expected = lookPackDigest(pack);
    if (pack.digest !== expected) context.addIssue({ code: "custom", path: ["digest"], message: "look digest does not match" });
  });

export type LookPackSubmission = z.infer<typeof LookPackSubmissionSchema>;
export type LookPackPublished = z.infer<typeof LookPackPublishedSchema>;
export type LookPackPublishedGround = z.infer<typeof LookPackPublishedGroundSchema>;
export type LookPackDerivedGround = z.infer<typeof LookPackDerivedGroundSchema>;

type CanonicalJson = null | boolean | number | string | CanonicalJson[] | { [key: string]: CanonicalJson };
function canonicalLookValue(value: unknown): CanonicalJson {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value.normalize("NFC");
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new TypeError("canonical look JSON requires finite non-negative-zero numbers");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalLookValue);
  if (typeof value !== "object") throw new TypeError("value is not JSON");
  const result = Object.create(null) as Record<string, CanonicalJson>;
  for (const [rawKey, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    const key = rawKey.normalize("NFC");
    if (Object.hasOwn(result, key)) throw new TypeError("keys collide after NFC normalization");
    result[key] = canonicalLookValue(entry);
  }
  return result;
}
function encodeCanonicalLook(value: CanonicalJson): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(encodeCanonicalLook).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${encodeCanonicalLook(value[key]!)}`).join(",")}}`;
}
export function lookPackCanonicalJson(value: unknown): string {
  return encodeCanonicalLook(canonicalLookValue(value));
}

function lookPackDigestGround(ground: LookPackPublishedGround): unknown {
  return {
    ...ground,
    layers: ground.layers.map(layer => ({
      ...layer,
      asset: {
        sha256: layer.asset.sha256,
        kind: layer.asset.kind,
        width: layer.asset.width,
        height: layer.asset.height,
        variants: layer.asset.variants.map(({ mime, width, height, use }) => ({ mime, width, height, use })),
      },
    })),
  };
}

export function lookPackDigestPreimage(pack: Omit<LookPackPublished, "digest"> | LookPackPublished): string {
  const { digest: _digest, ...withoutDigest } = pack as LookPackPublished;
  const identity = {
    ...withoutDigest,
    chat: withoutDigest.chat === null ? null : {
      ...normalizePublishedChat(withoutDigest.chat),
      background: withoutDigest.chat.background === null ? null : {
        light: lookPackDigestGround(withoutDigest.chat.background.light),
        dark: withoutDigest.chat.background.dark === null
          ? null
          : lookPackDigestGround(withoutDigest.chat.background.dark),
      },
    },
    ...(withoutDigest.panel === undefined ? {} : { panel: withoutDigest.panel === null ? null : {
      ...withoutDigest.panel,
      ...(withoutDigest.panel.chrome === undefined ? {} : { chrome: {
        light: lookPackDigestGround(withoutDigest.panel.chrome.light),
        dark: withoutDigest.panel.chrome.dark === null ? null : lookPackDigestGround(withoutDigest.panel.chrome.dark),
      } }), background: withoutDigest.panel.background === null ? null : {
        light: lookPackDigestGround(withoutDigest.panel.background.light),
        dark: withoutDigest.panel.background.dark === null ? null : lookPackDigestGround(withoutDigest.panel.background.dark),
      },
    } }),
    start_card: withoutDigest.start_card === null ? null : {
      band: withoutDigest.start_card.band === null ? null : lookPackDigestGround(withoutDigest.start_card.band),
    },
  };
  return lookPackCanonicalJson(identity);
}

export function lookPackDigest(pack: Omit<LookPackPublished, "digest"> | LookPackPublished): string {
  return bytesToHex(sha256(new TextEncoder().encode(lookPackDigestPreimage(pack))));
}

function channel(hex: string, offset: number) { return Number.parseInt(hex.slice(offset, offset + 2), 16) / 255; }
function linear(value: number) { return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; }
export function lookRelativeLuminance(hex: string): number {
  return 0.2126 * linear(channel(hex, 1)) + 0.7152 * linear(channel(hex, 3)) + 0.0722 * linear(channel(hex, 5));
}
export function lookContrastRatio(left: string, right: string): number {
  const [bright, dark] = [lookRelativeLuminance(left), lookRelativeLuminance(right)].sort((a, b) => b - a);
  return (bright! + 0.05) / (dark! + 0.05);
}
function blendHex(foreground: string, background: string, alpha: number): string {
  const values = [1, 3, 5].map(offset => Math.round(
    Number.parseInt(foreground.slice(offset, offset + 2), 16) * alpha
      + Number.parseInt(background.slice(offset, offset + 2), 16) * (1 - alpha),
  ));
  return `#${values.map(value => value.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}
function alphaHex(alpha: number) { return Math.round(alpha * 255).toString(16).padStart(2, "0").toUpperCase(); }
function minimumReadableAlpha(ink: string, worst: string, ratio: number): number {
  for (let alpha = 0.05; alpha <= 1.0001; alpha += 0.05) {
    if (lookContrastRatio(blendHex(ink, worst, alpha), worst) >= ratio) return Number(alpha.toFixed(2));
  }
  return 1;
}

export function deriveLookGround(tone: "dark" | "light", base: string, worst: string): LookPackDerivedGround {
  const ink = tone === "dark" ? "#FFFFFF" : "#151515";
  const mutedAlpha = minimumReadableAlpha(ink, worst, 4.5);
  const faintAlpha = minimumReadableAlpha(ink, worst, 3);
  return {
    worst: worst.toUpperCase(),
    ink: `${ink}FF`,
    ink_soft: `${ink}${alphaHex(Math.min(1, mutedAlpha + 0.05))}`,
    ink_muted: `${ink}${alphaHex(mutedAlpha)}`,
    ink_faint: `${ink}${alphaHex(Math.min(1, faintAlpha + 0.05))}`,
    line: `${ink}${alphaHex(faintAlpha)}`,
    scrim: base.toUpperCase(),
  };
}

export interface LookPackProblem {
  reason: LookPackRefusalReason;
  path: string;
  detail?: string;
  measured_ratio?: number;
  maximum_opacity?: number;
}

export interface LookPackAssetInput {
  bytes: Uint8Array;
  mime?: string;
  width?: number;
  height?: number;
  animated?: boolean;
}

export interface LookPackValidationOptions {
  assets?: Readonly<Record<string, LookPackAssetInput>>;
  groundWorst?: Readonly<{ light?: string; dark?: string }>;
  chromeGroundWorst?: Readonly<{ light?: string; dark?: string }>;
  panelGroundWorst?: Readonly<{ light?: string; dark?: string }>;
  atumBase?: Readonly<{ light: string; dark: string }>;
}

export type LookPackValidationResult =
  | { success: true; data: LookPackSubmission; derived: { light?: LookPackDerivedGround; dark?: LookPackDerivedGround }; chromeDerived?: { light?: LookPackDerivedGround; dark?: LookPackDerivedGround }; panelDerived?: { light?: LookPackDerivedGround; dark?: LookPackDerivedGround };
      report: { light_ratio?: number; dark_ratio?: number } }
  | { success: false; problems: LookPackProblem[] };

function addProblem(problems: LookPackProblem[], reason: LookPackRefusalReason, path: string, detail?: string,
  extra: Partial<Pick<LookPackProblem, "measured_ratio" | "maximum_opacity">> = {}) {
  if (!problems.some(problem => problem.reason === reason && problem.path === path)) {
    problems.push({ reason, path, ...(detail ? { detail } : {}), ...extra });
  }
}

function recursivelyContainsCode(value: unknown): boolean {
  if (typeof value === "string") {
    return /url\s*\(|var\s*\(|expression\s*\(|<|javascript:/iu.test(value)
      || /(?:^|[;{\s])(?:background(?:-image|-color)?|color|font(?:-family|-face)?|position|filter|mask|animation|transform)\s*:/iu.test(value);
  }
  if (Array.isArray(value)) return value.some(recursivelyContainsCode);
  return value !== null && typeof value === "object" && Object.values(value as Record<string, unknown>).some(recursivelyContainsCode);
}

function assetKey(ref: z.infer<typeof LookPackSubmissionAssetRefSchema>): string { return "file" in ref ? ref.file : ref.url; }
function collectSubmissionLayers(pack: LookPackSubmission) {
  return [
    ...(pack.chat?.background?.light.layers ?? []),
    ...(pack.chat?.background?.dark?.layers ?? []),
    ...(pack.start_card?.band?.layers ?? []),
    ...(pack.panel?.background?.light.layers ?? []),
    ...(pack.panel?.background?.dark?.layers ?? []),
    ...(pack.panel?.chrome?.light.layers ?? []),
    ...(pack.panel?.chrome?.dark?.layers ?? []),
  ];
}

function sniffAsset(bytes: Uint8Array): "svg" | "png" | "webp" | "jpeg" | null {
  const head = bytes.subarray(0, 64);
  const text = new TextDecoder().decode(head).replace(/^\uFEFF/u, "").trimStart();
  if (text.startsWith("<svg") || text.startsWith("<?xml")) return "svg";
  if (head.length >= 8 && head[0] === 0x89 && String.fromCharCode(...head.subarray(1, 4)) === "PNG") return "png";
  if (head.length >= 12 && String.fromCharCode(...head.subarray(0, 4)) === "RIFF"
    && String.fromCharCode(...head.subarray(8, 12)) === "WEBP") return "webp";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  return null;
}

function gzipByteLength(bytes: Uint8Array): number | null {
  try {
    const runtime = globalThis as typeof globalThis & {
      process?: { getBuiltinModule?: (specifier: string) => unknown };
    };
    const zlib = runtime.process?.getBuiltinModule?.("node:zlib") as
      { gzipSync?: (input: Uint8Array) => { byteLength: number } } | undefined;
    return zlib?.gzipSync ? zlib.gzipSync(bytes).byteLength : null;
  } catch {
    return null;
  }
}

function validateAssetInputs(pack: LookPackSubmission, options: LookPackValidationOptions, problems: LookPackProblem[]) {
  const keys = [...new Set(collectSubmissionLayers(pack).map(layer => assetKey(layer.asset)))];
  if (keys.length > LOOK_PACK_LIMITS.assets) addProblem(problems, "schema_invalid", "assets", "at most six distinct assets");
  for (const key of keys) {
    const asset = options.assets?.[key];
    if (!asset) { addProblem(problems, "asset_type", `assets.${key}`, "asset bytes are missing"); continue; }
    const kind = sniffAsset(asset.bytes);
    if (!kind) { addProblem(problems, "asset_type", `assets.${key}`, "unsupported asset signature"); continue; }
    if (kind === "svg") {
      const sanitized = sanitizeLookPackSvg(asset.bytes);
      if (!sanitized.success) addProblem(problems, "svg_unsafe", `assets.${key}`, sanitized.detail);
      else if (sanitized.bytes.byteLength > LOOK_PACK_LIMITS.vectorRawBytes
        || (gzipByteLength(sanitized.bytes) ?? Number.POSITIVE_INFINITY) > LOOK_PACK_LIMITS.vectorGzipBytes
        || sanitized.pathCommands > LOOK_PACK_LIMITS.vectorPathCommands) {
        addProblem(problems, "svg_unsafe", `assets.${key}`, "SVG exceeds a published limit");
      }
    } else if (asset.animated || asset.bytes.byteLength > LOOK_PACK_LIMITS.rasterBytes
      || !Number.isInteger(asset.width) || !Number.isInteger(asset.height) || asset.width! < 1 || asset.height! < 1
      || asset.width! > LOOK_PACK_LIMITS.rasterSide || asset.height! > LOOK_PACK_LIMITS.rasterSide
      || asset.width! * asset.height! > LOOK_PACK_LIMITS.rasterPixels) {
      addProblem(problems, "raster_invalid", `assets.${key}`, "raster dimensions, animation, or byte size are invalid");
    }
  }
}

function validateTone(ground: z.infer<typeof LookPackSubmissionGroundSchema>, path: string, problems: LookPackProblem[]) {
  const ink = ground.tone === "dark" ? "#FFFFFF" : "#151515";
  if (lookContrastRatio(ink, ground.base) < 4.5) addProblem(problems, "tone_mismatch", path, "declared tone disagrees with base");
}

function validateTokenContrast(tokens: z.infer<typeof LookPackChatTokensSchema>, prefix: "chat.tokens" | "chat.tokens_dark",
  problems: LookPackProblem[]) {
  const checks: Array<[string, string, string]> = [
    [tokens.colors.foreground, tokens.colors.background, `${prefix}.colors.foreground`],
    [tokens.colors.bubble_foreground, tokens.colors.owner_bubble, `${prefix}.colors.owner_bubble`],
    [tokens.colors.bubble_foreground, tokens.colors.app_bubble, `${prefix}.colors.app_bubble`],
  ];
  if (tokens.composer) checks.push(
    [tokens.composer.ink, tokens.composer.fill, `${prefix}.composer.ink`],
    [tokens.composer.action_ink, tokens.composer.action, `${prefix}.composer.action_ink`],
  );
  for (const [foreground, background, path] of checks) {
    const ratio = lookContrastRatio(foreground, background);
    if (ratio < 4.5) addProblem(problems, "contrast_tokens", path, "token contrast is below 4.5:1", { measured_ratio: roundRatio(ratio) });
  }
}

function roundRatio(value: number) { return Math.round(value * 100) / 100; }
function estimatedMaximumOpacity(base: string, worst: string, ink: string): number {
  if (lookContrastRatio(ink, base) < 4.5) return 0;
  for (let opacity = 1; opacity >= 0; opacity -= 0.01) {
    const candidate = blendHex(worst, base, opacity);
    if (lookContrastRatio(ink, candidate) >= 4.5) return Number(opacity.toFixed(2));
  }
  return 0;
}

/** Strict producer validation. Asset decoding/rendering remains a caller concern; the caller supplies measured worst pixels. */
export function validateLookPackSubmission(value: unknown, options: LookPackValidationOptions = {}): LookPackValidationResult {
  const parsed = LookPackSubmissionSchema.safeParse(value);
  if (!parsed.success) {
    const fontIssue = parsed.error.issues.find(issue => issue.path.includes("fonts"));
    const detail = parsed.error.issues[0]?.message;
    return { success: false, problems: [{ reason: fontIssue ? "font_unknown" : "schema_invalid",
      path: parsed.error.issues[0]?.path.join(".") ?? "", ...(detail ? { detail } : {}) }] };
  }
  const pack = parsed.data;
  const problems: LookPackProblem[] = [];
  if (recursivelyContainsCode(value)) addProblem(problems, "code_not_allowed", "", "look packs contain tokens and pinned assets only");
  validateAssetInputs(pack, options, problems);
  const backgrounds = pack.chat?.background;
  if (backgrounds) {
    validateTone(backgrounds.light, "chat.background.light", problems);
    if (backgrounds.dark) validateTone(backgrounds.dark, "chat.background.dark", problems);
  }
  if (pack.start_card?.band) validateTone(pack.start_card.band, "start_card.band", problems);
  if (pack.chat?.tokens) validateTokenContrast(pack.chat.tokens, "chat.tokens", problems);
  if (pack.chat?.tokens_dark) {
    // A dark-appearance override of tokens; old clients keep using tokens, so it cannot stand alone.
    if (!pack.chat.tokens) addProblem(problems, "schema_invalid", "chat.tokens_dark", "dark chat tokens require chat.tokens");
    validateTokenContrast(pack.chat.tokens_dark, "chat.tokens_dark", problems);
  }
  const atumBase = options.atumBase ?? { light: "#F4F5F7", dark: "#17181C" };
  if (pack.accent) {
    const appearances = [
      ["light", pack.accent.light, backgrounds?.light.base ?? atumBase.light],
      ["dark", pack.accent.dark ?? pack.accent.light, backgrounds?.dark?.base ?? backgrounds?.light.base ?? atumBase.dark],
    ] as const;
    for (const [appearance, accent, base] of appearances) {
      const ratio = lookContrastRatio(accent, base);
      if (ratio < 3) addProblem(problems, "contrast_accent", `accent.${appearance}`, "accent contrast is below 3:1",
        { measured_ratio: roundRatio(ratio) });
    }
  }
  const derived: { light?: LookPackDerivedGround; dark?: LookPackDerivedGround } = {};
  const report: { light_ratio?: number; dark_ratio?: number } = {};
  if (backgrounds) {
    for (const appearance of ["light", "dark"] as const) {
      const ground = appearance === "light" ? backgrounds.light : backgrounds.dark;
      if (!ground) continue;
      const worst = options.groundWorst?.[appearance];
      if (!worst || !Hex6Schema.safeParse(worst).success) {
        addProblem(problems, "contrast_ground", `chat.background.${appearance}`, "a rendered worst-pixel sample is required");
        continue;
      }
      const ink = ground.tone === "dark" ? "#FFFFFF" : "#151515";
      const ratio = lookContrastRatio(ink, worst);
      report[`${appearance}_ratio`] = roundRatio(ratio);
      if (ratio < 4.5) addProblem(problems, "contrast_ground", `chat.background.${appearance}`,
        "full ink contrast is below 4.5:1", { measured_ratio: roundRatio(ratio),
          maximum_opacity: estimatedMaximumOpacity(ground.base, worst, ink) });
      else derived[appearance] = deriveLookGround(ground.tone, ground.base, worst);
    }
    if (backgrounds.dark === null && derived.light) derived.dark = derived.light;
  }
  let panelDerived;
  if (pack.panel?.background) {
    const panelResult = validateLookPackSubmission({ ...pack, panel: undefined, accent: null, start_card: null,
      chat: { background: pack.panel.background, tokens: null } }, { ...options, groundWorst: options.panelGroundWorst ?? {} });
    if (!panelResult.success) problems.push(...panelResult.problems.map(problem => ({ ...problem, path: problem.path.replace(/^chat\./u, "panel.") })));
    else panelDerived = panelResult.derived;
  }
  let chromeDerived;
  if (pack.panel?.chrome) {
    const chromeResult = validateLookPackSubmission({ ...pack, panel: undefined, accent: null, start_card: null,
      chat: { background: pack.panel.chrome, tokens: null } }, { ...options, groundWorst: options.chromeGroundWorst ?? {} });
    if (!chromeResult.success) problems.push(...chromeResult.problems.map(problem => ({ ...problem, path: problem.path.replace(/^chat.background/u, "panel.chrome") })));
    else chromeDerived = chromeResult.derived;
  }
  return problems.length > 0 ? { success: false, problems } : { success: true, data: pack, derived, report,
    ...(panelDerived ? { panelDerived } : {}), ...(chromeDerived ? { chromeDerived } : {}) };
}

const coordinateAttributes = new Set(["viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "d", "points", "offset", "fx", "fy", "fr"]);
const allowedElements = new Set<string>(LOOK_PACK_SVG_ALLOWED_ELEMENTS);
const allowedAttributes = new Set<string>(LOOK_PACK_SVG_ALLOWED_ATTRIBUTES);
function roundedCoordinates(value: string): string {
  return value.replace(/-?(?:\d+\.\d+|\d+|\.\d+)(?:[eE][+-]?\d+)?/gu, token => {
    const number = Number(token);
    if (!Number.isFinite(number)) return token;
    const rounded = Math.round(number * 10) / 10;
    if (Object.is(rounded, -0)) return "0";
    const decimals = token.toLowerCase().split("e")[0]!.split(".")[1]?.length ?? 0;
    return decimals <= 1 && !/[eE]/u.test(token) ? token.replace(/^\./u, "0.").replace(/^-\./u, "-0.") : String(rounded);
  });
}
function xmlEscape(value: string) { return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;"); }
function xmlDecode(value: string): string | null {
  if (/&(?!amp;|quot;|apos;|lt;|gt;|#\d+;|#x[0-9a-fA-F]+;)/u.test(value)) return null;
  return value.replace(/&(amp|quot|apos|lt|gt);|&#(\d+);|&#x([0-9a-fA-F]+);/gu, (_all, named, decimal, hex) => {
    if (named) return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string, string>)[named]!;
    const scalar = Number.parseInt(decimal ?? hex, hex ? 16 : 10);
    return scalar <= 0x10ffff && !(scalar >= 0xd800 && scalar <= 0xdfff) ? String.fromCodePoint(scalar) : "\uFFFD";
  });
}
function findTagEnd(source: string, start: number): number {
  let quote = "";
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) { if (char === quote) quote = ""; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return index;
  }
  return -1;
}

export type LookPackSvgSanitizeResult =
  | { success: true; bytes: Uint8Array; sha256: string; width: number; height: number; pathCommands: number }
  | { success: false; detail: string };

/** Re-serialising SVG allowlist shared by producers and defensive consumers. */
export function sanitizeLookPackSvg(input: Uint8Array | string): LookPackSvgSanitizeResult {
  let source: string;
  try { source = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input); }
  catch { return { success: false, detail: "SVG is not UTF-8" }; }
  source = source.replace(/^\uFEFF/u, "");
  if (/<!DOCTYPE|<!ENTITY/iu.test(source)) return { success: false, detail: "DOCTYPE and ENTITY are forbidden" };
  const output: string[] = [];
  const stack: string[] = [];
  let metadataDepth = 0;
  let offset = 0;
  let rootWidth: number | null = null;
  let rootHeight: number | null = null;
  let rootViewBox: number[] | null = null;
  let pathCommands = 0;
  while (offset < source.length) {
    const opening = source.indexOf("<", offset);
    if (opening < 0) {
      const tail = source.slice(offset);
      if (metadataDepth === 0 && tail.trim() !== "") return { success: false, detail: "text is allowed only in title or desc" };
      break;
    }
    const text = source.slice(offset, opening);
    if (metadataDepth === 0 && text !== "") {
      const parent = stack.at(-1);
      if (parent === "title" || parent === "desc") output.push(xmlEscape(xmlDecode(text) ?? text));
      else if (text.trim() !== "") return { success: false, detail: "text is allowed only in title or desc" };
    }
    if (source.startsWith("<!--", opening)) {
      const end = source.indexOf("-->", opening + 4);
      if (end < 0) return { success: false, detail: "unterminated comment" };
      offset = end + 3; continue;
    }
    if (source.startsWith("<?", opening)) {
      const end = source.indexOf("?>", opening + 2);
      if (end < 0 || opening !== 0 || !/^<\?xml\s/iu.test(source.slice(opening, end + 2))) return { success: false, detail: "processing instructions are forbidden" };
      offset = end + 2; continue;
    }
    if (source.startsWith("<!", opening)) return { success: false, detail: "SVG declarations are forbidden" };
    const end = findTagEnd(source, opening);
    if (end < 0) return { success: false, detail: "unterminated SVG tag" };
    const raw = source.slice(opening + 1, end);
    const closing = raw.startsWith("/");
    const selfClosing = !closing && /\/\s*$/u.test(raw);
    const body = (closing ? raw.slice(1) : raw.replace(/\/\s*$/u, "")).trim();
    const nameMatch = /^([A-Za-z][A-Za-z0-9]*)/u.exec(body);
    if (!nameMatch) return { success: false, detail: "invalid SVG element" };
    const name = nameMatch[1]!;
    if (closing) {
      if (metadataDepth > 0) {
        metadataDepth -= 1;
      } else {
        if (stack.pop() !== name) return { success: false, detail: "mismatched SVG close tag" };
        output.push(`</${name}>`);
      }
      offset = end + 1; continue;
    }
    if (metadataDepth > 0 || name === "metadata") {
      if (!selfClosing) metadataDepth += 1;
      offset = end + 1; continue;
    }
    if (!allowedElements.has(name)) return { success: false, detail: `element ${name} is not allowed` };
    if (stack.length === 0 && name !== "svg") return { success: false, detail: "SVG root is required" };
    if (stack.length > 0 && name === "svg") return { success: false, detail: "nested SVG is not allowed" };
    let rest = body.slice(name.length);
    const attrs: Array<[string, string]> = [];
    const seen = new Set<string>();
    while (rest.trim() !== "") {
      rest = rest.trimStart();
      const attrMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(["'])/u.exec(rest);
      if (!attrMatch) return { success: false, detail: `invalid attribute on ${name}` };
      const attr = attrMatch[1]!;
      const quote = attrMatch[2]!;
      const valueStart = attrMatch[0]!.length;
      const valueEnd = rest.indexOf(quote, valueStart);
      if (valueEnd < 0) return { success: false, detail: `unterminated attribute ${attr}` };
      const encodedValue = rest.slice(valueStart, valueEnd);
      rest = rest.slice(valueEnd + 1);
      if (seen.has(attr)) return { success: false, detail: `duplicate attribute ${attr}` };
      seen.add(attr);
      if (attr.startsWith("xmlns:")) continue;
      if (/^on/iu.test(attr) || attr === "href" || attr === "xlink:href" || attr.includes(":")) return { success: false, detail: `attribute ${attr} is forbidden` };
      if (!allowedAttributes.has(attr)) return { success: false, detail: `attribute ${attr} is not allowed` };
      const decoded = xmlDecode(encodedValue);
      if (decoded === null || decoded.includes("<")) return { success: false, detail: `attribute ${attr} contains invalid XML` };
      if (attr === "xmlns" && (name !== "svg" || decoded !== "http://www.w3.org/2000/svg")) return { success: false, detail: "only the SVG namespace is allowed" };
      for (const match of decoded.matchAll(/url\(([^)]+)\)/giu)) {
        if (!/^#[A-Za-z_][A-Za-z0-9_.:-]*$/u.test(match[1]!.trim())) return { success: false, detail: "only local url(#id) references are allowed" };
      }
      const value = coordinateAttributes.has(attr) ? roundedCoordinates(decoded) : decoded;
      if (["opacity", "fill-opacity", "stroke-opacity", "stop-opacity"].includes(attr)
        && (!/^\d+(?:\.\d+)?$/u.test(value) || Number(value) < 0 || Number(value) > 1)) return { success: false, detail: `${attr} must be 0..1` };
      if (attr === "id" && !/^[A-Za-z_][A-Za-z0-9_.:-]*$/u.test(value)) return { success: false, detail: "invalid local id" };
      if (attr === "d") pathCommands += (value.match(/[AaCcHhLlMmQqSsTtVvZz]/gu) ?? []).length;
      if (name === "svg" && attr === "width" && /^\d+(?:\.\d+)?$/u.test(value)) rootWidth = Number(value);
      if (name === "svg" && attr === "height" && /^\d+(?:\.\d+)?$/u.test(value)) rootHeight = Number(value);
      if (name === "svg" && attr === "viewBox") {
        const parts = value.trim().split(/[ ,]+/u).map(Number);
        if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) rootViewBox = parts;
      }
      attrs.push([attr, value]);
    }
    output.push(`<${name}${attrs.map(([attr, value]) => ` ${attr}="${xmlEscape(value)}"`).join("")}${selfClosing ? "/>" : ">"}`);
    if (!selfClosing) stack.push(name);
    offset = end + 1;
  }
  if (metadataDepth !== 0 || stack.length !== 0 || output.length === 0) return { success: false, detail: "SVG tree is incomplete" };
  const width = rootWidth ?? rootViewBox?.[2] ?? 0;
  const height = rootHeight ?? rootViewBox?.[3] ?? 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > LOOK_PACK_LIMITS.rasterSide || height > LOOK_PACK_LIMITS.rasterSide) {
    return { success: false, detail: "SVG intrinsic size is invalid" };
  }
  const bytes = new TextEncoder().encode(output.join(""));
  if (bytes.byteLength > LOOK_PACK_LIMITS.vectorRawBytes || pathCommands > LOOK_PACK_LIMITS.vectorPathCommands) return { success: false, detail: "SVG exceeds a published limit" };
  return { success: true, bytes, sha256: bytesToHex(sha256(bytes)), width: Math.round(width), height: Math.round(height), pathCommands };
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function pickObject(raw: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]]));
}
function decodePublishedAsset(value: unknown) {
  const raw = objectValue(value);
  if (!raw || !Array.isArray(raw.variants)) return null;
  const variants = raw.variants.map(variant => {
    const item = objectValue(variant);
    return item ? pickObject(item, ["mime", "sha256", "bytes", "width", "height", "use"]) : variant;
  });
  const parsed = LookPackPublishedAssetRefSchema.safeParse({
    ...pickObject(raw, ["sha256", "kind", "width", "height"]), variants,
  });
  return parsed.success ? parsed.data : null;
}
function decodeChatTokens(value: unknown) {
  if (value === null) return null;
  const raw = objectValue(value);
  const colors = objectValue(raw?.colors);
  const radii = objectValue(raw?.radii);
  const fonts = objectValue(raw?.fonts);
  const composer = raw?.composer === null ? null : objectValue(raw?.composer);
  if (!raw || !colors || !radii || !fonts || (raw.composer !== null && !composer)) return null;
  const parsed = LookPackChatTokensSchema.safeParse({
    colors: pickObject(colors, ["foreground", "background", "owner_bubble", "app_bubble", "bubble_foreground", "border"]),
    radii: pickObject(radii, ["owner_bubble", "app_bubble", "composer"]),
    fonts: pickObject(fonts, ["ui", "body"]),
    composer: composer ? pickObject(composer, ["fill", "ink", "action", "action_ink"]) : null,
  });
  return parsed.success ? parsed.data : null;
}
function decodePublishedGround(value: unknown): LookPackPublishedGround | null {
  const raw = objectValue(value);
  if (!raw) return null;
  const base = z.object({ tone: z.enum(["dark", "light"]), base: Hex6Schema }).safeParse(pickObject(raw, ["tone", "base"]));
  if (!base.success) return null;
  if (!Array.isArray(raw.layers)) return { ...base.data, layers: [] };
  const layers = raw.layers.map(layer => {
    const entry = objectValue(layer);
    const asset = decodePublishedAsset(entry?.asset);
    return entry && asset ? layerSchema(LookPackPublishedAssetRefSchema).safeParse({
      ...pickObject(entry, ["fit", "tile_px", "position", "opacity"]), asset,
    }) : { success: false } as const;
  });
  return layers.every(layer => layer.success)
    ? { ...base.data, layers: layers.map(layer => layer.success ? layer.data : neverValue()) }
    : { ...base.data, layers: [] };
}
function neverValue(): never { throw new Error("unreachable"); }
function decodeBackground(value: unknown) {
  if (value === null) return null;
  const raw = objectValue(value);
  const light = decodePublishedGround(raw?.light);
  if (!raw || !light) return null;
  const dark = raw.dark === null || raw.dark === undefined ? null : decodePublishedGround(raw.dark);
  return raw.dark !== null && raw.dark !== undefined && !dark ? null : { light, dark };
}

function decodePanelAppearance(value: unknown): LookPackPublished["panel_appearance"] {
  const raw = objectValue(value);
  if (!raw) return undefined;
  const fallback = panelChoice.safeParse(raw.default);
  const entries = Object.entries(objectValue(raw.routes) ?? {});
  const valid = entries.length > LOOK_PACK_LIMITS.panelRoutes ? [] : entries.filter(
    (entry): entry is [string, z.infer<typeof panelChoice>] =>
      AppRouteIdSchema.safeParse(entry[0]).success && panelChoice.safeParse(entry[1]).success,
  );
  if (!fallback.success && !valid.length) return undefined;
  return {
    ...(fallback.success ? { default: fallback.data } : {}),
    ...(valid.length ? { routes: Object.fromEntries(valid) } : {}),
  };
}

/** Resolve a decoded app look synchronously. Null delegates to the existing artwork rules. */
export function resolveLookPanelAppearance(
  preference: LookPackPublished["panel_appearance"], routeId: string | null, outer: "light" | "dark",
): "light" | "dark" | null {
  const routes = preference?.routes;
  const choice = routes && routeId && Object.hasOwn(routes, routeId) ? routes[routeId] : preference?.default;
  return choice === "automatic" ? outer : choice ?? null;
}

/** Consumer decoder: strip unknown fields and degrade only the invalid component described by look-pack/1. */
export function decodeLookPack(value: unknown): LookPackPublished | null {
  const raw = objectValue(value);
  if (!raw || raw.profile !== LOOK_PACK_PROFILE) return null;
  const publisher = objectValue(raw.publisher);
  const accent = raw.accent === null ? null : objectValue(raw.accent);
  const identity = z.object({
    profile: z.literal(LOOK_PACK_PROFILE), pack_id: UUIDSchema, version: z.number().int().positive().max(2_147_483_647),
    digest: Sha256Schema,
    publisher: z.union([z.object({ kind: z.literal("app"), app_id: UUIDSchema }), z.object({ kind: z.literal("atum") })]),
    name: LookLocalizedCopySchema, accent: AccentSchema,
  }).safeParse({ ...pickObject(raw, ["profile", "pack_id", "version", "digest", "name", "accent"]),
    publisher: publisher ? pickObject(publisher, ["kind", "app_id"]) : raw.publisher,
    accent: accent ? pickObject(accent, ["light", "dark"]) : raw.accent });
  if (!identity.success) return null;
  let chat: LookPackPublished["chat"] = null;
  if (raw.chat !== null) {
    const chatRaw = objectValue(raw.chat);
    if (chatRaw) {
      // Omitted unless valid, so an absent, null, or malformed dark set never drops the rest of chat.
      const tokensDark = decodeChatTokens(chatRaw.tokens_dark);
      chat = { background: decodeBackground(chatRaw.background), tokens: decodeChatTokens(chatRaw.tokens),
        ...(tokensDark ? { tokens_dark: tokensDark } : {}) };
    }
  }
  let startCard: LookPackPublished["start_card"] = null;
  if (raw.start_card !== null) {
    const startRaw = objectValue(raw.start_card);
    if (startRaw) startCard = { band: startRaw.band === null ? null : decodePublishedGround(startRaw.band) };
  }
  const derivedRaw = objectValue(raw.derived);
  if (!derivedRaw) return null;
  const derived: LookPackPublished["derived"] = {};
  for (const appearance of ["light", "dark"] as const) {
    if (derivedRaw[appearance] !== undefined) {
      const item = objectValue(derivedRaw[appearance]);
      const parsed = LookPackDerivedGroundSchema.safeParse(item
        ? pickObject(item, ["worst", "ink", "ink_soft", "ink_muted", "ink_faint", "line", "scrim"])
        : derivedRaw[appearance]);
      if (!parsed.success) return null;
      derived[appearance] = parsed.data;
    }
  }
  const panel = raw.panel === undefined ? undefined : raw.panel === null ? null
    : LookPackPublishedWithoutDigestSchema.shape.panel.safeParse(raw.panel);
  if (panel && !panel.success) return null;
  const appearance = identity.data.publisher.kind === "app" ? decodePanelAppearance(raw.panel_appearance) : undefined;
  return { ...identity.data, chat, start_card: startCard, regions: {}, derived,
    ...(appearance ? { panel_appearance: appearance } : {}),
    ...(panel === undefined ? {} : { panel: panel === null ? null : panel.data }) };
}
