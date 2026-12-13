import { z } from "zod";
import {
  APP_LAUNCH_ISSUED_AT_SKEW_MS,
  APP_LAUNCH_MAX_TTL_MS,
  AppLaunchEnvelopePayloadSchema,
  decodeAppLaunchPayloadBytes,
  type AppLaunchEnvelopeExpectations,
} from "./app-launch.js";
import {
  APP_LAUNCH_V2_PROFILE,
  AppLaunchV2WireSchema,
  AppRouteIdSchema,
  BotApiLaunchSubjectSchema,
} from "./app-launch-wire.js";
import { parsePreservedJsonFrame } from "./preserved-json.js";

export const APP_LAUNCH_V2_SIGNING_DOMAIN = "atum.app-launch.v2\0" as const;

export const AppPanelEmbedSchema = z.object({ profile: z.literal("atum.panel/1"), chrome: z.literal("host") }).strict();
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const AppLaunchV2PayloadSchema = AppLaunchEnvelopePayloadSchema.extend({
  profile: z.literal(APP_LAUNCH_V2_PROFILE),
  subject: BotApiLaunchSubjectSchema,
  surface: z.literal("panel"),
  embed: AppPanelEmbedSchema.nullable(),
}).strict();

export const BotApiLaunchStatusSchema = z.object({
  profile: z.literal("atum.bot-panel-status/1"),
  attempt_id: z.string().uuid(),
  state: z.enum(["pending", "linked", "unlinked", "expired"]),
  binding_revision: revision,
}).strict();

export function appLaunchV2SigningInput(payload: Uint8Array | string): Uint8Array {
  const domain = new TextEncoder().encode(APP_LAUNCH_V2_SIGNING_DOMAIN);
  const bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const result = new Uint8Array(domain.length + bytes.length);
  result.set(domain);
  result.set(bytes, domain.length);
  return result;
}

export type AppLaunchV2Payload = z.infer<typeof AppLaunchV2PayloadSchema>;
export type AppLaunchV2Wire = z.infer<typeof AppLaunchV2WireSchema>;
export type ParsedAppLaunchV2Envelope = AppLaunchV2Wire & {
  payload: AppLaunchV2Payload;
  payload_utf8: string;
};
export type AppLaunchV2EnvelopeExpectations = AppLaunchEnvelopeExpectations & { botId: string };

/**
 * Verify exact v2 signed bytes before parsing or projecting any payload content.
 * Replay protection and `authorizeLaunch` confirmation remain the app's boundary.
 */
export function parseAppLaunchV2Envelope(
  input: unknown,
  expected: AppLaunchV2EnvelopeExpectations,
): ParsedAppLaunchV2Envelope {
  const wire = AppLaunchV2WireSchema.parse(input);
  const bytes = decodeAppLaunchPayloadBytes(wire.payload_base64url);
  if (!expected.verify(appLaunchV2SigningInput(bytes), wire.signature, wire.key_id)) {
    throw new Error("app launch signature verification failed");
  }
  const payload = AppLaunchV2PayloadSchema.parse(parsePreservedJsonFrame(bytes));
  if (wire.launch_id !== payload.launch.launch_id || wire.key_id !== payload.key_id
    || payload.issuer !== expected.issuer || payload.audience !== expected.audience
    || payload.app_id !== expected.appId || payload.app_version_id !== expected.appVersionId
    || payload.launch.route_id !== expected.routeId || payload.subject.bot_id !== expected.botId) {
    throw new Error("app launch binding failed");
  }
  const now = expected.now.getTime();
  const issued = Date.parse(payload.issued_at);
  const expires = Date.parse(payload.expires_at);
  if (!Number.isFinite(now) || issued > now + APP_LAUNCH_ISSUED_AT_SKEW_MS || expires <= now
    || expires <= issued || expires - issued > APP_LAUNCH_MAX_TTL_MS) {
    throw new Error("app launch TTL invalid");
  }
  return { ...wire, payload, payload_utf8: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
}

/** Cosmetic relay only; bind nonce, origin, source and guest generation in main. */
export const AppPanelMessageSchema = z.discriminatedUnion("type", [
  z.object({ profile: z.literal("atum.panel/1"), type: z.literal("ready"), nonce: z.string().uuid() }).strict(),
  z.object({
    profile: z.literal("atum.panel/1"),
    type: z.literal("host-context"),
    nonce: z.string().uuid(),
    surface: z.literal("panel"),
    route_id: AppRouteIdSchema,
    chrome: z.literal("host"),
  }).strict(),
  z.object({ profile: z.literal("atum.panel/1"), type: z.literal("ack"), nonce: z.string().uuid() }).strict(),
]);
