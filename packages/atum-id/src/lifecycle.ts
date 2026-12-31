import { assertServerOnly } from "./server-only.js";
import type { VerifiedLifecycleV2Envelope } from "@anka-ventures/expert-atum/lifecycle";
import type { AtumIdVerifiedClaims } from "./types.js";

assertServerOnly();

export {
  APP_LIFECYCLE_V2_PROFILE,
  APP_LIFECYCLE_V2_SIGNING_DOMAIN,
  LIFECYCLE_ERROR_STATUS,
  LIFECYCLE_ISSUED_AT_SKEW_MS,
  LIFECYCLE_MAX_TTL_MS,
  LIFECYCLE_UNLINK_REASONS,
  MAX_LIFECYCLE_BODY_BYTES,
  MAX_LIFECYCLE_PAYLOAD_BYTES,
  LifecycleVerificationError,
  assertDisjointKeyRings,
  authenticateLifecycleBearer,
  createAtumLifecycleHandler,
  evaluateLinkEpochFence,
  lifecycleV2SigningInput,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  parsePreservedJsonFrame,
  verifyEd25519Signature,
  verifyLifecycleV2Envelope,
  type ClaimRedeemedLifecycleV2Event,
  type CreateAtumLifecycleHandlerOptions,
  type Ed25519KeyRing,
  type Ed25519KeyRingEntry,
  type Ed25519KeySlotsInput,
  type LifecycleEnvelopeV2Payload,
  type LifecycleEnvelopeV2Wire,
  type LifecycleUnlinkReason,
  type LifecycleV2Expectations,
  type LifecycleVerificationErrorCode,
  type LinkUnlinkedLifecycleV2Event,
  type LoadEd25519KeyRingFromEnvOptions,
  type LoadEd25519KeyRingOptions,
  type VerifiedLifecycleV2Envelope,
} from "@anka-ventures/expert-atum/lifecycle";

/**
 * Check whether a verified `atum.app-lifecycle/2` envelope matches an Atum ID
 * verified identity `(sub, atum_installation_id)` and (when specified) exact epoch.
 *
 * Reminder: under `atum.id/1`, only a signed lifecycle event at the committed epoch
 * releases an app session—never an ID token or completion receipt alone.
 */
export function matchesVerifiedAtumIdIdentity(
  claims: Pick<AtumIdVerifiedClaims, "sub" | "atum_installation_id">,
  verifiedLifecycle: VerifiedLifecycleV2Envelope,
  expectedEpoch?: number,
): boolean {
  const data = verifiedLifecycle.payload.event.data;
  if (
    data.pairwise_subject !== claims.sub ||
    data.installation_id !== claims.atum_installation_id
  ) {
    return false;
  }
  if (expectedEpoch !== undefined && data.link_epoch !== expectedEpoch) {
    return false;
  }
  return true;
}
