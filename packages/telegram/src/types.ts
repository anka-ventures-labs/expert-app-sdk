export const TELEGRAM_TEXT_LIMIT = 4096;
export const TELEGRAM_PHOTO_CAPTION_LIMIT = 1024;

export type TelegramRecipient = string | number;

export interface TelegramDeliveryReference {
  readonly replyToMessageId?: number;
  readonly messageThreadId?: number;
}

export type TelegramSavedReplyPart =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly disableLinkPreview?: boolean;
    }
  | {
      readonly kind: "photo";
      readonly url: string;
      readonly caption?: string;
    }
  | {
      readonly kind: "link";
      readonly text: string;
      readonly buttonLabel: string;
      readonly url: string;
    };

/** A host-persisted assistant reply. Generation is outside this package. */
export interface TelegramSavedAssistantReply {
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly parts: readonly TelegramSavedReplyPart[];
}

export type TelegramPayload =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly disableLinkPreview: boolean;
    }
  | {
      readonly kind: "photo";
      readonly url: string;
      readonly caption?: string;
    }
  | {
      readonly kind: "link";
      readonly text: string;
      readonly buttonLabel: string;
      readonly url: string;
    };

export interface TelegramPlannedPart {
  readonly deliveryId: string;
  readonly partId: string;
  readonly partIndex: number;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly recipient: TelegramRecipient;
  readonly reference: TelegramDeliveryReference;
  readonly payload: TelegramPayload;
}

export interface TelegramDeliveryPlan {
  /** Stable across exact-input replays and bound to payload, recipient and reference. */
  readonly deliveryId: string;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly parts: readonly TelegramPlannedPart[];
}

export type TelegramTransportResult =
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

export type TelegramTransport = (
  part: TelegramPlannedPart,
) => TelegramTransportResult | PromiseLike<TelegramTransportResult>;

interface TelegramReceiptBase {
  readonly partId: string;
  readonly partIndex: number;
}

export type TelegramPartReceipt =
  | (TelegramReceiptBase & {
      readonly outcome: "accepted";
      readonly receiptId: string;
    })
  | (TelegramReceiptBase & {
      readonly outcome: "retryable" | "refused" | "unknown";
      readonly reason: string;
    });

export interface TelegramDeliveryReport {
  readonly deliveryId: string;
  readonly replyId: string;
  readonly inputIdentity: string;
  readonly outcome: "accepted" | "retryable" | "refused" | "unknown";
  readonly receipts: readonly TelegramPartReceipt[];
  /** Exact accepted prefix, including parts proven by the caller on resume. */
  readonly acceptedPartIds: readonly string[];
  /** Planned suffix that was not attempted after the first non-acceptance. */
  readonly remaining: readonly TelegramPlannedPart[];
}

export interface PlanTelegramDeliveryInput {
  readonly reply: TelegramSavedAssistantReply;
  readonly recipient: TelegramRecipient;
  readonly reference: TelegramDeliveryReference;
}

export interface TelegramAcceptedPrefix {
  /** Must equal the delivery id produced for the exact current plan. */
  readonly deliveryId: string;
  /** Must be an exact, ordered prefix of the current plan's part ids. */
  readonly partIds: readonly string[];
}

export interface DeliverTelegramReplyInput extends PlanTelegramDeliveryInput {
  readonly acceptedPrefix?: TelegramAcceptedPrefix;
  readonly transport: TelegramTransport;
}
