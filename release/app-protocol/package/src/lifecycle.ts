import { z } from "zod";
import { parsePreservedJsonFrame } from "./preserved-json.js";
import { utf16Max, utf16Min } from "./utf16.js";

export const APP_LIFECYCLE_PROFILE = "atum.app-lifecycle/1" as const;
export const APP_LIFECYCLE_SIGNING_DOMAIN = "atum.app-lifecycle.v1\0" as const;
export const APP_LIFECYCLE_V2_PROFILE = "atum.app-lifecycle/2" as const;
export const APP_LIFECYCLE_V2_SIGNING_DOMAIN = "atum.app-lifecycle.v2\0" as const;

const uuidSchema = z.string().uuid();
const dateTimeSchema = z.iso.datetime({ offset: true });
const httpsOriginSchema = z.string().trim().check(utf16Max(2_048)).url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:"
    && url.username === ""
    && url.password === ""
    && url.pathname === "/"
    && url.search === ""
    && url.hash === "";
}, "must be an exact HTTPS origin");

export const ClaimRedeemedLifecycleEventSchema = z.object({
  profile: z.literal("atum.claims/1"),
  event_id: uuidSchema,
  type: z.literal("claim.redeemed"),
  occurred_at: dateTimeSchema,
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  data: z.object({
    claim_id: uuidSchema,
    installation_id: uuidSchema,
    pairwise_subject: z.string().regex(/^ps_[A-Za-z0-9_-]{43}$/u),
    external_account_ref_hash: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  }).strict(),
}).strict();

export const LifecycleEnvelopePayloadSchema = z.object({
  profile: z.literal(APP_LIFECYCLE_PROFILE),
  issuer: httpsOriginSchema,
  audience: httpsOriginSchema,
  purpose: z.literal("app_lifecycle"),
  operation: z.literal("claim.redeemed"),
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  protocol_version: z.literal(0),
  key_id: z.string().regex(/^[!-~]{1,128}$/u),
  issued_at: dateTimeSchema,
  expires_at: dateTimeSchema,
  event: ClaimRedeemedLifecycleEventSchema,
}).strict();

export const LifecycleEnvelopeWireSchema = z.object({
  profile: z.literal(APP_LIFECYCLE_PROFILE),
  event_id: uuidSchema,
  key_id: z.string().regex(/^[!-~]{1,128}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
  payload_base64url: z.string().check(utf16Min(2)).check(utf16Max(21_846))
    .regex(/^[A-Za-z0-9_-]+$/u, "must be unpadded base64url"),
}).strict();

const lifecycleV2TimestampSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine((value) => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
  }, "must be a valid UTC millisecond timestamp");
const linkEpochSchema = z.number().int().min(1).max(2_147_483_647);
const pairwiseSubjectSchema = z.string().regex(/^ps_[A-Za-z0-9_-]{43}$/u);
const externalAccountRefHashSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

export const ClaimRedeemedLifecycleV2EventSchema = z.object({
  profile: z.literal("atum.claims/1"),
  event_id: uuidSchema,
  type: z.literal("claim.redeemed"),
  occurred_at: lifecycleV2TimestampSchema,
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  data: z.object({
    claim_id: uuidSchema,
    installation_id: uuidSchema,
    pairwise_subject: pairwiseSubjectSchema,
    external_account_ref_hash: externalAccountRefHashSchema,
    link_epoch: linkEpochSchema,
  }).strict(),
}).strict();

export const LinkUnlinkedLifecycleV2EventSchema = z.object({
  profile: z.literal("atum.link/1"),
  event_id: uuidSchema,
  type: z.literal("link.unlinked"),
  occurred_at: lifecycleV2TimestampSchema,
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  data: z.object({
    installation_id: uuidSchema,
    pairwise_subject: pairwiseSubjectSchema,
    external_account_ref_hash: externalAccountRefHashSchema,
    link_epoch: linkEpochSchema,
    reason: z.enum([
      "member_disconnected",
      "app_requested",
      "operator",
      "membership_suspended",
      "membership_retired",
    ]),
    assertions_revoked_at: lifecycleV2TimestampSchema,
    data_disposition: z.literal("app_retains"),
  }).strict(),
}).strict();

const lifecycleEnvelopeV2PayloadBase = z.object({
  profile: z.literal(APP_LIFECYCLE_V2_PROFILE),
  issuer: httpsOriginSchema,
  audience: httpsOriginSchema,
  purpose: z.literal("app_lifecycle"),
  app_id: uuidSchema,
  app_version_id: uuidSchema,
  protocol_version: z.literal(0),
  key_id: z.string().regex(/^[!-~]{1,128}$/u),
  issued_at: lifecycleV2TimestampSchema,
  expires_at: lifecycleV2TimestampSchema,
});

export const LifecycleEnvelopeV2PayloadSchema = z.discriminatedUnion("operation", [
  lifecycleEnvelopeV2PayloadBase.extend({
    operation: z.literal("claim.redeemed"),
    event: ClaimRedeemedLifecycleV2EventSchema,
  }).strict(),
  lifecycleEnvelopeV2PayloadBase.extend({
    operation: z.literal("link.unlinked"),
    event: LinkUnlinkedLifecycleV2EventSchema,
  }).strict(),
]);

export const LifecycleEnvelopeV2WireSchema = z.object({
  profile: z.literal(APP_LIFECYCLE_V2_PROFILE),
  event_id: uuidSchema,
  key_id: z.string().regex(/^[!-~]{1,128}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
  payload_base64url: z.string().check(utf16Min(2)).check(utf16Max(21_846))
    .regex(/^[A-Za-z0-9_-]+$/u, "must be unpadded base64url"),
}).strict();

function decodeCanonicalBase64url(value: string): Uint8Array {
  const padding = "=".repeat((4 - value.length % 4) % 4);
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/") + padding;
  let binary: string;
  try { binary = atob(base64); }
  catch { throw new SyntaxError("invalid lifecycle payload base64url"); }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let roundTripBinary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    roundTripBinary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const roundTrip = btoa(roundTripBinary)
    .replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  if (roundTrip !== value) throw new SyntaxError("noncanonical lifecycle payload base64url");
  if (bytes.length === 0 || bytes.length > 16_384) {
    throw new RangeError("lifecycle payload bytes out of bounds");
  }
  return bytes;
}

export function lifecycleSigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = new TextEncoder().encode(APP_LIFECYCLE_SIGNING_DOMAIN);
  const payload = typeof payloadBytes === "string" ? new TextEncoder().encode(payloadBytes) : payloadBytes;
  const input = new Uint8Array(domain.length + payload.length);
  input.set(domain);
  input.set(payload, domain.length);
  return input;
}

export function lifecycleV2SigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = new TextEncoder().encode(APP_LIFECYCLE_V2_SIGNING_DOMAIN);
  const payload = typeof payloadBytes === "string" ? new TextEncoder().encode(payloadBytes) : payloadBytes;
  const input = new Uint8Array(domain.length + payload.length);
  input.set(domain);
  input.set(payload, domain.length);
  return input;
}

export type ParsedLifecycleEnvelope = z.infer<typeof LifecycleEnvelopeWireSchema> & {
  payload_utf8: string;
  payload: z.infer<typeof LifecycleEnvelopePayloadSchema>;
};

export type LifecycleEnvelopeExpectations = {
  issuer: string;
  audience: string;
  appId: string;
  appVersionId: string;
  now: Date;
  verify: (signingInput: Uint8Array, signature: string, keyId: string) => boolean;
};

export type ParsedLifecycleV2Envelope = z.infer<typeof LifecycleEnvelopeV2WireSchema> & {
  payload_utf8: string;
  payload: z.infer<typeof LifecycleEnvelopeV2PayloadSchema>;
};

/** Verify exact signed bytes before parsing or projecting any payload content. */
export function parseLifecycleEnvelope(
  input: unknown,
  expected: LifecycleEnvelopeExpectations,
): ParsedLifecycleEnvelope {
  const wire = LifecycleEnvelopeWireSchema.parse(input);
  const bytes = decodeCanonicalBase64url(wire.payload_base64url);
  if (!expected.verify(lifecycleSigningInput(bytes), wire.signature, wire.key_id)) {
    throw new Error("lifecycle signature verification failed");
  }

  const payload = LifecycleEnvelopePayloadSchema.parse(parsePreservedJsonFrame(bytes));
  if (wire.profile !== payload.profile || wire.key_id !== payload.key_id
    || wire.event_id !== payload.event.event_id) {
    throw new Error("lifecycle routing fields disagree with signed bytes");
  }
  if (payload.issuer !== expected.issuer || payload.audience !== expected.audience
    || payload.app_id !== expected.appId || payload.app_version_id !== expected.appVersionId) {
    throw new Error("lifecycle signed audience binding failed");
  }
  if (payload.event.app_id !== payload.app_id
    || payload.event.app_version_id !== payload.app_version_id) {
    throw new Error("lifecycle event app binding failed");
  }

  const now = expected.now.getTime();
  const issuedAt = Date.parse(payload.issued_at);
  const expiresAt = Date.parse(payload.expires_at);
  if (issuedAt > now + 120_000) throw new Error("lifecycle envelope issued in the future");
  if (expiresAt <= now) throw new Error("lifecycle envelope expired");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 600_000) {
    throw new Error("lifecycle envelope TTL is invalid");
  }

  return {
    ...wire,
    payload_utf8: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    payload,
  };
}

/** Verify exact v2 signed bytes before parsing or projecting any payload content. */
export function parseLifecycleV2Envelope(
  input: unknown,
  expected: LifecycleEnvelopeExpectations,
): ParsedLifecycleV2Envelope {
  const wire = LifecycleEnvelopeV2WireSchema.parse(input);
  const bytes = decodeCanonicalBase64url(wire.payload_base64url);
  if (!expected.verify(lifecycleV2SigningInput(bytes), wire.signature, wire.key_id)) {
    throw new Error("lifecycle v2 signature verification failed");
  }

  const payload = LifecycleEnvelopeV2PayloadSchema.parse(parsePreservedJsonFrame(bytes));
  if (wire.profile !== payload.profile || wire.key_id !== payload.key_id
    || wire.event_id !== payload.event.event_id) {
    throw new Error("lifecycle v2 routing fields disagree with signed bytes");
  }
  if (payload.issuer !== expected.issuer || payload.audience !== expected.audience
    || payload.app_id !== expected.appId || payload.app_version_id !== expected.appVersionId) {
    throw new Error("lifecycle v2 signed audience binding failed");
  }
  if (payload.event.app_id !== payload.app_id
    || payload.event.app_version_id !== payload.app_version_id) {
    throw new Error("lifecycle v2 event app binding failed");
  }

  const now = expected.now.getTime();
  const issuedAt = Date.parse(payload.issued_at);
  const expiresAt = Date.parse(payload.expires_at);
  if (issuedAt > now + 120_000) throw new Error("lifecycle v2 envelope issued in the future");
  if (expiresAt <= now) throw new Error("lifecycle v2 envelope expired");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 600_000) {
    throw new Error("lifecycle v2 envelope TTL is invalid");
  }

  return {
    ...wire,
    payload_utf8: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    payload,
  };
}
