import {
  ZALO_IMAGE_CAPTION_LIMIT,
  ZALO_TEXT_LIMIT,
  type DeliverZaloReplyInput,
  type PlanZaloDeliveryInput,
  type ZaloDeliveryPlan,
  type ZaloDeliveryReport,
  type ZaloPartReceipt,
  type ZaloPayload,
  type ZaloPlannedPart,
  type ZaloTransportResult,
} from "./types.js";

export function planZaloDelivery(
  input: PlanZaloDeliveryInput,
): ZaloDeliveryPlan {
  validateNonEmpty(input.reply.replyId, "replyId");
  validateNonEmpty(input.reply.inputIdentity, "inputIdentity");
  validateNonEmpty(input.threadId, "threadId");
  validateReference(input.reference);

  const payloads: ZaloPayload[] = [];
  for (const part of input.reply.parts) {
    switch (part.kind) {
      case "text": {
        validateNonEmpty(part.text, "text");
        for (const text of splitZaloText(part.text)) {
          payloads.push({ kind: "text", text });
        }
        break;
      }
      case "image": {
        validateHttpsUrl(part.url, "image url");
        if (part.caption !== undefined) {
          validateNonEmpty(part.caption, "image caption");
          validateLimit(part.caption, ZALO_IMAGE_CAPTION_LIMIT, "image caption");
        }
        payloads.push(
          part.caption === undefined
            ? { kind: "image", url: part.url }
            : { kind: "image", url: part.url, caption: part.caption },
        );
        break;
      }
      case "link": {
        validateHttpsUrl(part.url, "link url");
        if (part.label !== undefined) validateNonEmpty(part.label, "link label");
        const rendered = part.label === undefined
          ? part.url
          : `${part.label}\n${part.url}`;
        const chunks = splitZaloText(rendered);
        for (const text of chunks.slice(0, -1)) {
          payloads.push({ kind: "text", text });
        }
        const finalText = chunks.at(-1);
        if (finalText === undefined) throw new Error("link url is required");
        payloads.push({ kind: "link", text: finalText, url: part.url });
        break;
      }
    }
  }

  if (payloads.length === 0) {
    throw new Error("saved reply must contain at least one deliverable part");
  }

  const deliveryId = zaloDeliveryId(input);
  const parts = payloads.map<ZaloPlannedPart>((payload, partIndex) => ({
    deliveryId,
    partId: `${input.reply.replyId}:zalo:${partIndex}`,
    partIndex,
    replyId: input.reply.replyId,
    inputIdentity: input.reply.inputIdentity,
    threadId: input.threadId,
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

export async function deliverZaloReply(
  input: DeliverZaloReplyInput,
): Promise<ZaloDeliveryReport> {
  const plan = planZaloDelivery(input);
  const receipts: ZaloPartReceipt[] = [];
  const acceptedPartIds = acceptedPrefixPartIds(plan, input.acceptedPrefix);

  for (const part of plan.parts.slice(acceptedPartIds.length)) {
    let receipt: ZaloPartReceipt;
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
export function splitZaloText(text: string): readonly string[] {
  return splitText(text, ZALO_TEXT_LIMIT);
}

function receiptFromResult(
  part: ZaloPlannedPart,
  result: ZaloTransportResult,
): ZaloPartReceipt {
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

function unknownReceipt(part: ZaloPlannedPart): ZaloPartReceipt {
  return {
    partId: part.partId,
    partIndex: part.partIndex,
    outcome: "unknown",
    reason: "ambiguous_transport_result",
  };
}

function acceptedPrefixPartIds(
  plan: ZaloDeliveryPlan,
  prefix: DeliverZaloReplyInput["acceptedPrefix"],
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

function zaloDeliveryId(input: PlanZaloDeliveryInput): string {
  return JSON.stringify([
    "expert.zalo.delivery",
    1,
    input.reply.replyId,
    input.reply.inputIdentity,
    input.threadId,
    input.reference.threadType,
    input.reference.replyToMessageId ?? null,
    input.reply.parts.map((part) => {
      switch (part.kind) {
        case "text":
          return ["text", part.text];
        case "image":
          return ["image", part.url, part.caption ?? null];
        case "link":
          return ["link", part.url, part.label ?? null];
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

function validateNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
}

function validateLimit(value: string, limit: number, name: string): void {
  if (value.length > limit) {
    throw new Error(`${name} exceeds Zalo's ${limit}-character limit`);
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

function validateReference(reference: PlanZaloDeliveryInput["reference"]): void {
  if (reference.threadType !== "user" && reference.threadType !== "group") {
    throw new Error("threadType must be user or group");
  }
  if (reference.replyToMessageId !== undefined) {
    validateNonEmpty(reference.replyToMessageId, "replyToMessageId");
  }
}
