import { z } from "zod";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import { utf16Max } from "./utf16.js";

/**
 * `atum.bot-api/1.2` additive rich presentation: the app-facing request shapes
 * (buttons, cards, `atum` send options, link preview options), moved unchanged
 * from the private `@atum/protocol` `bot-api-rich.ts`. The Matrix sibling block,
 * its hydration and the client render model stay private.
 *
 * Strictly app-agnostic: zero catalog slugs, app names, or per-app schemas.
 */
export const BOT_API_SPEC_LEVEL = "atum.bot-api/1.2" as const;

export const BOT_API_RICH_MAX_CARDS = 6;
export const BOT_API_RICH_MAX_CARD_FIELDS = 6;
export const BOT_API_RICH_MAX_CARD_BUTTONS = 3;
/**
 * Rich-block `requires` feature (and `getCapabilities` feature) for formatted
 * text that uses any Matrix HTML outside the frozen Telegram subset. Readers
 * without it discard the rich block (R3) and fall back to v1 rendering.
 */
export const BOT_API_RICH_FEATURE_HTML_FULL = "html_full" as const;

const isValidUnicode = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(++i);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

const hasControlChar = (value: string): boolean => /[\u0000-\u001f\u007f]/u.test(value);

export const singleLine = (maxUtf16: number) =>
  z.string()
    .min(1)
    .check(utf16Max(maxUtf16))
    .refine(isValidUnicode, "invalid unicode")
    .refine((value) => !hasControlChar(value), "control characters not allowed");

export const isSafeButtonUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
};

export const richButtonUrlSchema = z.string().url().refine(isSafeButtonUrl, "must be https URL without credentials");

export const BotApiStartParamSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
export const BotApiRichCardIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
export const BotApiRichBadgeToneSchema = z.enum(["neutral", "positive", "warning", "critical"]);
export const BotApiRichLayoutSchema = z.enum(["stack", "carousel"]);

// --- Public Bot API request schemas (1.2 additive) --------------------------

export const BotApiRouteTargetSchema = z.strictObject({
  route_id: AppRouteIdSchema,
  start_param: BotApiStartParamSchema.optional(),
});

export const BotApiReplyTargetSchema = z.strictObject({
  text: singleLine(256).optional(),
});

export const BotApiUrlButtonSchema = z.strictObject({
  text: z.string().min(1).check(utf16Max(64)),
  url: richButtonUrlSchema,
});

export const BotApiRouteButtonSchema = z.strictObject({
  text: singleLine(64),
  url: richButtonUrlSchema,
  atum_route: BotApiRouteTargetSchema,
});

export const BotApiReplyButtonSchema = z.strictObject({
  text: singleLine(64),
  atum_reply: BotApiReplyTargetSchema,
});

export const BotApiRichKeyboardButtonSchema = z.union([
  BotApiRouteButtonSchema,
  BotApiReplyButtonSchema,
  BotApiUrlButtonSchema,
]);

export const BotApiRichInlineKeyboardMarkupSchema = z.strictObject({
  inline_keyboard: z.array(z.array(BotApiRichKeyboardButtonSchema).min(1).max(4)).min(1).max(8),
});

export const BotApiCardActionSchema = z.union([
  z.strictObject({
    url: richButtonUrlSchema,
    atum_route: BotApiRouteTargetSchema,
  }),
  z.strictObject({
    url: richButtonUrlSchema,
  }),
]);

export const BotApiCardFieldSchema = z.strictObject({
  label: singleLine(40),
  value: singleLine(120),
});

export const BotApiCardBadgeSchema = z.strictObject({
  text: singleLine(24),
  tone: BotApiRichBadgeToneSchema.default("neutral"),
});

/**
 * Lean generic card primitive for launch (text, fields, badge, footer, action,
 * buttons). Multi-image synchronous card fetching is intentionally deferred to
 * avoid serverless timeout/sweeper hazards; single visuals continue to use `sendPhoto`.
 */
export const BotApiCardSchema = z.strictObject({
  id: BotApiRichCardIdSchema.optional(),
  eyebrow: singleLine(40).optional(),
  title: singleLine(120),
  subtitle: singleLine(240).optional(),
  fields: z.array(BotApiCardFieldSchema).min(1).max(BOT_API_RICH_MAX_CARD_FIELDS).optional(),
  badge: BotApiCardBadgeSchema.optional(),
  footer: singleLine(120).optional(),
  action: BotApiCardActionSchema.optional(),
  buttons: z.array(BotApiRichKeyboardButtonSchema).min(1).max(BOT_API_RICH_MAX_CARD_BUTTONS).optional(),
});

export const BotApiAtumSendMessageSchema = z.strictObject({
  cards: z.array(BotApiCardSchema).min(1).max(BOT_API_RICH_MAX_CARDS).optional(),
  layout: BotApiRichLayoutSchema.optional(),
  push_preview: singleLine(160).optional(),
}).superRefine((value, ctx) => {
  if (value.layout !== undefined && (!value.cards || value.cards.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["layout"], message: "layout requires cards" });
  }
  const seen = new Set<string>();
  for (const [index, card] of (value.cards ?? []).entries()) {
    if (!card.id) continue;
    if (seen.has(card.id)) {
      ctx.addIssue({ code: "custom", path: ["cards", index, "id"], message: "duplicate card id" });
    }
    seen.add(card.id);
  }
});

export const BotApiAtumSendPhotoSchema = z.strictObject({
  push_preview: singleLine(160).optional(),
});

export const BotApiLinkPreviewOptionsSchema = z.strictObject({
  is_disabled: z.boolean().optional(),
  url: richButtonUrlSchema.optional(),
  prefer_small_media: z.boolean().optional(),
  prefer_large_media: z.boolean().optional(),
  show_above_text: z.boolean().optional(),
});

export type BotApiAtumSendMessage = z.infer<typeof BotApiAtumSendMessageSchema>;
export type BotApiAtumSendPhoto = z.infer<typeof BotApiAtumSendPhotoSchema>;
export type BotApiLinkPreviewOptions = z.infer<typeof BotApiLinkPreviewOptionsSchema>;
