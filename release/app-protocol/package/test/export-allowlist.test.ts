import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, it } from "vitest";

import * as publicApi from "../src/index.js";

// The complete public surface of @atum-platform/app-protocol 0.4.0 (wire slice 2
// plus the additive `atum.app-submission/2` contract). Adding a
// name is a reviewed contract change; platform internals (ingress, webhook and
// outbound leases, credentials, media, rate limits, admin RPCs, Matrix event
// content, host, roster, official-account, private registration, database, or
// Shell modules) must never appear here.
const VALUES = [
  "APP_BOT_CHAT_CHIPS_PROFILE", "APP_CHIPS_NEGOTIATION_HEADER", "APP_CHIPS_NEGOTIATION_VALUE",
  "APP_CONFORMANCE_REPORT_PROFILE", "APP_GLYPH_ALIASES", "APP_GLYPH_APP_REVIEW_EXCLUDED",
  "APP_GLYPH_VOCABULARY_VERSION", "APP_INTAKE_DOMAIN_PROOF_PATH_PREFIX", "APP_INTAKE_ERROR_STATUS",
  "APP_INTAKE_ROUTES", "APP_LAUNCH_ISSUED_AT_SKEW_MS", "APP_LAUNCH_MAX_PAYLOAD_BYTES",
  "APP_LAUNCH_MAX_TTL_MS", "APP_LAUNCH_ORIGIN_PATTERN", "APP_LAUNCH_PROFILE",
  "APP_LAUNCH_REDEEM_PROFILE", "APP_LAUNCH_SIGNING_DOMAIN", "APP_LAUNCH_V2_PROFILE",
  "APP_LAUNCH_V2_SIGNING_DOMAIN", "APP_LIFECYCLE_PROFILE", "APP_LIFECYCLE_SIGNING_DOMAIN",
  "APP_LIFECYCLE_V2_PROFILE", "APP_LIFECYCLE_V2_SIGNING_DOMAIN", "APP_MANAGE_NEGOTIATION_HEADER",
  "APP_MANAGE_PROFILE", "APP_PANEL_GLYPHS", "APP_PANEL_NEGOTIATION_HEADER", "APP_PANEL_PROFILE",
  "APP_PUBLIC_URL_PATTERN", "APP_PUBLIC_URL_PATTERN_SOURCE", "APP_SUBMISSION_BUNDLE_V2_PATHS",
  "APP_SUBMISSION_BUNDLE_V2_PROFILE", "APP_SUBMISSION_PROFILE", "APP_SUBMISSION_V2_LIMITS",
  "APP_SUBMISSION_V2_MEMORY_CATEGORIES", "APP_SUBMISSION_V2_PROFILE", "AppAboutSchema",
  "AppChipLabelsSchema", "AppConformanceCheckResultSchema", "AppConformanceCheckStatusSchema",
  "AppConformanceReportSchema", "AppIconNameSchema", "AppIntakeBeginRequestSchema",
  "AppIntakeDecisionReasonSchema", "AppIntakeDecisionSchema", "AppIntakeEmptyRequestSchema",
  "AppIntakeErrorCodeSchema", "AppIntakeErrorSchema", "AppIntakeFileSchema",
  "AppIntakeFileStoredResponseSchema", "AppIntakeReviewRequestSchema",
  "AppIntakeSubmissionListResponseSchema", "AppIntakeSubmissionResponseSchema",
  "AppIntakeSubmissionSchema", "AppIntakeSubmissionStateSchema", "AppIntakeVerifyDomainRequestSchema",
  "AppIntakeVerifyDomainResponseSchema", "AppLaunchCodeSchema", "AppLaunchEnvelopePayloadSchema",
  "AppLaunchEnvelopeWireSchema", "AppLaunchRedeemErrorCodeSchema",
  "AppLaunchRedeemErrorResponseSchema", "AppLaunchRedeemRequestSchema", "AppLaunchSubjectSchema",
  "AppLaunchTargetSchema", "AppLaunchV2PayloadSchema", "AppLaunchV2WireSchema", "AppLocalPathSchema",
  "AppManageSchema", "AppPanelEmbedSchema", "AppPanelMessageSchema", "AppPanelSchema",
  "AppPublicUrlSchema", "AppRouteIdSchema", "AppRoutePlacementSchema", "AppRouteSessionSchema",
  "AppStarterChipActionSchema", "AppStarterChipSchema", "AppStarterChipsSchema",
  "AppSubmissionBundleV2FileRoleSchema", "AppSubmissionBundleV2FileSchema",
  "AppSubmissionBundleV2Schema", "AppSubmissionFileHashSchema", "AppSubmissionLaunchSchema",
  "AppSubmissionLookAssetSchema", "AppSubmissionLookSchema", "AppSubmissionSchema",
  "AppSubmissionV2Schema", "AppSurfaceDeclarationSchema", "AppSurfaceDeclarationShape",
  "AppSurfaceManageDeclarationSchema", "AppSurfaceRouteItemSchema", "BOT_API_CHIPS_DEFAULT_TTL_MS",
  "BOT_API_CHIPS_MAX_BYTES", "BOT_API_CHIPS_MAX_COUNT", "BOT_API_CHIPS_MAX_LABEL_UTF16",
  "BOT_API_CHIPS_MAX_TTL_MS", "BOT_API_CHIPS_SPEC_LEVEL", "BOT_API_IMAGE_MAX_BYTES",
  "BOT_API_IMAGE_MAX_PIXELS", "BOT_API_MAX_SAFE_ID", "BOT_API_PAIRWISE_ID_MAX",
  "BOT_API_REJECTION_REASONS", "BOT_API_REJECTION_RULES", "BOT_API_REJECTION_TABLE_VERSION",
  "BOT_API_RICH_FEATURE_HTML_FULL", "BOT_API_RICH_MAX_CARDS", "BOT_API_RICH_MAX_CARD_BUTTONS",
  "BOT_API_RICH_MAX_CARD_FIELDS", "BOT_API_SPEC_LEVEL", "BOT_API_SUPPORTED_METHODS", "BOT_API_VERSION",
  "BotApiAllowedUpdateKindSchema", "BotApiAllowedUpdatesSchema", "BotApiAtumSendMessageSchema",
  "BotApiAtumSendPhotoSchema", "BotApiBooleanResponseSchema", "BotApiCapabilitiesResponseSchema",
  "BotApiCapabilitiesResultSchema", "BotApiCardActionSchema", "BotApiCardBadgeSchema",
  "BotApiCardFieldSchema", "BotApiCardSchema", "BotApiChatIdSchema", "BotApiChatSchema",
  "BotApiChipRefreshSchema",
  "BotApiChipRefreshUpdateSchema",
  "BotApiReportBindingRequestSchema",
  "BotApiReportBindingResultSchema",
  "BotApiChipRefreshReasonSchema",
  "BotApiChipDismissSchema", "BotApiChipDismissUpdateSchema", "BotApiChipIconSchema",
  "BotApiChipIdSchema", "BotApiChipInstanceIdSchema", "BotApiChipLangSchema", "BotApiChipToneSchema",
  "BotApiDeleteWebhookRequestSchema", "BotApiEmptyRequestSchema", "BotApiErrorSchema",
  "BotApiFeatureNameSchema", "BotApiFileResponseSchema", "BotApiFileSchema",
  "BotApiGetFileRequestSchema", "BotApiGroupChatSchema", "BotApiIdempotencyKeySchema",
  "BotApiInlineKeyboardButtonSchema", "BotApiInlineKeyboardMarkupSchema", "BotApiLaunchRedeemSchema",
  "BotApiLaunchStatusSchema", "BotApiLaunchSubjectSchema", "BotApiLinkCompletionSchema",
  "BotApiLinkPreviewOptionsSchema", "BotApiLinkReceiptSchema", "BotApiMessageResponseSchema",
  "BotApiMessageSchema", "BotApiMessageUpdateSchema", "BotApiMethodRequestSchemas",
  "BotApiMethodResponseSchemas", "BotApiParseModeSchema", "BotApiPhotoSizeSchema",
  "BotApiPrivateChatIdSchema", "BotApiPrivateChatSchema", "BotApiRejectionReasonSchema",
  "BotApiReplyButtonSchema", "BotApiReplyMessageSchema", "BotApiReplyTargetSchema",
  "BotApiResponseParametersSchema", "BotApiRichBadgeToneSchema", "BotApiRichCardIdSchema",
  "BotApiRichInlineKeyboardMarkupSchema", "BotApiRichKeyboardButtonSchema", "BotApiRichLayoutSchema",
  "BotApiRouteButtonSchema", "BotApiRouteTargetSchema", "BotApiSendChatActionRequestSchema",
  "BotApiSendMessageRequestSchema", "BotApiSendPhotoRequestSchema", "BotApiSetChatChipInputSchema",
  "BotApiSetChatChipReplyInputSchema", "BotApiSetChatChipRouteInputSchema",
  "BotApiSetChatChipUrlInputSchema", "BotApiSetChatChipsRequestSchema",
  "BotApiSetChatChipsResponseSchema", "BotApiSetChatChipsResultSchema",
  "BotApiSetWebhookRequestSchema", "BotApiStartParamSchema", "BotApiSupportedMethodSchema",
  "BotApiUpdateSchema", "BotApiUrlButtonSchema", "BotApiUserResponseSchema", "BotApiUserSchema",
  "BotApiWebhookInfoResponseSchema", "BotApiWebhookInfoSchema", "ClaimRedeemedLifecycleEventSchema",
  "ClaimRedeemedLifecycleV2EventSchema", "IOS_COMMERCE_ROUTE_IDS", "JsonFrameScanner",
  "LOOK_PACK_LIMITS", "LOOK_PACK_NEGOTIATION_HEADER", "LOOK_PACK_NEGOTIATION_VALUE",
  "LOOK_PACK_PROFILE", "LOOK_PACK_REFUSAL_REASONS", "LOOK_PACK_SVG_ALLOWED_ATTRIBUTES",
  "LOOK_PACK_SVG_ALLOWED_ELEMENTS", "LifecycleEnvelopePayloadSchema",
  "LifecycleEnvelopeV2PayloadSchema", "LifecycleEnvelopeV2WireSchema", "LifecycleEnvelopeWireSchema",
  "LinkUnlinkedLifecycleV2EventSchema", "LookPackAssetVariantSchema", "LookPackChatTokensSchema",
  "LookPackDerivedGroundSchema", "LookPackFontSchema", "LookPackPublishedAssetRefSchema",
  "LookPackPublishedGroundSchema", "LookPackPublishedSchema", "LookPackRadiusSchema",
  "LookPackRefusalReasonSchema", "LookPackSubmissionAssetRefSchema", "LookPackSubmissionGroundSchema",
  "LookPackSubmissionSchema", "LookPanelAppearanceSchema", "appGlyphIssue", "appIntakeDomainProofPath",
  "appLaunchSigningInput", "appLaunchV2SigningInput", "appManageSchemaForRoutes",
  "appPanelSchemaForRoutes", "appSubmissionBundleV2ExpectedFiles", "appSubmissionBundleV2Id",
  "appSubmissionBundleV2Issues", "appSubmissionBundleV2ManifestText", "appSubmissionDigest",
  "appSubmissionV2Digest", "appSubmissionV2EndpointProfile", "appSubmissionV2FileText", "appSurfaceGlyphIssues",
  "botApiSuccessSchema", "chipFillGlyph", "classifyBotApiRejection", "decodeAppLaunchPayloadBytes",
  "decodeLookPack", "deriveLookGround", "hasIosCommerceSegment", "isAppPublicUrl",
  "isCanonicalAppLaunchOrigin", "isIosCommerceRoute", "isSafeButtonUrl", "lifecycleSigningInput",
  "lifecycleV2SigningInput", "lookContrastRatio", "lookPackCanonicalJson", "lookPackDigest",
  "lookPackDigestPreimage", "lookRelativeLuminance", "parseAppLaunchEnvelope",
  "parseAppLaunchV2Envelope", "parseLifecycleEnvelope", "parseLifecycleV2Envelope",
  "parsePreservedJsonFrame", "projectAppSurfaceRoutes", "resolveAppGlyph",
  "resolveAppSubmissionV2Endpoint", "resolveLookPanelAppearance", "richButtonUrlSchema",
  "sanitizeLookPackSvg", "singleLine", "supportsAppChatChips", "validateAppSurfaceDeclaration",
  "validateLookPackSubmission",
] as const;

const TYPES = [
  "AppAbout", "AppConformanceCheckResult", "AppConformanceCheckStatus", "AppConformanceReport",
  "AppGlyph", "AppIntakeBeginRequest", "AppIntakeError", "AppIntakeErrorCode", "AppIntakeFile",
  "AppIntakeReviewRequest", "AppIntakeSubmission", "AppIntakeSubmissionState",
  "AppLaunchEnvelopeExpectations", "AppLaunchEnvelopePayload", "AppLaunchEnvelopeWire",
  "AppLaunchV2EnvelopeExpectations", "AppLaunchV2Payload", "AppLaunchV2Wire", "AppManage", "AppPanel",
  "AppRouteDescriptor", "AppStarterChip", "AppSubmission", "AppSubmissionBundleV2",
  "AppSubmissionBundleV2File", "AppSubmissionBundleV2Issue", "AppSubmissionFileHash",
  "AppSubmissionLaunch", "AppSubmissionLook", "AppSubmissionV2", "AppSurfaceDeclaration",
  "AppSurfaceGlyphIssue", "AppSurfaceRouteItem", "BotApiAllowedUpdateKind", "BotApiAtumSendMessage",
  "BotApiAtumSendPhoto", "BotApiCapabilitiesResult", "BotApiChat", "BotApiChipIcon", "BotApiChipTone",
  "BotApiFile", "BotApiLinkPreviewOptions", "BotApiMessage", "BotApiParseMode", "BotApiRejectionMatch",
  "BotApiRejectionReason", "BotApiRejectionRule", "BotApiSetChatChipInput",
  "BotApiSetChatChipsRequest", "BotApiSetChatChipsResult", "BotApiSupportedMethod", "BotApiUpdate",
  "BotApiUser", "LifecycleEnvelopeExpectations", "LookPackAssetInput", "LookPackDerivedGround",
  "LookPackProblem", "LookPackPublished", "LookPackPublishedGround", "LookPackRefusalReason",
  "LookPackSubmission", "LookPackSvgSanitizeResult", "LookPackValidationOptions",
  "LookPackValidationResult", "ParsedAppLaunchEnvelope", "ParsedAppLaunchV2Envelope",
  "ParsedLifecycleEnvelope", "ParsedLifecycleV2Envelope",
] as const;

const INTERNAL = /Ingress|Lease|Outbound|Credential|Admin|RateLimit|Matrix|Internal|Host|Media|Operator|Health|Rpc|Forbidden|utf16|Roster|OfficialAccount|AppRegistration|Supabase/u;
const ALLOWED_EXTERNAL_IMPORTS = /^(?:zod|@noble\/hashes\/[a-z0-9/_-]+\.js)$/u;

function declaredExports(): string[] {
  const file = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const program = ts.createProgram([file], {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (!source) throw new Error("missing src/index.ts");
  return checker.getExportsOfModule(checker.getSymbolAtLocation(source)!).map((symbol) => symbol.name).sort();
}

function collectFiles(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

it("exports exactly the allow-listed runtime values", () => {
  expect(Object.keys(publicApi).sort()).toEqual([...VALUES].sort());
});

it("declares exactly the allow-listed values and types", () => {
  expect(declaredExports()).toEqual([...VALUES, ...TYPES].sort());
});

it("exports no platform-internal name", () => {
  expect([...VALUES, ...TYPES].filter((name) => INTERNAL.test(name))).toEqual([]);
});

it("exposes identical runtime exports in built ESM and CJS outputs", async () => {
  const distEsm = fileURLToPath(new URL("../dist/esm/index.js", import.meta.url));
  const distCjs = fileURLToPath(new URL("../dist/cjs/index.js", import.meta.url));
  if (!existsSync(distEsm) || !existsSync(distCjs)) {
    throw new Error("built dist/esm and dist/cjs outputs are required");
  }
  const esm = await import(distEsm) as Record<string, unknown>;
  const require = createRequire(import.meta.url);
  const cjs = require(distCjs) as Record<string, unknown>;
  expect(Object.keys(esm).sort()).toEqual([...VALUES].sort());
  expect(Object.keys(cjs).sort()).toEqual([...VALUES].sort());
});

it("walks built ESM, CJS, and .d.ts import graphs and forbids private or platform dependencies", () => {
  const distDir = fileURLToPath(new URL("../dist", import.meta.url));
  const files = collectFiles(distDir).filter((file) => /\.(?:js|d\.ts)$/u.test(file));
  expect(files.length).toBeGreaterThan(0);
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/gu;
  const badSpecifiers: Array<{ file: string; specifier: string }> = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2]!;
      if (specifier.startsWith("./")) continue;
      if (!ALLOWED_EXTERNAL_IMPORTS.test(specifier)) {
        badSpecifiers.push({ file, specifier });
      }
    }
  }
  expect(badSpecifiers).toEqual([]);
});

it("resolves every declared package.json export subpath on disk", () => {
  const pkgRoot = fileURLToPath(new URL("../", import.meta.url));
  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
    exports: Record<string, string | Record<string, string | Record<string, string>>>;
  };
  const targets: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") targets.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(pkg.exports);
  for (const target of targets) {
    expect(existsSync(join(pkgRoot, target)), target).toBe(true);
  }
});
