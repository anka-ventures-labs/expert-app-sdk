export const ZALO_TEXT_LIMIT = 2000;
export const ZALO_IMAGE_CAPTION_LIMIT = 2000;

export interface ZaloDeliveryReference {
  readonly threadType: "user" | "group";
  readonly replyToMessageId?: string;
}

export type ZaloSavedReplyPart =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "image";
      readonly url: string;
      readonly caption?: string;
    }
  | {
      /** Zalo links remain explicit plain text rather than rich Telegram UI. */
      readonly kind: "link";
      readonly url: string;
      readonly label?: string;
    };

/** A host-persisted assistant reply. Generation is outside this package. */
export interface ZaloSavedAssistantReply {
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly parts: readonly ZaloSavedReplyPart[];
}

export type ZaloPayload =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "image";
      readonly url: string;
      readonly caption?: string;
    }
  | {
      readonly kind: "link";
      /** Fully rendered plain text, including the URL. */
      readonly text: string;
      readonly url: string;
    };

export interface ZaloPlannedPart {
  readonly deliveryId: string;
  readonly partId: string;
  readonly partIndex: number;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly threadId: string;
  readonly reference: ZaloDeliveryReference;
  readonly payload: ZaloPayload;
}

export interface ZaloDeliveryPlan {
  /** Stable across exact-input replays and bound to payload, recipient and reference. */
  readonly deliveryId: string;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly parts: readonly ZaloPlannedPart[];
}

export type ZaloTransportResult =
  | { readonly kind: "accepted"; readonly receiptId: string | number }
  | {
      readonly kind: "retryable";
      readonly confirmedNoSend: true;
      readonly reason: string;
    }
  | {
      readonly kind: "refused";
      readonly confirmedNoSend: true;
      readonly reason: string;
    }
  | { readonly kind: "unknown"; readonly reason?: string };

export type ZaloTransport = (
  part: ZaloPlannedPart,
) => ZaloTransportResult | PromiseLike<ZaloTransportResult>;

interface ZaloReceiptBase {
  readonly partId: string;
  readonly partIndex: number;
}

export type ZaloPartReceipt =
  | (ZaloReceiptBase & {
      readonly outcome: "accepted";
      readonly receiptId: string;
    })
  | (ZaloReceiptBase & {
      readonly outcome: "retryable" | "refused" | "unknown";
      readonly reason: string;
    });

export interface ZaloDeliveryReport {
  readonly deliveryId: string;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly outcome: "accepted" | "retryable" | "refused" | "unknown";
  readonly receipts: readonly ZaloPartReceipt[];
  /** Exact accepted prefix, including parts proven by the caller on resume. */
  readonly acceptedPartIds: readonly string[];
  /** Planned suffix that was not attempted after the first non-acceptance. */
  readonly remaining: readonly ZaloPlannedPart[];
}

export interface PlanZaloDeliveryInput {
  readonly reply: ZaloSavedAssistantReply;
  readonly threadId: string;
  readonly reference: ZaloDeliveryReference;
}

export interface ZaloAcceptedPrefix {
  /** Must equal the delivery id produced for the exact current plan. */
  readonly deliveryId: string;
  /** Must be an exact, ordered prefix of the current plan's part ids. */
  readonly partIds: readonly string[];
}

export interface DeliverZaloReplyInput extends PlanZaloDeliveryInput {
  readonly acceptedPrefix?: ZaloAcceptedPrefix;
  readonly transport: ZaloTransport;
}
