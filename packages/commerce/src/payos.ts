import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function sortObjectByKeys(value: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = value[key];
  }
  return sorted;
}

function serializePayosValue(value: unknown): string {
  if (
    value === null ||
    value === undefined ||
    value === "undefined" ||
    value === "null"
  ) {
    return "";
  }
  if (Array.isArray(value)) {
    return JSON.stringify(
      value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sortObjectByKeys(item as Record<string, unknown>)
          : item,
      ),
    );
  }
  if (typeof value === "object") {
    return JSON.stringify(sortObjectByKeys(value as Record<string, unknown>));
  }
  return String(value);
}

/**
 * Exact PayOS v2 webhook canonicalization: ASCII-sorted top-level keys joined
 * with `&` (`key=value`, no URL encoding). `null`, `undefined`, `"null"`, and
 * `"undefined"` normalize to empty string `""`.
 */
export function canonicalizePayosWebhookData(
  data: Readonly<Record<string, unknown>>,
): string {
  return Object.keys(data)
    .sort()
    .filter((key) => data[key] !== undefined)
    .map((key) => `${key}=${serializePayosValue(data[key])}`)
    .join("&");
}

/**
 * Compute HMAC-SHA256 hex signature for PayOS webhook `data`.
 */
export function computePayosWebhookSignature(
  data: Readonly<Record<string, unknown>>,
  checksumKey: string,
): string {
  const key = checksumKey.trim();
  if (!key) {
    throw new TypeError("PayOS checksumKey must be a non-empty string");
  }
  const canonical = canonicalizePayosWebhookData(data);
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

/**
 * Constant-time PayOS webhook HMAC-SHA256 signature verification.
 * Fails closed on empty key, malformed signature hex, or digest mismatch.
 */
export function verifyPayosWebhookSignature(
  data: Readonly<Record<string, unknown>>,
  providedSignature: string | null | undefined,
  checksumKey: string | null | undefined,
): boolean {
  if (typeof checksumKey !== "string" || typeof providedSignature !== "string") return false;
  const key = checksumKey.trim();
  const supplied = providedSignature.trim();
  if (!key || !supplied || !SHA256_HEX_PATTERN.test(supplied)) {
    return false;
  }
  const expected = computePayosWebhookSignature(data, key);
  const actualBuf = Buffer.from(supplied.toLowerCase(), "utf8");
  const expectedBuf = Buffer.from(expected.toLowerCase(), "utf8");
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Compute HMAC-SHA256 hex signature for a PayOS payment-link creation request
 * using PayOS's exact five-field canonical order.
 */
export function computePayosPaymentRequestSignature(
  input: {
    readonly amount: number;
    readonly cancelUrl: string;
    readonly description: string;
    readonly orderCode: number | string;
    readonly returnUrl: string;
  },
  checksumKey: string,
): string {
  const key = checksumKey.trim();
  if (!key) {
    throw new TypeError("PayOS checksumKey must be a non-empty string");
  }
  const canonical = [
    `amount=${input.amount}`,
    `cancelUrl=${input.cancelUrl}`,
    `description=${input.description}`,
    `orderCode=${input.orderCode}`,
    `returnUrl=${input.returnUrl}`,
  ].join("&");
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

/**
 * Compute SHA-256 hex digest of a raw webhook or reconciliation receipt payload.
 */
export function computePayosReceiptSha256(
  rawPayload: string | Uint8Array,
): string {
  return typeof rawPayload === "string"
    ? createHash("sha256").update(rawPayload, "utf8").digest("hex")
    : createHash("sha256").update(rawPayload).digest("hex");
}

export type NormalizedPayosStatus =
  | "PAID"
  | "PENDING"
  | "CANCELLED"
  | "EXPIRED"
  | "UNKNOWN";

export function normalizePayosStatus(
  status: string | null | undefined,
): NormalizedPayosStatus {
  const normalized = String(status ?? "").trim().toUpperCase();
  if (normalized === "PAID") return "PAID";
  if (
    normalized === "PENDING" ||
    normalized === "PROCESSING" ||
    normalized === "UNDERPAID"
  ) {
    return "PENDING";
  }
  if (normalized === "CANCELLED" || normalized === "CANCELED") {
    return "CANCELLED";
  }
  if (normalized === "EXPIRED") return "EXPIRED";
  return "UNKNOWN";
}

export function isPayosRegistrationPing(
  data: Readonly<Record<string, unknown>>,
): boolean {
  const orderCode = String(data.orderCode ?? "").trim();
  const description = String(data.description ?? "").trim();
  return orderCode === "123" && description === "VQRIO123";
}

export type PayosAmountMatchKind =
  | "matched"
  | "underpaid"
  | "overpaid"
  | "currency_mismatch"
  | "invalid_amount";

export interface PayosAmountMatchResult {
  readonly ok: boolean;
  readonly kind: PayosAmountMatchKind;
  readonly expectedAmount: number;
  readonly receivedAmount: number;
  readonly difference: number;
  readonly expectedCurrency: string;
  readonly receivedCurrency: string;
}

/**
 * Compare received PayOS amount and currency against the local expected order.
 */
export function matchPayosAmountAndCurrency(input: {
  readonly receivedAmount: number;
  readonly expectedAmount: number;
  readonly receivedCurrency?: string | null | undefined;
  readonly expectedCurrency?: string | undefined;
}): PayosAmountMatchResult {
  const expectedCurrency = (input.expectedCurrency ?? "VND").trim().toUpperCase();
  const receivedCurrency = (
    input.receivedCurrency?.trim() || expectedCurrency
  ).toUpperCase();

  if (
    !Number.isSafeInteger(input.expectedAmount) ||
    input.expectedAmount <= 0 ||
    !Number.isSafeInteger(input.receivedAmount) ||
    input.receivedAmount <= 0
  ) {
    return {
      ok: false,
      kind: "invalid_amount",
      expectedAmount: input.expectedAmount,
      receivedAmount: input.receivedAmount,
      difference: Number.isFinite(input.receivedAmount - input.expectedAmount)
        ? input.receivedAmount - input.expectedAmount
        : 0,
      expectedCurrency,
      receivedCurrency,
    };
  }

  const difference = input.receivedAmount - input.expectedAmount;
  if (receivedCurrency !== expectedCurrency) {
    return {
      ok: false,
      kind: "currency_mismatch",
      expectedAmount: input.expectedAmount,
      receivedAmount: input.receivedAmount,
      difference,
      expectedCurrency,
      receivedCurrency,
    };
  }

  if (difference === 0) {
    return {
      ok: true,
      kind: "matched",
      expectedAmount: input.expectedAmount,
      receivedAmount: input.receivedAmount,
      difference: 0,
      expectedCurrency,
      receivedCurrency,
    };
  }

  return {
    ok: false,
    kind: difference < 0 ? "underpaid" : "overpaid",
    expectedAmount: input.expectedAmount,
    receivedAmount: input.receivedAmount,
    difference,
    expectedCurrency,
    receivedCurrency,
  };
}

export type PayosReconciliationState =
  | "invalid_signature"
  | "orphan_registration_ping"
  | "orphan_unknown_order"
  | "payment_link_mismatch"
  | "no_payment"
  | "paid_exact"
  | "paid_amount_mismatch"
  | "paid_currency_mismatch"
  | "pending"
  | "cancelled"
  | "expired"
  | "unknown";

export interface PayosReconciliationInput {
  readonly signatureValid: boolean;
  readonly orderExists: boolean;
  readonly data: Readonly<Record<string, unknown>>;
  readonly expectedAmount?: number | undefined;
  readonly expectedCurrency?: string | undefined;
  readonly expectedPaymentLinkId?: string | null | undefined;
  readonly providerStatus?: string | null | undefined;
}

export interface PayosReconciliationDecision {
  readonly state: PayosReconciliationState;
  readonly shouldFulfill: boolean;
  readonly requiresIncidentLog: boolean;
  readonly amountMatch?: PayosAmountMatchResult | undefined;
}

/**
 * Pure deterministic PayOS webhook / polling reconciliation state classifier.
 */
export function classifyPayosReconciliation(
  input: PayosReconciliationInput,
): PayosReconciliationDecision {
  if (input.signatureValid !== true) {
    return {
      state: "invalid_signature",
      shouldFulfill: false,
      requiresIncidentLog: true,
    };
  }

  if (isPayosRegistrationPing(input.data)) {
    return {
      state: "orphan_registration_ping",
      shouldFulfill: false,
      requiresIncidentLog: true,
    };
  }

  const statusValue = input.providerStatus ?? input.data.status;
  const polling = statusValue != null;
  const paymentLinkId = input.data.paymentLinkId ?? (polling ? input.data.id : null);

  if (!input.orderExists) {
    return {
      state: "orphan_unknown_order",
      shouldFulfill: false,
      requiresIncidentLog: true,
    };
  }

  if (
    input.expectedPaymentLinkId &&
    (typeof paymentLinkId !== "string" || !paymentLinkId.trim() ||
      paymentLinkId.trim() !== input.expectedPaymentLinkId.trim())
  ) {
    return {
      state: "payment_link_mismatch",
      shouldFulfill: false,
      requiresIncidentLog: true,
    };
  }

  // A valid signature also authenticates unsuccessful and pending responses.
  if ((!polling || input.data.code !== undefined) && input.data.code !== "00") {
    return { state: "unknown", shouldFulfill: false, requiresIncidentLog: true };
  }
  if (polling) {
    const status = normalizePayosStatus(typeof statusValue === "string" ? statusValue : null);
    if (input.data.status !== undefined &&
      (typeof input.data.status !== "string" || normalizePayosStatus(input.data.status) !== status)) {
      return { state: "unknown", shouldFulfill: false, requiresIncidentLog: true };
    }
    if (status === "PENDING") {
      return { state: "pending", shouldFulfill: false, requiresIncidentLog: false };
    }
    if (status === "CANCELLED") {
      return { state: "cancelled", shouldFulfill: false, requiresIncidentLog: false };
    }
    if (status === "EXPIRED") {
      return { state: "expired", shouldFulfill: false, requiresIncidentLog: false };
    }
    if (status === "UNKNOWN") {
      return { state: "unknown", shouldFulfill: false, requiresIncidentLog: true };
    }
  }

  // Payment-link polling reports the requested amount separately from funds received.
  const receivedAmount = polling && input.data.amountPaid !== undefined
    ? input.data.amountPaid : input.data.amount;
  if (typeof receivedAmount !== "number" || !Number.isSafeInteger(receivedAmount) || receivedAmount <= 0) {
    return {
      state: "no_payment",
      shouldFulfill: false,
      requiresIncidentLog: false,
    };
  }

  if (input.expectedAmount === undefined) {
    return { state: "unknown", shouldFulfill: false, requiresIncidentLog: true };
  }
  // The payment-link lookup omits currency for VND. Webhooks include it.
  const receivedCurrency = polling && input.data.currency === undefined ? "VND" : input.data.currency;
  if (typeof receivedCurrency !== "string" || !receivedCurrency.trim()) {
    return { state: "paid_currency_mismatch", shouldFulfill: false, requiresIncidentLog: true };
  }

  const amountMatch = matchPayosAmountAndCurrency({
    receivedAmount,
    expectedAmount: input.expectedAmount,
    receivedCurrency,
    expectedCurrency: input.expectedCurrency,
  });

  if (amountMatch.kind === "matched") {
    return {
      state: "paid_exact",
      shouldFulfill: true,
      requiresIncidentLog: false,
      amountMatch,
    };
  }
  if (amountMatch.kind === "currency_mismatch") {
    return {
      state: "paid_currency_mismatch",
      shouldFulfill: false,
      requiresIncidentLog: true,
      amountMatch,
    };
  }

  return {
    state: "paid_amount_mismatch",
    shouldFulfill: false,
    requiresIncidentLog: true,
    amountMatch,
  };
}
