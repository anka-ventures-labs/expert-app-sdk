import { z } from "zod";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import { APP_PANEL_GLYPHS } from "./app-panel-glyphs.js";
import {
  BotApiReplyTargetSchema,
  BotApiRouteTargetSchema,
  richButtonUrlSchema,
  singleLine,
} from "./bot-api-rich.js";

/**
 * `atum.bot-api/1.3` plug-and-play App Bot composer nudge chips contract.
 *
 * Authority lives in authenticated, revisioned Shell state (never plaintext
 * Matrix room state and never client `m.room.power_levels` mutations).
 * Strictly app-agnostic: zero app slugs, app names, or per-app schemas.
 */
export const BOT_API_CHIPS_SPEC_LEVEL = "atum.bot-api/1.3" as const;
export const APP_CHIPS_NEGOTIATION_HEADER = "Atum-App-Chips-Profile" as const;
export const APP_CHIPS_NEGOTIATION_VALUE = "atum.chat-chips/1" as const;
export const APP_BOT_CHAT_CHIPS_PROFILE = "atum.chat-chips/1" as const;

export const BOT_API_CHIPS_MAX_COUNT = 4;
export const BOT_API_CHIPS_MAX_LABEL_UTF16 = 40;
export const BOT_API_CHIPS_MAX_BYTES = 4 * 1024;
export const BOT_API_CHIPS_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const BOT_API_CHIPS_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function supportsAppChatChips(header: string | null | undefined): boolean {
  return header === APP_CHIPS_NEGOTIATION_VALUE;
}

const BOT_API_PAIRWISE_ID_MAX_LOCAL = 2 ** 52 - 1;
const positiveSafeInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonNegativeSafeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const privatePersonId = z.number().int().positive().max(BOT_API_PAIRWISE_ID_MAX_LOCAL);
const privateDecimalChatId = z.string().regex(/^[1-9][0-9]{0,15}$/u).transform((value, ctx) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > BOT_API_PAIRWISE_ID_MAX_LOCAL) {
    ctx.addIssue({ code: "custom", message: "private chat_id out of range" });
    return z.NEVER;
  }
  return parsed;
});

export const BotApiPrivateChatIdSchema = z.union([privatePersonId, privateDecimalChatId]);
export const BotApiChipIdSchema = z.string().regex(/^[A-Za-z0-9_:.~-]{1,64}$/u);
export const BotApiChipInstanceIdSchema = z.string().regex(/^chip_[A-Za-z0-9_-]{16,96}$/u);
export const BotApiChipToneSchema = z.enum(["neutral", "accent", "subtle"]);
export const BotApiChipIconSchema = z.enum(APP_PANEL_GLYPHS);
/**
 * `atum.bot-api/1.5` input-only chip language: a lowercase BCP-47 primary
 * language subtag (`vi`, `en`, ...). It selects which operator-reviewed label a
 * reviewed route chip shows and is never echoed to clients.
 */
export const BotApiChipLangSchema = z.string().regex(/^[a-z]{2,3}$/u);
export const BotApiAllowedUpdateKindSchema = z.enum(["message", "chip_dismiss", "chip_refresh"]);
export const BotApiChipRefreshReasonSchema = z.enum(["expired", "empty", "never_set"]);
/**
 * `getCapabilities` feature names. `html_full` (wider Matrix HTML subset in
 * `parse_mode: "HTML"`) and `link_preview_default` (Telegram first-link
 * preview default) are advertised only while their Shell flags are on.
 */
export const BotApiFeatureNameSchema = z.enum(["rich", "chat_chips", "html_full", "link_preview_default", "chip_refresh"]);

/**
 * Explicit webhook update subscription.
 * Always includes message. Optional kinds follow enum order.
 */
export const BotApiAllowedUpdatesSchema = z
  .array(BotApiAllowedUpdateKindSchema)
  .min(1)
  .max(3)
  .superRefine((values, ctx) => {
    if (new Set(values).size !== values.length) {
      ctx.addIssue({ code: "custom", message: "allowed_updates must be unique" });
    }
    if (!values.includes("message")) {
      ctx.addIssue({ code: "custom", message: "allowed_updates must include message" });
    }
  })
  .transform((values): ["message"] | ["message", "chip_dismiss"] | ["message", "chip_refresh"]
    | ["message", "chip_dismiss", "chip_refresh"] => {
    if (values.includes("chip_refresh")) {
      return values.includes("chip_dismiss") ? ["message", "chip_dismiss", "chip_refresh"] : ["message", "chip_refresh"];
    }
    return values.includes("chip_dismiss") ? ["message", "chip_dismiss"] : ["message"];
  });

const chipInputBase = {
  id: BotApiChipIdSchema,
  text: singleLine(BOT_API_CHIPS_MAX_LABEL_UTF16),
  tone: BotApiChipToneSchema.optional(),
  icon: BotApiChipIconSchema.optional(),
  expires_at: positiveSafeInt.optional(),
  dismissible: z.boolean().optional(),
  lang: BotApiChipLangSchema.optional(),
};

export const BotApiSetChatChipReplyInputSchema = z.strictObject({
  ...chipInputBase,
  atum_reply: BotApiReplyTargetSchema,
  /**
   * `atum.bot-api/1.5` icon-only reference: the declared item (route, or
   * starter chip id) whose reviewed icon this reply chip inherits when it omits
   * `icon`. It never makes the chip a route chip and is never echoed. Chip-id
   * shaped, so both route ids and starter chip ids (`daily.box`) resolve.
   */
  route_id: BotApiChipIdSchema.optional(),
});

export const BotApiSetChatChipRouteInputSchema = z.strictObject({
  ...chipInputBase,
  url: richButtonUrlSchema,
  atum_route: BotApiRouteTargetSchema,
});

export const BotApiSetChatChipUrlInputSchema = z.strictObject({
  ...chipInputBase,
  url: richButtonUrlSchema,
});

export const BotApiSetChatChipInputSchema = z.union([
  BotApiSetChatChipRouteInputSchema,
  BotApiSetChatChipReplyInputSchema,
  BotApiSetChatChipUrlInputSchema,
]);

export const BotApiSetChatChipsRequestSchema = z
  .strictObject({
    chat_id: BotApiPrivateChatIdSchema,
    expected_revision: nonNegativeSafeInt.optional(),
    expected_binding_revision: nonNegativeSafeInt.optional(),
    chips: z.array(BotApiSetChatChipInputSchema).max(BOT_API_CHIPS_MAX_COUNT),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.chips.forEach((chip, index) => {
      if (seen.has(chip.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["chips", index, "id"],
          message: "chip ids must be unique",
        });
      }
      seen.add(chip.id);
    });
  });

export const BotApiSetChatChipsResultSchema = z.strictObject({
  revision: nonNegativeSafeInt,
  unchanged: z.boolean(),
});

export const BotApiCapabilitiesResultSchema = z.strictObject({
  spec_level: z.enum(["atum.bot-api/1.1", "atum.bot-api/1.2", "atum.bot-api/1.3"]),
  features: z.array(BotApiFeatureNameSchema).max(8),
});

// --- Static Negotiated `starter_chips` Schema -------------------------------

const localizedStarterLabelSchema = z.strictObject({
  vi: singleLine(BOT_API_CHIPS_MAX_LABEL_UTF16),
  en: singleLine(BOT_API_CHIPS_MAX_LABEL_UTF16),
});

const localizedStarterReplyTextSchema = z.strictObject({
  vi: singleLine(256),
  en: singleLine(256),
});

export const AppStarterChipActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("reply"),
    text: localizedStarterReplyTextSchema,
  }),
  z.strictObject({
    kind: z.literal("route"),
    route_id: AppRouteIdSchema,
  }),
]);

export const AppStarterChipSchema = z.strictObject({
  id: BotApiChipIdSchema,
  label: localizedStarterLabelSchema,
  tone: BotApiChipToneSchema.optional(),
  icon: BotApiChipIconSchema.optional(),
  action: AppStarterChipActionSchema,
});

export const AppStarterChipsSchema = z
  .array(AppStarterChipSchema)
  .min(1)
  .max(BOT_API_CHIPS_MAX_COUNT)
  .superRefine((chips, ctx) => {
    const seen = new Set<string>();
    chips.forEach((chip, index) => {
      if (seen.has(chip.id)) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: "starter chip ids must be unique" });
      }
      seen.add(chip.id);
    });
  });

export type BotApiAllowedUpdateKind = z.infer<typeof BotApiAllowedUpdateKindSchema>;
export type BotApiChipTone = z.infer<typeof BotApiChipToneSchema>;
export type BotApiChipIcon = z.infer<typeof BotApiChipIconSchema>;
export type BotApiSetChatChipInput = z.infer<typeof BotApiSetChatChipInputSchema>;
export type BotApiSetChatChipsRequest = z.infer<typeof BotApiSetChatChipsRequestSchema>;
export type BotApiSetChatChipsResult = z.infer<typeof BotApiSetChatChipsResultSchema>;
export type BotApiCapabilitiesResult = z.infer<typeof BotApiCapabilitiesResultSchema>;
export type AppStarterChip = z.infer<typeof AppStarterChipSchema>;
