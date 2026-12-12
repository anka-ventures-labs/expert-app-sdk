import { z } from "zod";
import { utf16Max, utf16Min } from "./utf16.js";

/**
 * Bot API launch and link wire, moved unchanged from the private
 * `@atum/protocol` modules `app-launch.ts` (`atum.app-launch/1` envelope wire,
 * redeem request, route id, origin grammar) and `app-launch-v2.ts` (the
 * `atum.app-launch/2` panel wire and the Bot API redeem and link shapes).
 * Only the shapes the Bot API methods carry are here; the signed payload,
 * signing input and verifiers stay private until wire slice 2.
 */
export const APP_LAUNCH_PROFILE = "atum.app-launch/1" as const;
export const APP_LAUNCH_REDEEM_PROFILE = "atum.app-launch-redeem/1" as const;

const uuidSchema = z.string().uuid();
/**
 * One explicit origin grammar shared byte-for-byte with the pack validators:
 * lowercase ASCII DNS labels whose final label starts with a letter (so no
 * IPv4 dotted-decimal, hex, or octal spellings can pass as a host), an
 * optional non-default port in 1..65535 with no leading zero (ASCII digits
 * only; `[0-9]`, never `\d`, so no engine widens it to Unicode digits), and either no
 * path or a single trailing slash. Unicode/IDNA hosts, IP literals, userinfo,
 * default ports, query, and fragment are outside the grammar. The grammar is
 * decided by the pattern and the port rule alone; the WHATWG URL round-trip
 * below is a belt-and-braces check that can only reject.
 */
export const APP_LAUNCH_ORIGIN_PATTERN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?\/?$/u;

export function isCanonicalAppLaunchOrigin(value: string): boolean {
  if (value.length > 2_048) return false;
  const match = APP_LAUNCH_ORIGIN_PATTERN.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (port < 1 || port > 65_535 || port === 443) return false;
  }
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === "https:" && url.pathname === "/" && url.search === "" && url.hash === ""
    && (value === url.origin || value === `${url.origin}/`);
}

const httpsOriginSchema = z.string().refine(isCanonicalAppLaunchOrigin, "must be a canonical HTTPS origin");
const keyIdSchema = z.string().regex(/^[!-~]{1,128}$/u);

/** Stable, app-declared route identifier. Never a path, never a URL. */
export const AppRouteIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);

export const AppLaunchEnvelopeWireSchema = z.object({
  profile: z.literal(APP_LAUNCH_PROFILE),
  launch_id: uuidSchema,
  key_id: keyIdSchema,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
  payload_base64url: z.string().check(utf16Min(2)).check(utf16Max(5_462))
    .regex(/^[A-Za-z0-9_-]+$/u, "must be unpadded base64url"),
}).strict();

/** Opaque launch code: ≥256 bits of entropy, unpadded base64url, never a JWT. */
export const AppLaunchCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{43,86}$/u);

/** App server → platform. The app authenticates with its own credential. */
export const AppLaunchRedeemRequestSchema = z.object({
  profile: z.literal(APP_LAUNCH_REDEEM_PROFILE),
  code: AppLaunchCodeSchema,
  idempotency_key: uuidSchema,
}).strict();

export const APP_LAUNCH_V2_PROFILE = "atum.app-launch/2" as const;
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const BotApiLaunchSubjectSchema = z.object({
  kind: z.literal("bot_api"), bot_id: z.string().uuid(),
  user_id: z.number().int().positive().max(2 ** 52 - 1), binding_revision: revision,
}).strict();
export const AppLaunchV2WireSchema = AppLaunchEnvelopeWireSchema.extend({ profile: z.literal(APP_LAUNCH_V2_PROFILE) }).strict();
export const BotApiLaunchRedeemSchema = AppLaunchRedeemRequestSchema.extend({
  profile: z.literal("atum.app-launch-redeem/2"), app_version_id: z.string().uuid(),
  audience: httpsOriginSchema, route_id: AppRouteIdSchema.optional(),
}).strict();
export const BotApiLinkCompletionSchema = z.object({
  profile: z.literal("atum.bot-link-completion/1"), attempt_id: z.string().uuid(),
  app_version_id: z.string().uuid(), user_id: BotApiLaunchSubjectSchema.shape.user_id,
  expected_revision: revision, state: z.enum(["linked", "unlinked"]),
}).strict();
export const BotApiLinkReceiptSchema = BotApiLinkCompletionSchema.extend({
  bot_id: z.string().uuid(), binding_revision: revision,
}).strict();
