import {
  TELEGRAM_PHOTO_CAPTION_LIMIT,
  TELEGRAM_TEXT_LIMIT,
  type DeliverTelegramReplyInput,
  type PlanTelegramDeliveryInput,
  type TelegramDeliveryPlan,
  type TelegramDeliveryReport,
  type TelegramPartReceipt,
  type TelegramPayload,
  type TelegramPlannedPart,
  type TelegramTransportResult,
} from "./types.js";

export function planTelegramDelivery(
  input: PlanTelegramDeliveryInput,
): TelegramDeliveryPlan {
  validateIdentity(input.reply.replyId, "replyId");
  validateIdentity(input.reply.inputIdentity, "inputIdentity");
  validateRecipient(input.recipient);
  validateReference(input.reference);

  const payloads: TelegramPayload[] = [];
  for (const part of input.reply.parts) {
    switch (part.kind) {
      case "text": {
        validateNonEmpty(part.text, "text");
        for (const text of splitTelegramText(part.text)) {
          payloads.push({
            kind: "text",
            text,
            disableLinkPreview: part.disableLinkPreview ?? false,
          });
        }
        break;
      }
      case "photo": {
        validateHttpsUrl(part.url, "photo url");
        if (part.caption !== undefined) {
          validateNonEmpty(part.caption, "photo caption");
          validateLimit(
            part.caption,
            TELEGRAM_PHOTO_CAPTION_LIMIT,
            "photo caption",
          );
        }
        payloads.push(
          part.caption === undefined
            ? { kind: "photo", url: part.url }
            : { kind: "photo", url: part.url, caption: part.caption },
        );
        break;
      }
      case "link": {
        validateNonEmpty(part.text, "link text");
        validateNonEmpty(part.buttonLabel, "buttonLabel");
        validateHttpsUrl(part.url, "link url");
        const chunks = splitTelegramText(part.text);
        for (const text of chunks.slice(0, -1)) {
          payloads.push({ kind: "text", text, disableLinkPreview: true });
        }
        const finalText = chunks.at(-1);
        if (finalText === undefined) throw new Error("link text is required");
        payloads.push({
          kind: "link",
          text: finalText,
          buttonLabel: part.buttonLabel,
          url: part.url,
        });
        break;
      }
    }
  }

  if (payloads.length === 0) {
    throw new Error("saved reply must contain at least one deliverable part");
  }

  const deliveryId = telegramDeliveryId(input);
  const parts = payloads.map<TelegramPlannedPart>((payload, partIndex) => ({
    deliveryId,
    partId: `${input.reply.replyId}:telegram:${partIndex}`,
    partIndex,
    replyId: input.reply.replyId,
    inputIdentity: input.reply.inputIdentity,
    recipient: input.recipient,
    reference: { ...input.reference },
    payload,
  }));

  return {
    deliveryId,
    replyId: input.reply.replyId,
    inputIdentity: input.reply.inputIdentity,
    parts,
  };
}

export async function deliverTelegramReply(
  input: DeliverTelegramReplyInput,
): Promise<TelegramDeliveryReport> {
  const plan = planTelegramDelivery(input);
  const receipts: TelegramPartReceipt[] = [];
  const acceptedPartIds = acceptedPrefixPartIds(plan, input.acceptedPrefix);

  for (const part of plan.parts.slice(acceptedPartIds.length)) {
    let receipt: TelegramPartReceipt;
    try {
      receipt = receiptFromResult(part, await input.transport(part));
    } catch {
      receipt = {
        partId: part.partId,
        partIndex: part.partIndex,
        outcome: "unknown",
        reason: "transport_threw",
      };
    }
    receipts.push(receipt);

    if (receipt.outcome !== "accepted") {
      return {
        deliveryId: plan.deliveryId,
        replyId: plan.replyId,
        inputIdentity: plan.inputIdentity,
        outcome: receipt.outcome,
        receipts,
        acceptedPartIds: Object.freeze([...acceptedPartIds]),
        remaining: plan.parts.slice(part.partIndex + 1),
      };
    }
    acceptedPartIds.push(part.partId);
  }

  return {
    deliveryId: plan.deliveryId,
    replyId: plan.replyId,
    inputIdentity: plan.inputIdentity,
    outcome: "accepted",
    receipts,
    acceptedPartIds: Object.freeze([...acceptedPartIds]),
    remaining: [],
  };
}

/** Preserves Unicode while keeping every JavaScript string within the limit. */
export function splitTelegramText(text: string): readonly string[] {
  return splitText(text, TELEGRAM_TEXT_LIMIT);
}

function receiptFromResult(
  part: TelegramPlannedPart,
  result: TelegramTransportResult,
): TelegramPartReceipt {
  if (!result || typeof result !== "object" || !("kind" in result)) {
    return unknownReceipt(part);
  }

  if (result.kind === "accepted") {
    const receiptId = acceptedReceiptId(result.receiptId);
    return receiptId !== undefined
      ? {
          partId: part.partId,
          partIndex: part.partIndex,
          outcome: "accepted",
          receiptId,
        }
      : unknownReceipt(part);
  }

  if (
    (result.kind === "retryable" || result.kind === "refused")
    && result.confirmedNoSend === true
    && typeof result.reason === "string"
    && result.reason.length > 0
  ) {
    return {
      partId: part.partId,
      partIndex: part.partIndex,
      outcome: result.kind,
      reason: result.reason,
    };
  }

  if (result.kind === "unknown") {
    return {
      partId: part.partId,
      partIndex: part.partIndex,
      outcome: "unknown",
      reason: typeof result.reason === "string" && result.reason.length > 0
        ? result.reason
        : "transport_unknown",
    };
  }

  return unknownReceipt(part);
}

function acceptedReceiptId(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : undefined;
}

function unknownReceipt(part: TelegramPlannedPart): TelegramPartReceipt {
  return {
    partId: part.partId,
    partIndex: part.partIndex,
    outcome: "unknown",
    reason: "ambiguous_transport_result",
  };
}

function acceptedPrefixPartIds(
  plan: TelegramDeliveryPlan,
  prefix: DeliverTelegramReplyInput["acceptedPrefix"],
): string[] {
  if (prefix === undefined) return [];
  if (
    !prefix
    || typeof prefix !== "object"
    || prefix.deliveryId !== plan.deliveryId
    || !Array.isArray(prefix.partIds)
    || prefix.partIds.length > plan.parts.length
  ) {
    throw new Error("acceptedPrefix must match the exact current delivery plan");
  }

  for (let index = 0; index < prefix.partIds.length; index += 1) {
    const acceptedPartId = prefix.partIds[index];
    if (
      typeof acceptedPartId !== "string"
      || acceptedPartId !== plan.parts[index]?.partId
    ) {
      throw new Error("acceptedPrefix partIds must be an exact ordered prefix");
    }
  }
  return [...prefix.partIds];
}

function telegramDeliveryId(input: PlanTelegramDeliveryInput): string {
  return JSON.stringify([
    "expert.telegram.delivery",
    1,
    input.reply.replyId,
    input.reply.inputIdentity,
    input.recipient,
    input.reference.replyToMessageId ?? null,
    input.reference.messageThreadId ?? null,
    input.reply.parts.map((part) => {
      switch (part.kind) {
        case "text":
          return ["text", part.text, part.disableLinkPreview ?? false];
        case "photo":
          return ["photo", part.url, part.caption ?? null];
        case "link":
          return ["link", part.text, part.buttonLabel, part.url];
      }
    }),
  ]);
}

function splitText(text: string, limit: number): string[] {
  const codePoints = Array.from(text);
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < codePoints.length) {
    const boundedEnd = findBoundedEnd(codePoints, offset, limit);
    if (boundedEnd === codePoints.length) {
      chunks.push(codePoints.slice(offset).join(""));
      break;
    }
    const splitAt = findPreferredBoundary(codePoints, offset, boundedEnd);
    chunks.push(codePoints.slice(offset, splitAt).join(""));
    offset = splitAt;
  }
  return chunks;
}

function findBoundedEnd(
  codePoints: readonly string[],
  offset: number,
  limit: number,
): number {
  let units = 0;
  let end = offset;
  while (end < codePoints.length) {
    const next = codePoints[end];
    if (next === undefined || units + next.length > limit) break;
    units += next.length;
    end += 1;
  }
  return end;
}

function findPreferredBoundary(
  codePoints: readonly string[],
  offset: number,
  end: number,
): number {
  for (let index = end - 1; index > offset; index -= 1) {
    if (codePoints[index - 1] === "\n" && codePoints[index] === "\n") {
      return index + 1;
    }
  }
  for (let index = end - 1; index >= offset; index -= 1) {
    if (codePoints[index] === "\n") return index + 1;
  }
  for (let index = end - 1; index >= offset; index -= 1) {
    if (codePoints[index] === " ") return index + 1;
  }
  return end;
}

function validateIdentity(value: string, name: string): void {
  validateNonEmpty(value, name);
}

function validateNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
}

function validateLimit(value: string, limit: number, name: string): void {
  if (value.length > limit) {
    throw new Error(`${name} exceeds Telegram's ${limit}-character limit`);
  }
}

function validateHttpsUrl(value: string, name: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
}

function validateRecipient(recipient: string | number): void {
  if (typeof recipient === "string") {
    validateNonEmpty(recipient, "recipient");
    return;
  }
  if (!Number.isSafeInteger(recipient)) {
    throw new Error("recipient must be a non-empty string or safe integer");
  }
}

function validateReference(
  reference: PlanTelegramDeliveryInput["reference"],
): void {
  for (const [name, value] of Object.entries(reference)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
}
