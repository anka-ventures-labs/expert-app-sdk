import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, it } from "vitest";

import * as publicApi from "../src/index.js";

// The complete public surface of @atum-platform/app-protocol. Adding a name is a
// reviewed contract change; platform internals (ingress, webhook and outbound
// leases, credentials, media, rate limits, admin RPCs, Matrix event content)
// must never appear here.
const VALUES = [
  "APP_BOT_CHAT_CHIPS_PROFILE", "APP_CHIPS_NEGOTIATION_HEADER", "APP_CHIPS_NEGOTIATION_VALUE",
  "APP_GLYPH_ALIASES", "APP_GLYPH_APP_REVIEW_EXCLUDED", "APP_GLYPH_VOCABULARY_VERSION",
  "APP_LAUNCH_ORIGIN_PATTERN", "APP_LAUNCH_PROFILE", "APP_LAUNCH_REDEEM_PROFILE", "APP_LAUNCH_V2_PROFILE",
  "APP_PANEL_GLYPHS", "AppLaunchCodeSchema", "AppLaunchEnvelopeWireSchema", "AppLaunchRedeemRequestSchema",
  "AppLaunchV2WireSchema", "AppRouteIdSchema", "BOT_API_CHIPS_DEFAULT_TTL_MS", "BOT_API_CHIPS_MAX_BYTES",
  "BOT_API_CHIPS_MAX_COUNT", "BOT_API_CHIPS_MAX_LABEL_UTF16", "BOT_API_CHIPS_MAX_TTL_MS",
  "BOT_API_CHIPS_SPEC_LEVEL", "BOT_API_IMAGE_MAX_BYTES", "BOT_API_IMAGE_MAX_PIXELS", "BOT_API_MAX_SAFE_ID",
  "BOT_API_PAIRWISE_ID_MAX", "BOT_API_REJECTION_REASONS", "BOT_API_REJECTION_RULES",
  "BOT_API_REJECTION_TABLE_VERSION", "BOT_API_RICH_FEATURE_HTML_FULL", "BOT_API_RICH_MAX_CARDS",
  "BOT_API_RICH_MAX_CARD_BUTTONS", "BOT_API_RICH_MAX_CARD_FIELDS", "BOT_API_SPEC_LEVEL",
  "BOT_API_SUPPORTED_METHODS", "BOT_API_VERSION", "BotApiAllowedUpdateKindSchema",
  "BotApiAllowedUpdatesSchema", "BotApiAtumSendMessageSchema", "BotApiAtumSendPhotoSchema",
  "BotApiBooleanResponseSchema", "BotApiCapabilitiesResponseSchema", "BotApiCapabilitiesResultSchema",
  "BotApiCardActionSchema", "BotApiCardBadgeSchema", "BotApiCardFieldSchema", "BotApiCardSchema",
  "BotApiChatIdSchema", "BotApiChatSchema", "BotApiChipDismissSchema", "BotApiChipDismissUpdateSchema",
  "BotApiChipIconSchema", "BotApiChipIdSchema", "BotApiChipInstanceIdSchema", "BotApiChipLangSchema",
  "BotApiChipToneSchema", "BotApiDeleteWebhookRequestSchema", "BotApiEmptyRequestSchema", "BotApiErrorSchema",
  "BotApiFeatureNameSchema", "BotApiFileResponseSchema", "BotApiFileSchema", "BotApiGetFileRequestSchema",
  "BotApiGroupChatSchema", "BotApiIdempotencyKeySchema", "BotApiInlineKeyboardButtonSchema",
  "BotApiInlineKeyboardMarkupSchema", "BotApiLaunchRedeemSchema", "BotApiLaunchSubjectSchema",
  "BotApiLinkCompletionSchema", "BotApiLinkPreviewOptionsSchema", "BotApiLinkReceiptSchema",
  "BotApiMessageResponseSchema", "BotApiMessageSchema", "BotApiMessageUpdateSchema",
  "BotApiMethodRequestSchemas", "BotApiMethodResponseSchemas", "BotApiParseModeSchema",
  "BotApiPhotoSizeSchema", "BotApiPrivateChatIdSchema", "BotApiPrivateChatSchema",
  "BotApiRejectionReasonSchema", "BotApiReplyButtonSchema", "BotApiReplyMessageSchema",
  "BotApiReplyTargetSchema", "BotApiResponseParametersSchema", "BotApiRichBadgeToneSchema",
  "BotApiRichCardIdSchema", "BotApiRichInlineKeyboardMarkupSchema", "BotApiRichKeyboardButtonSchema",
  "BotApiRichLayoutSchema", "BotApiRouteButtonSchema", "BotApiRouteTargetSchema",
  "BotApiSendChatActionRequestSchema", "BotApiSendMessageRequestSchema", "BotApiSendPhotoRequestSchema",
  "BotApiSetChatChipInputSchema", "BotApiSetChatChipReplyInputSchema", "BotApiSetChatChipRouteInputSchema",
  "BotApiSetChatChipUrlInputSchema", "BotApiSetChatChipsRequestSchema", "BotApiSetChatChipsResponseSchema",
  "BotApiSetChatChipsResultSchema", "BotApiSetWebhookRequestSchema", "BotApiStartParamSchema",
  "BotApiSupportedMethodSchema", "BotApiUpdateSchema", "BotApiUrlButtonSchema", "BotApiUserResponseSchema",
  "BotApiUserSchema", "BotApiWebhookInfoResponseSchema", "BotApiWebhookInfoSchema", "appGlyphIssue",
  "botApiSuccessSchema", "chipFillGlyph", "classifyBotApiRejection", "isCanonicalAppLaunchOrigin",
  "isSafeButtonUrl", "resolveAppGlyph", "richButtonUrlSchema", "singleLine", "supportsAppChatChips",
] as const;
const TYPES = [
  "AppGlyph", "BotApiAllowedUpdateKind", "BotApiAtumSendMessage", "BotApiAtumSendPhoto",
  "BotApiCapabilitiesResult", "BotApiChat", "BotApiChipIcon", "BotApiChipTone", "BotApiFile",
  "BotApiLinkPreviewOptions", "BotApiMessage", "BotApiParseMode", "BotApiRejectionMatch",
  "BotApiRejectionReason", "BotApiRejectionRule", "BotApiSetChatChipInput", "BotApiSetChatChipsRequest",
  "BotApiSetChatChipsResult", "BotApiSupportedMethod", "BotApiUpdate", "BotApiUser",
] as const;
const INTERNAL = /Ingress|Lease|Outbound|Credential|Admin|RateLimit|Matrix|Internal|Host|Media|Operator|Health|Rpc|Forbidden|utf16/u;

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

it("exports exactly the allow-listed runtime values", () => {
  expect(Object.keys(publicApi).sort()).toEqual([...VALUES].sort());
});

it("declares exactly the allow-listed values and types", () => {
  expect(declaredExports()).toEqual([...VALUES, ...TYPES].sort());
});

it("exports no platform-internal name", () => {
  expect([...VALUES, ...TYPES].filter((name) => INTERNAL.test(name))).toEqual([]);
});
