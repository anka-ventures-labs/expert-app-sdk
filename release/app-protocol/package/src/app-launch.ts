import { z } from "zod";
import {
  APP_LAUNCH_PROFILE,
  AppLaunchEnvelopeWireSchema,
  AppRouteIdSchema,
  isCanonicalAppLaunchOrigin,
} from "./app-launch-wire.js";
import { parsePreservedJsonFrame } from "./preserved-json.js";

/**
 * `atum.app-launch/1` — signed app session bootstrap verifier and schemas.
 *
 * Signing mirrors `atum.app-lifecycle/2`: Ed25519 over a distinct ASCII
 * domain followed by the exact platform-authored UTF-8 payload bytes.
 * Verification precedes any JSON scan, parse, projection, or logging. The
 * launch key ring is separate from the lifecycle ring; a lifecycle key must
 * never verify a launch envelope and vice versa.
 */
export const APP_LAUNCH_SIGNING_DOMAIN = "atum.app-launch.v1\0" as const;

/** Hard upper bound on an envelope's validity window. */
export const APP_LAUNCH_MAX_TTL_MS = 60_000;
/** Tolerated clock skew for `issued_at` in the future. */
export const APP_LAUNCH_ISSUED_AT_SKEW_MS = 120_000;
/** Decoded signed payload byte bounds. */
export const APP_LAUNCH_MAX_PAYLOAD_BYTES = 4_096;

const uuidSchema = z.string().uuid();
const utcMillisSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine((value) => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
  }, "must be a valid UTC millisecond timestamp");

const httpsOriginSchema = z.string().refine(isCanonicalAppLaunchOrigin, "must be a canonical HTTPS origin");
const keyIdSchema = z.string().regex(/^[!-~]{1,128}$/u);
const pairwiseSubjectSchema = z.string().regex(/^ps_[A-Za-z0-9_-]{43}$/u);
const linkEpochSchema = z.number().int().min(1).max(2_147_483_647);

/**
 * Who the app is being asked to admit. `linked` carries the monotonic link
 * epoch from the lifecycle contract so an app can refuse a launch that
 * predates its last applied unlink. `shadow` is a just-in-time installation
 * with no account link; the app finds or creates its local shadow account
 * keyed by `(issuer, pairwise_subject)`.
 */
export const AppLaunchSubjectSchema = z.discriminatedUnion("link_state", [
  z.object({
    link_state: z.literal("linked"),
    pairwise_subject: pairwiseSubjectSchema,
    installation_id: uuidSchema,
    link_epoch: linkEpochSchema,
  }).strict(),
  z.object({
    link_state: z.literal("shadow"),
    pairwise_subject: pairwiseSubjectSchema,
    installation_id: uuidSchema,
  }).strict(),
]);

export const AppLaunchTargetSchema = z.object({
  launch_id: uuidSchema,
  route_id: AppRouteIdSchema,
}).strict();

export const AppLaunchEnvelopePayloadSchema = z.object({
  profile: z.literal(APP_LAUNCH_PROFILE),
  issuer: httpsOriginSchema,
  audience: httpsOriginSchema,
  purpose: z.literal("app_launch"),
  operation: z.literal("session.create"),
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  protocol_version: z.literal(0),
  key_id: keyIdSchema,
  issued_at: utcMillisSchema,
  expires_at: utcMillisSchema,
  launch: AppLaunchTargetSchema,
  subject: AppLaunchSubjectSchema,
}).strict();

export const AppLaunchRedeemErrorCodeSchema = z.enum([
  "launch_code_invalid",
  "app_credential_invalid",
  "app_version_incompatible",
  "temporarily_unavailable",
]);

export const AppLaunchRedeemErrorResponseSchema = z.object({
  error: AppLaunchRedeemErrorCodeSchema,
}).strict();

export function decodeAppLaunchPayloadBytes(value: string): Uint8Array {
  const padding = "=".repeat((4 - value.length % 4) % 4);
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/") + padding;
  let binary: string;
  try { binary = atob(base64); }
  catch { throw new SyntaxError("invalid app launch payload base64url"); }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let roundTripBinary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    roundTripBinary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const roundTrip = btoa(roundTripBinary)
    .replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  if (roundTrip !== value) throw new SyntaxError("noncanonical app launch payload base64url");
  if (bytes.length === 0 || bytes.length > APP_LAUNCH_MAX_PAYLOAD_BYTES) {
    throw new RangeError("app launch payload bytes out of bounds");
  }
  return bytes;
}

export function appLaunchSigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = new TextEncoder().encode(APP_LAUNCH_SIGNING_DOMAIN);
  const payload = typeof payloadBytes === "string" ? new TextEncoder().encode(payloadBytes) : payloadBytes;
  const input = new Uint8Array(domain.length + payload.length);
  input.set(domain);
  input.set(payload, domain.length);
  return input;
}

export type AppLaunchEnvelopePayload = z.infer<typeof AppLaunchEnvelopePayloadSchema>;
export type AppLaunchEnvelopeWire = z.infer<typeof AppLaunchEnvelopeWireSchema>;

export type ParsedAppLaunchEnvelope = AppLaunchEnvelopeWire & {
  payload_utf8: string;
  payload: AppLaunchEnvelopePayload;
};

export type AppLaunchEnvelopeExpectations = {
  issuer: string;
  audience: string;
  appId: string;
  appVersionId: string;
  /** The route the app was asked to open; a signed route that differs is a hard rejection (LA-5). */
  routeId: string;
  now: Date;
  /** Resolve `keyId` against the launch ring only; return false for unknown keys. */
  verify: (signingInput: Uint8Array, signature: string, keyId: string) => boolean;
};

/**
 * Verify exact signed bytes before parsing or projecting any payload content.
 * Replay protection (`launch.launch_id` seen before) is the app's transaction
 * boundary and is deliberately outside this pure function.
 */
export function parseAppLaunchEnvelope(
  input: unknown,
  expected: AppLaunchEnvelopeExpectations,
): ParsedAppLaunchEnvelope {
  const wire = AppLaunchEnvelopeWireSchema.parse(input);
  const bytes = decodeAppLaunchPayloadBytes(wire.payload_base64url);
  if (!expected.verify(appLaunchSigningInput(bytes), wire.signature, wire.key_id)) {
    throw new Error("app launch signature verification failed");
  }

  const payload = AppLaunchEnvelopePayloadSchema.parse(parsePreservedJsonFrame(bytes));
  if (wire.profile !== payload.profile || wire.key_id !== payload.key_id
    || wire.launch_id !== payload.launch.launch_id) {
    throw new Error("app launch routing fields disagree with signed bytes");
  }
  if (payload.issuer !== expected.issuer || payload.audience !== expected.audience
    || payload.app_id !== expected.appId || payload.app_version_id !== expected.appVersionId) {
    throw new Error("app launch signed audience binding failed");
  }
  if (payload.launch.route_id !== expected.routeId) {
    throw new Error("app launch route binding failed");
  }

  const now = expected.now.getTime();
  if (!Number.isFinite(now)) throw new Error("app launch verification clock is invalid");
  const issuedAt = Date.parse(payload.issued_at);
  const expiresAt = Date.parse(payload.expires_at);
  if (issuedAt > now + APP_LAUNCH_ISSUED_AT_SKEW_MS) throw new Error("app launch envelope issued in the future");
  if (expiresAt <= now) throw new Error("app launch envelope expired");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > APP_LAUNCH_MAX_TTL_MS) {
    throw new Error("app launch envelope TTL is invalid");
  }

  return {
    ...wire,
    payload_utf8: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    payload,
  };
}
