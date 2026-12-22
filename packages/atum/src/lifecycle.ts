import { createHash, timingSafeEqual } from "node:crypto";
import { readBoundedBody } from "./body.js";
import {
  assertDisjointKeyRings,
  decodeCanonicalBase64url,
  ED25519_SIGNATURE_PATTERN,
  EXTERNAL_REF_HASH_PATTERN,
  hasExactKeys,
  isCanonicalAtumOrigin,
  isPlainObject,
  isUtcMillisTimestamp,
  isUuid,
  KEY_ID_PATTERN,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  PAIRWISE_SUBJECT_PATTERN,
  parsePreservedJsonFrame,
  verifyEd25519Signature,
  type Ed25519KeyRing,
  type Ed25519KeyRingEntry,
  type Ed25519KeySlotsInput,
  type LoadEd25519KeyRingFromEnvOptions,
  type LoadEd25519KeyRingOptions,
} from "./wire-primitives.js";

export {
  assertDisjointKeyRings,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  parsePreservedJsonFrame,
  verifyEd25519Signature,
  type Ed25519KeyRing,
  type Ed25519KeyRingEntry,
  type Ed25519KeySlotsInput,
  type LoadEd25519KeyRingFromEnvOptions,
  type LoadEd25519KeyRingOptions,
};

export const APP_LIFECYCLE_V2_PROFILE = "atum.app-lifecycle/2" as const;
export const APP_LIFECYCLE_V2_SIGNING_DOMAIN = "atum.app-lifecycle.v2\0" as const;
export const MAX_LIFECYCLE_BODY_BYTES = 32_768;
export const MAX_LIFECYCLE_PAYLOAD_BYTES = 16_384;
export const LIFECYCLE_MAX_TTL_MS = 600_000;
export const LIFECYCLE_ISSUED_AT_SKEW_MS = 120_000;

export const LIFECYCLE_UNLINK_REASONS = Object.freeze([
  "member_disconnected",
  "app_requested",
  "operator",
  "membership_suspended",
  "membership_retired",
] as const);

export type LifecycleUnlinkReason = (typeof LIFECYCLE_UNLINK_REASONS)[number];

const UNLINK_REASON_SET = new Set<string>(LIFECYCLE_UNLINK_REASONS);
const MAX_LINK_EPOCH = 2_147_483_647;

export type LifecycleVerificationErrorCode =
  | "lifecycle_bearer_invalid"
  | "lifecycle_payload_too_large"
  | "lifecycle_invalid_envelope"
  | "lifecycle_signature_invalid"
  | "lifecycle_version_not_allowed"
  | "lifecycle_binding_failed"
  | "lifecycle_expired"
  | "lifecycle_unconfigured";

export const LIFECYCLE_ERROR_STATUS: Readonly<
  Record<LifecycleVerificationErrorCode, number>
> = Object.freeze({
  lifecycle_bearer_invalid: 401,
  lifecycle_payload_too_large: 413,
  lifecycle_invalid_envelope: 400,
  lifecycle_signature_invalid: 401,
  lifecycle_version_not_allowed: 403,
  lifecycle_binding_failed: 403,
  lifecycle_expired: 401,
  lifecycle_unconfigured: 503,
});

export class LifecycleVerificationError extends Error {
  readonly code: LifecycleVerificationErrorCode;
  readonly status: number;

  constructor(code: LifecycleVerificationErrorCode, message?: string) {
    super(message ?? code);
    this.name = "LifecycleVerificationError";
    this.code = code;
    this.status = LIFECYCLE_ERROR_STATUS[code];
  }
}

export interface LifecycleEnvelopeV2Wire {
  readonly profile: typeof APP_LIFECYCLE_V2_PROFILE;
  readonly event_id: string;
  readonly key_id: string;
  readonly signature: string;
  readonly payload_base64url: string;
}

export interface ClaimRedeemedLifecycleV2Event {
  readonly profile: "atum.claims/1";
  readonly event_id: string;
  readonly type: "claim.redeemed";
  readonly occurred_at: string;
  readonly app_id: string;
  readonly app_version_id: string;
  readonly data: {
    readonly claim_id: string;
    readonly installation_id: string;
    readonly pairwise_subject: string;
    readonly external_account_ref_hash: string;
    readonly link_epoch: number;
  };
}

export interface LinkUnlinkedLifecycleV2Event {
  readonly profile: "atum.link/1";
  readonly event_id: string;
  readonly type: "link.unlinked";
  readonly occurred_at: string;
  readonly app_id: string;
  readonly app_version_id: string;
  readonly data: {
    readonly installation_id: string;
    readonly pairwise_subject: string;
    readonly external_account_ref_hash: string;
    readonly link_epoch: number;
    readonly reason: LifecycleUnlinkReason;
    readonly assertions_revoked_at: string;
    readonly data_disposition: "app_retains";
  };
}

export type LifecycleEnvelopeV2Payload =
  | {
      readonly profile: typeof APP_LIFECYCLE_V2_PROFILE;
      readonly issuer: string;
      readonly audience: string;
      readonly purpose: "app_lifecycle";
      readonly operation: "claim.redeemed";
      readonly app_id: string;
      readonly app_version_id: string;
      readonly protocol_version: 0;
      readonly key_id: string;
      readonly issued_at: string;
      readonly expires_at: string;
      readonly event: ClaimRedeemedLifecycleV2Event;
    }
  | {
      readonly profile: typeof APP_LIFECYCLE_V2_PROFILE;
      readonly issuer: string;
      readonly audience: string;
      readonly purpose: "app_lifecycle";
      readonly operation: "link.unlinked";
      readonly app_id: string;
      readonly app_version_id: string;
      readonly protocol_version: 0;
      readonly key_id: string;
      readonly issued_at: string;
      readonly expires_at: string;
      readonly event: LinkUnlinkedLifecycleV2Event;
    };

export interface VerifiedLifecycleV2Envelope {
  readonly wire: LifecycleEnvelopeV2Wire;
  readonly payload: LifecycleEnvelopeV2Payload;
  readonly payloadUtf8: string;
  readonly payloadSha256: string;
  readonly keyId: string;
}

export interface LifecycleV2Expectations {
  readonly issuer: string;
  readonly audience: string;
  readonly appId: string;
  readonly appVersionId: string;
  /**
   * Prior app_version_id values accepted EXCLUSIVELY for `link.unlinked` events.
   * Never accepted for `claim.redeemed`.
   */
  readonly priorUnlinkVersions?: readonly string[] | ReadonlySet<string> | undefined;
  readonly publicKeys: Ed25519KeyRing;
  readonly now?: Date | undefined;
}

export function lifecycleV2SigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = Buffer.from(APP_LIFECYCLE_V2_SIGNING_DOMAIN, "ascii");
  const payload =
    typeof payloadBytes === "string"
      ? Buffer.from(payloadBytes, "utf8")
      : Buffer.from(payloadBytes);
  return Buffer.concat([domain, payload]);
}

function digestEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Constant-time bearer credential check for lifecycle webhooks.
 * Fails closed when credentials are unset or empty.
 */
export function authenticateLifecycleBearer(
  request: Pick<Request, "headers">,
  credentials: {
    readonly current?: string | undefined;
    readonly previous?: readonly string[] | undefined;
  },
): "current" | "previous" | null {
  const auth = request.headers.get("authorization");
  const match = auth ? /^Bearer\s+(.+)$/iu.exec(auth) : null;
  const supplied = match?.[1]?.trim();
  if (!supplied) return null;

  const current = credentials.current?.trim();
  if (current && digestEqual(supplied, current)) {
    return "current";
  }
  if (credentials.previous) {
    for (const candidate of credentials.previous) {
      const normalized = candidate.trim();
      if (normalized && digestEqual(supplied, normalized)) {
        return "previous";
      }
    }
  }
  return null;
}

/**
 * Invariant LD-8: apply an authoritative lifecycle event strictly when
 * `incomingEpoch > currentAppliedEpoch`. Equal replays or lower epochs
 * are acknowledged and discarded.
 */
export function evaluateLinkEpochFence(
  incomingEpoch: number,
  currentAppliedEpoch: number | null | undefined,
): "apply" | "discard_stale" {
  if (!Number.isInteger(incomingEpoch) || incomingEpoch < 1 || incomingEpoch > MAX_LINK_EPOCH) {
    return "discard_stale";
  }
  if (currentAppliedEpoch === null || currentAppliedEpoch === undefined) {
    return "apply";
  }
  return incomingEpoch > currentAppliedEpoch ? "apply" : "discard_stale";
}

/**
 * Verify a signed `atum.app-lifecycle/2` envelope (Ed25519 verify BEFORE JSON parse).
 * Supports `claim.redeemed` and `link.unlinked`, enforcing `priorUnlinkVersions`
 * strictly for `link.unlinked` only.
 */
export function verifyLifecycleV2Envelope(
  input: unknown,
  expectations: LifecycleV2Expectations,
): VerifiedLifecycleV2Envelope {
  if (
    !isCanonicalAtumOrigin(expectations.issuer) ||
    !isCanonicalAtumOrigin(expectations.audience) ||
    !isUuid(expectations.appId) ||
    !isUuid(expectations.appVersionId)
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_unconfigured",
      "Lifecycle expectations require canonical HTTPS origins and UUID identifiers",
    );
  }

  if (
    !hasExactKeys(input, [
      "profile",
      "event_id",
      "key_id",
      "signature",
      "payload_base64url",
    ])
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Malformed lifecycle v2 wire envelope",
    );
  }

  const profile = input.profile;
  const eventId = input.event_id;
  const keyId = input.key_id;
  const signature = input.signature;
  const payloadBase64url = input.payload_base64url;

  if (
    profile !== APP_LIFECYCLE_V2_PROFILE ||
    !isUuid(eventId) ||
    typeof keyId !== "string" ||
    !KEY_ID_PATTERN.test(keyId) ||
    typeof signature !== "string" ||
    !ED25519_SIGNATURE_PATTERN.test(signature) ||
    typeof payloadBase64url !== "string"
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Invalid lifecycle v2 wire routing fields",
    );
  }

  let payloadBytes: Uint8Array;
  try {
    payloadBytes = decodeCanonicalBase64url(
      payloadBase64url,
      MAX_LIFECYCLE_PAYLOAD_BYTES,
    );
  } catch {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Invalid lifecycle payload base64url",
    );
  }

  // Invariant LD-2: verify Ed25519 over domain + frozen bytes BEFORE scanning/parsing JSON.
  if (
    !verifyEd25519Signature(
      lifecycleV2SigningInput(payloadBytes),
      signature,
      keyId,
      expectations.publicKeys,
      expectations.now,
    )
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_signature_invalid",
      "Lifecycle v2 Ed25519 signature verification failed",
    );
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = parsePreservedJsonFrame(
      payloadBytes,
      MAX_LIFECYCLE_PAYLOAD_BYTES,
    );
  } catch {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Invalid preserved JSON lifecycle payload",
    );
  }

  if (
    !hasExactKeys(parsedPayload, [
      "profile",
      "issuer",
      "audience",
      "purpose",
      "operation",
      "app_id",
      "app_version_id",
      "protocol_version",
      "key_id",
      "issued_at",
      "expires_at",
      "event",
    ])
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Unexpected lifecycle v2 payload fields",
    );
  }

  const p = parsedPayload;
  if (
    p.profile !== APP_LIFECYCLE_V2_PROFILE ||
    p.purpose !== "app_lifecycle" ||
    p.protocol_version !== 0 ||
    p.key_id !== keyId ||
    !isCanonicalAtumOrigin(p.issuer) ||
    !isCanonicalAtumOrigin(p.audience) ||
    !isUuid(p.app_id) ||
    !isUuid(p.app_version_id) ||
    !isUtcMillisTimestamp(p.issued_at) ||
    !isUtcMillisTimestamp(p.expires_at)
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Invalid lifecycle v2 envelope metadata",
    );
  }

  if (
    p.issuer !== expectations.issuer ||
    p.audience !== expectations.audience ||
    p.app_id !== expectations.appId
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_binding_failed",
      "Lifecycle issuer, audience, or app_id mismatch",
    );
  }

  const nowMs = (expectations.now ?? new Date()).getTime();
  const issuedMs = Date.parse(p.issued_at);
  const expiresMs = Date.parse(p.expires_at);
  if (
    !Number.isFinite(nowMs) ||
    issuedMs > nowMs + LIFECYCLE_ISSUED_AT_SKEW_MS ||
    expiresMs <= nowMs ||
    expiresMs <= issuedMs ||
    expiresMs - issuedMs > LIFECYCLE_MAX_TTL_MS
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_expired",
      "Lifecycle v2 envelope clock window invalid",
    );
  }

  const rawEvent = p.event;
  if (
    !hasExactKeys(rawEvent, [
      "profile",
      "event_id",
      "type",
      "occurred_at",
      "app_id",
      "app_version_id",
      "data",
    ]) ||
    rawEvent.event_id !== eventId ||
    rawEvent.app_id !== p.app_id ||
    rawEvent.app_version_id !== p.app_version_id ||
    !isUtcMillisTimestamp(rawEvent.occurred_at) ||
    !isPlainObject(rawEvent.data)
  ) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Lifecycle event routing fields disagree with signed envelope",
    );
  }

  const operation = p.operation;
  if (operation !== "claim.redeemed" && operation !== "link.unlinked") {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Unsupported lifecycle v2 operation",
    );
  }
  if (rawEvent.type !== operation) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Lifecycle event.type disagrees with payload.operation",
    );
  }

  // Strict priorUnlinkVersions enforcement: ONLY allowed for link.unlinked.
  const priorSet = expectations.priorUnlinkVersions
    ? expectations.priorUnlinkVersions instanceof Set
      ? expectations.priorUnlinkVersions
      : new Set(expectations.priorUnlinkVersions)
    : null;
  const versionAllowed =
    p.app_version_id === expectations.appVersionId ||
    (operation === "link.unlinked" && (priorSet?.has(p.app_version_id) ?? false));
  if (!versionAllowed) {
    throw new LifecycleVerificationError(
      "lifecycle_version_not_allowed",
      `App version "${p.app_version_id}" is not allowed for operation "${operation}"`,
    );
  }

  const d = rawEvent.data;
  const baseValid =
    isUuid(d.installation_id) &&
    typeof d.pairwise_subject === "string" &&
    PAIRWISE_SUBJECT_PATTERN.test(d.pairwise_subject) &&
    typeof d.external_account_ref_hash === "string" &&
    EXTERNAL_REF_HASH_PATTERN.test(d.external_account_ref_hash) &&
    typeof d.link_epoch === "number" &&
    Number.isInteger(d.link_epoch) &&
    d.link_epoch >= 1 &&
    d.link_epoch <= MAX_LINK_EPOCH;

  if (!baseValid) {
    throw new LifecycleVerificationError(
      "lifecycle_invalid_envelope",
      "Invalid lifecycle event subject/epoch fields",
    );
  }

  let payload: LifecycleEnvelopeV2Payload;
  if (operation === "claim.redeemed") {
    if (
      rawEvent.profile !== "atum.claims/1" ||
      !hasExactKeys(d, [
        "claim_id",
        "installation_id",
        "pairwise_subject",
        "external_account_ref_hash",
        "link_epoch",
      ]) ||
      !isUuid(d.claim_id)
    ) {
      throw new LifecycleVerificationError(
        "lifecycle_invalid_envelope",
        "Invalid claim.redeemed event payload",
      );
    }
    payload = {
      profile: APP_LIFECYCLE_V2_PROFILE,
      issuer: p.issuer,
      audience: p.audience,
      purpose: "app_lifecycle",
      operation: "claim.redeemed",
      app_id: p.app_id,
      app_version_id: p.app_version_id,
      protocol_version: 0,
      key_id: keyId,
      issued_at: p.issued_at,
      expires_at: p.expires_at,
      event: {
        profile: "atum.claims/1",
        event_id: eventId,
        type: "claim.redeemed",
        occurred_at: rawEvent.occurred_at,
        app_id: p.app_id,
        app_version_id: p.app_version_id,
        data: {
          claim_id: d.claim_id,
          installation_id: d.installation_id as string,
          pairwise_subject: d.pairwise_subject as string,
          external_account_ref_hash: d.external_account_ref_hash as string,
          link_epoch: d.link_epoch as number,
        },
      },
    };
  } else {
    if (
      rawEvent.profile !== "atum.link/1" ||
      !hasExactKeys(d, [
        "installation_id",
        "pairwise_subject",
        "external_account_ref_hash",
        "link_epoch",
        "reason",
        "assertions_revoked_at",
        "data_disposition",
      ]) ||
      typeof d.reason !== "string" ||
      !UNLINK_REASON_SET.has(d.reason) ||
      !isUtcMillisTimestamp(d.assertions_revoked_at) ||
      d.data_disposition !== "app_retains"
    ) {
      throw new LifecycleVerificationError(
        "lifecycle_invalid_envelope",
        "Invalid link.unlinked event payload",
      );
    }
    payload = {
      profile: APP_LIFECYCLE_V2_PROFILE,
      issuer: p.issuer,
      audience: p.audience,
      purpose: "app_lifecycle",
      operation: "link.unlinked",
      app_id: p.app_id,
      app_version_id: p.app_version_id,
      protocol_version: 0,
      key_id: keyId,
      issued_at: p.issued_at,
      expires_at: p.expires_at,
      event: {
        profile: "atum.link/1",
        event_id: eventId,
        type: "link.unlinked",
        occurred_at: rawEvent.occurred_at,
        app_id: p.app_id,
        app_version_id: p.app_version_id,
        data: {
          installation_id: d.installation_id as string,
          pairwise_subject: d.pairwise_subject as string,
          external_account_ref_hash: d.external_account_ref_hash as string,
          link_epoch: d.link_epoch as number,
          reason: d.reason as LifecycleUnlinkReason,
          assertions_revoked_at: d.assertions_revoked_at,
          data_disposition: "app_retains",
        },
      },
    };
  }

  return {
    wire: {
      profile: APP_LIFECYCLE_V2_PROFILE,
      event_id: eventId,
      key_id: keyId,
      signature,
      payload_base64url: payloadBase64url,
    },
    payload,
    payloadUtf8: new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes),
    payloadSha256: createHash("sha256").update(payloadBytes).digest("hex"),
    keyId,
  };
}

export interface CreateAtumLifecycleHandlerOptions {
  readonly bearerToken: string;
  readonly priorBearerTokens?: readonly string[] | undefined;
  readonly issuer: string;
  readonly audience: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly priorUnlinkVersions?: readonly string[] | ReadonlySet<string> | undefined;
  readonly publicKeys: Ed25519KeyRing;
  readonly now?: (() => Date) | undefined;
  /** Apply the verified event idempotently and return `"applied"` or `"replayed"`. */
  readonly apply: (
    verified: VerifiedLifecycleV2Envelope,
  ) => Promise<"applied" | "replayed">;
}

function jsonReply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * Turnkey HTTP POST handler for `/api/atum/lifecycle`.
 * Enforces bearer auth before reading body, 32 KiB limit, strict JSON parsing,
 * Ed25519 signature verification before payload parse, and exact two-key
 * `{ event_id, outcome }` receipts.
 */
export function createAtumLifecycleHandler(
  options: CreateAtumLifecycleHandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const auth = authenticateLifecycleBearer(request, {
      current: options.bearerToken,
      previous: options.priorBearerTokens,
    });
    if (!auth) {
      return jsonReply(401, { error: "lifecycle_bearer_invalid" });
    }

    const body = await readBoundedBody(request, MAX_LIFECYCLE_BODY_BYTES);
    if (!body) {
      return jsonReply(413, { error: "lifecycle_payload_too_large" });
    }

    let raw: unknown;
    try {
      raw = parsePreservedJsonFrame(body, MAX_LIFECYCLE_BODY_BYTES);
    } catch {
      return jsonReply(400, { error: "lifecycle_invalid_envelope" });
    }

    let verified: VerifiedLifecycleV2Envelope;
    try {
      verified = verifyLifecycleV2Envelope(raw, {
        issuer: options.issuer,
        audience: options.audience,
        appId: options.appId,
        appVersionId: options.appVersionId,
        priorUnlinkVersions: options.priorUnlinkVersions,
        publicKeys: options.publicKeys,
        now: options.now ? options.now() : new Date(),
      });
    } catch (error) {
      if (error instanceof LifecycleVerificationError) {
        return jsonReply(error.status, { error: error.code });
      }
      return jsonReply(400, { error: "lifecycle_invalid_envelope" });
    }

    try {
      const outcome = await options.apply(verified);
      return jsonReply(200, {
        event_id: verified.payload.event.event_id,
        outcome,
      });
    } catch {
      return jsonReply(503, { error: "lifecycle_apply_failed" });
    }
  };
}
