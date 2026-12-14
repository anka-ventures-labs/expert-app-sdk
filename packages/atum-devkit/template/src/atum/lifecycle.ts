import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  LifecycleEnvelopeV2WireSchema,
  lifecycleV2SigningInput,
  parseLifecycleV2Envelope,
  parsePreservedJsonFrame,
} from "@atum-platform/app-protocol";
import type { AppConfig } from "./config.ts";
import type { AppStore } from "./store.ts";

const MAX_BODY_BYTES = 64 * 1024;

export interface LifecycleRuntime {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

function buildKeyRing(rawMap: ReadonlyMap<string, string>): ReadonlyMap<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const [keyId, pubBase64Url] of rawMap.entries()) {
    keys.set(
      keyId,
      createPublicKey({
        key: Buffer.concat([
          Buffer.from("302a300506032b6570032100", "hex"),
          Buffer.from(pubBase64Url, "base64url"),
        ]),
        format: "der",
        type: "spki",
      }),
    );
  }
  return keys;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeTokenMatch(candidate: string, allowedDigests: readonly Buffer[]): boolean {
  const candidateDigest = sha256Digest(candidate);
  let matched = false;
  for (const allowed of allowedDigests) {
    if (timingSafeEqual(candidateDigest, allowed)) {
      matched = true;
    }
  }
  return matched;
}

function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw || !raw.startsWith("Bearer ")) return null;
  const token = raw.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function decodeBase64UrlStrict(value: string): Uint8Array {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/") + padding;
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  let roundTripBinary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    roundTripBinary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const roundTrip = btoa(roundTripBinary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  if (roundTrip !== value || bytes.length === 0 || bytes.length > 16_384) {
    throw new Error("Invalid lifecycle payload base64url");
  }
  return bytes;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new RangeError("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export function createLifecycleRuntime(config: AppConfig, store: AppStore): LifecycleRuntime {
  const lifecycleKeyRing = buildKeyRing(config.lifecycleKeys);
  const priorUnlinkVersions = new Set(config.lifecyclePriorAppVersionIds);
  const allowedBearerDigests: Buffer[] = [];
  if (config.lifecycleBearer) {
    allowedBearerDigests.push(sha256Digest(config.lifecycleBearer));
  }
  for (const priorBearer of config.lifecyclePriorBearers) {
    allowedBearerDigests.push(sha256Digest(priorBearer));
  }

  const verifyLifecycleSignature = (signingInput: Uint8Array, signature: string, keyId: string): boolean => {
    const publicKey = lifecycleKeyRing.get(keyId);
    if (!publicKey) return false;
    try {
      return verify(null, signingInput, publicKey, Buffer.from(signature, "base64url"));
    } catch {
      return false;
    }
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // P0-3: Constant-time bearer check BEFORE accepting any lifecycle event,
    // even when the Ed25519 envelope signature is valid.
    const bearer = extractBearerToken(req.headers.authorization);
    if (!bearer || allowedBearerDigests.length === 0 || !constantTimeTokenMatch(bearer, allowedBearerDigests)) {
      writeJson(res, 401, { error: "lifecycle_bearer_invalid" });
      return;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(await readBody(req));
    } catch {
      writeJson(res, 400, { error: "invalid_json" });
      return;
    }

    const wireCheck = LifecycleEnvelopeV2WireSchema.safeParse(rawJson);
    if (!wireCheck.success) {
      writeJson(res, 400, { error: "invalid_lifecycle_wire" });
      return;
    }

    // Verify signature over original signed bytes BEFORE any JSON parsing of payload.
    let rawBytes: Uint8Array;
    try {
      rawBytes = decodeBase64UrlStrict(wireCheck.data.payload_base64url);
    } catch {
      writeJson(res, 400, { error: "invalid_lifecycle_encoding" });
      return;
    }

    if (!verifyLifecycleSignature(lifecycleV2SigningInput(rawBytes), wireCheck.data.signature, wireCheck.data.key_id)) {
      writeJson(res, 401, { error: "lifecycle_signature_invalid" });
      return;
    }

    // Determine operation and enforce directional version coverage:
    // - claim.redeemed: current appVersionId ONLY (never prior versions).
    // - link.unlinked: current appVersionId OR explicitly listed ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS.
    let frame: { operation?: unknown; app_version_id?: unknown };
    try {
      frame = parsePreservedJsonFrame(rawBytes) as { operation?: unknown; app_version_id?: unknown };
    } catch {
      writeJson(res, 400, { error: "invalid_lifecycle_payload" });
      return;
    }

    const claimedVersion = typeof frame.app_version_id === "string" ? frame.app_version_id : "";
    let expectedVersionId: string | null = null;
    if (frame.operation === "claim.redeemed") {
      if (claimedVersion === config.appVersionId) {
        expectedVersionId = config.appVersionId;
      }
    } else if (frame.operation === "link.unlinked") {
      if (claimedVersion === config.appVersionId || priorUnlinkVersions.has(claimedVersion)) {
        expectedVersionId = claimedVersion;
      }
    }

    if (!expectedVersionId) {
      writeJson(res, 403, { error: "lifecycle_version_not_allowed" });
      return;
    }

    let parsed;
    try {
      parsed = parseLifecycleV2Envelope(wireCheck.data, {
        issuer: config.issuer,
        audience: config.appOrigin,
        appId: config.appId,
        appVersionId: expectedVersionId,
        now: new Date(),
        verify: verifyLifecycleSignature,
      });
    } catch {
      writeJson(res, 401, { error: "lifecycle_envelope_invalid" });
      return;
    }

    // P1-12: Exact receipt required by Atum Shell lifecycle-delivery:
    // `{ "event_id": ..., "outcome": "replayed" }` for duplicates,
    // `{ "event_id": ..., "outcome": "applied" }` for first delivery.
    const existing = store.appliedLifecycleEvents.get(parsed.event_id);
    if (existing) {
      writeJson(res, 200, {
        event_id: parsed.event_id,
        outcome: "replayed",
      });
      return;
    }

    let mutationResult: { applied: boolean; reason: string };
    let eventLinkEpoch: number;

    if (parsed.payload.operation === "link.unlinked") {
      const event = parsed.payload.event;
      eventLinkEpoch = event.data.link_epoch;
      mutationResult = store.disconnectByPairwiseSubject(
        event.data.pairwise_subject,
        event.data.link_epoch,
        event.data.assertions_revoked_at,
      );
    } else {
      const event = parsed.payload.event;
      eventLinkEpoch = event.data.link_epoch;
      mutationResult = store.applyClaimRedeemed({
        claimId: event.data.claim_id,
        pairwiseSubject: event.data.pairwise_subject,
        installationId: event.data.installation_id,
        externalAccountRefHash: event.data.external_account_ref_hash,
        linkEpoch: event.data.link_epoch,
        occurredAt: event.occurred_at,
      });
    }

    store.recordAppliedLifecycleEvent({
      eventId: parsed.event_id,
      pairwiseSubject: parsed.payload.event.data.pairwise_subject,
      operation: parsed.payload.operation,
      appVersionId: parsed.payload.app_version_id,
      applied: mutationResult.applied,
      linkEpoch: eventLinkEpoch,
      appliedAt: new Date().toISOString(),
    });

    writeJson(res, 200, {
      event_id: parsed.event_id,
      outcome: "applied",
    });
  }

  return { handle };
}
