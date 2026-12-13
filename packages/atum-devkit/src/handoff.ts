import { NEEDS_PROTOCOL_020_REASON, S1_PARTIAL_NOTICE } from "./protocol.js";

export interface HandoffBlockedResult {
  readonly ok: false;
  readonly blocked: true;
  readonly reason: string;
  readonly notice: string;
  readonly message: string;
}

/**
 * S1 handoff is explicitly blocked until @atum-platform/app-protocol >= 0.2.0
 * ships in Slice S2 with frozen AppSubmissionSchema and full L2 verifiers.
 * Never emits a submission bundle in S1.
 */
export function runHandoff(): HandoffBlockedResult {
  return {
    ok: false,
    blocked: true,
    reason: NEEDS_PROTOCOL_020_REASON,
    notice: S1_PARTIAL_NOTICE,
    message:
      `atum-app handoff is blocked in Slice S1 (${NEEDS_PROTOCOL_020_REASON}). ` +
      `S1 is ${S1_PARTIAL_NOTICE}. Full submission generation requires Slice S2.`,
  };
}
