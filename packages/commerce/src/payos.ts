import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function sortObjectByKeys(value: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = value[key];
  return sorted;
}

function serializePayosValue(value: unknown): string {
  if (value === null || value === undefined || value === "undefined" || value === "null") return "";
  if (Array.isArray(value)) {
    return JSON.stringify(
      value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sortObjectByKeys(item as Record<string, unknown>)
          : item,
      ),
    );
  }
  return typeof value === "object" ? JSON.stringify(sortObjectByKeys(value as Record<string, unknown>)) : String(value);
}

/**
 * Exact PayOS v2 webhook canonicalization: ASCII-sorted top-level keys joined
 * with `&` (`key=value`, no URL encoding). `null`, `undefined`, `"null"`, and
 * `"undefined"` normalize to empty string `""`.
 */
export function canonicalizePayosWebhookData(data: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(data).sort();
  let out = "";
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const val = data[key];
    if (val === undefined) continue;
    if (out.length > 0) out += "&";
    out += `${key}=${serializePayosValue(val)}`;
  }
  return out;
}

/** Compute HMAC-SHA256 hex signature for PayOS webhook `data`. */
export function computePayosWebhookSignature(
  data: Readonly<Record<string, unknown>>,
  checksumKey: string,
): string {
  const key = checksumKey.trim();
  if (!key) throw new TypeError("PayOS checksumKey must be a non-empty string");
  return createHmac("sha256", key).update(canonicalizePayosWebhookData(data), "utf8").digest("hex");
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
  if (!key || supplied.length !== 64 || !SHA256_HEX_PATTERN.test(supplied)) return false;
  const expectedBuf = createHmac("sha256", key).update(canonicalizePayosWebhookData(data), "utf8").digest();
  const actualBuf = Buffer.from(supplied, "hex");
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
  if (!key) throw new TypeError("PayOS checksumKey must be a non-empty string");
  const canonical = `amount=${input.amount}&cancelUrl=${input.cancelUrl}&description=${input.description}&orderCode=${input.orderCode}&returnUrl=${input.returnUrl}`;
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

/** Compute SHA-256 hex digest of a raw webhook or reconciliation receipt payload. */
export function computePayosReceiptSha256(rawPayload: string | Uint8Array): string {
  return typeof rawPayload === "string"
    ? createHash("sha256").update(rawPayload, "utf8").digest("hex")
    : createHash("sha256").update(rawPayload).digest("hex");
}

export type NormalizedPayosStatus = "PAID" | "PENDING" | "CANCELLED" | "EXPIRED" | "UNKNOWN";

export function normalizePayosStatus(status: string | null | undefined): NormalizedPayosStatus {
  const normalized = String(status ?? "").trim().toUpperCase();
  if (normalized === "PAID") return "PAID";
  if (normalized === "PENDING" || normalized === "PROCESSING" || normalized === "UNDERPAID") return "PENDING";
  if (normalized === "CANCELLED" || normalized === "CANCELED") return "CANCELLED";
  if (normalized === "EXPIRED") return "EXPIRED";
  return "UNKNOWN";
}

export function isPayosRegistrationPing(data: Readonly<Record<string, unknown>>): boolean {
  return String(data.orderCode ?? "").trim() === "123" && String(data.description ?? "").trim() === "VQRIO123";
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

/** Compare received PayOS amount and currency against the local expected order. */
export function matchPayosAmountAndCurrency(input: {
  readonly receivedAmount: number;
  readonly expectedAmount: number;
  readonly receivedCurrency?: string | null | undefined;
  readonly expectedCurrency?: string | undefined;
}): PayosAmountMatchResult {
  const expectedCurrency = (input.expectedCurrency ?? "VND").trim().toUpperCase();
  const receivedCurrency = (input.receivedCurrency?.trim() || expectedCurrency).toUpperCase();
  const { expectedAmount, receivedAmount } = input;
  const rawDiff = receivedAmount - expectedAmount;

  if (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0 || !Number.isSafeInteger(receivedAmount) || receivedAmount <= 0) {
    return {
      ok: false,
      kind: "invalid_amount",
      expectedAmount,
      receivedAmount,
      difference: Number.isFinite(rawDiff) ? rawDiff : 0,
      expectedCurrency,
      receivedCurrency,
    };
  }
  const kind: PayosAmountMatchKind =
    receivedCurrency !== expectedCurrency
      ? "currency_mismatch"
      : rawDiff === 0
        ? "matched"
        : rawDiff < 0
          ? "underpaid"
          : "overpaid";
  return {
    ok: kind === "matched",
    kind,
    expectedAmount,
    receivedAmount,
    difference: rawDiff,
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

function decision(
  state: PayosReconciliationState,
  shouldFulfill: boolean,
  requiresIncidentLog: boolean,
  amountMatch?: PayosAmountMatchResult,
): PayosReconciliationDecision {
  return amountMatch === undefined
    ? { state, shouldFulfill, requiresIncidentLog }
    : { state, shouldFulfill, requiresIncidentLog, amountMatch };
}

/** Pure deterministic PayOS webhook / polling reconciliation state classifier. */
export function classifyPayosReconciliation(input: PayosReconciliationInput): PayosReconciliationDecision {
  if (input.signatureValid !== true) return decision("invalid_signature", false, true);
  if (isPayosRegistrationPing(input.data)) return decision("orphan_registration_ping", false, true);
  if (!input.orderExists) return decision("orphan_unknown_order", false, true);

  const statusValue = input.providerStatus ?? input.data.status;
  const polling = statusValue != null;
  const paymentLinkId = input.data.paymentLinkId ?? (polling ? input.data.id : null);
  if (
    input.expectedPaymentLinkId &&
    (typeof paymentLinkId !== "string" || !paymentLinkId.trim() || paymentLinkId.trim() !== input.expectedPaymentLinkId.trim())
  ) {
    return decision("payment_link_mismatch", false, true);
  }
  if ((!polling || input.data.code !== undefined) && input.data.code !== "00") {
    return decision("unknown", false, true);
  }
  if (polling) {
    const status = normalizePayosStatus(typeof statusValue === "string" ? statusValue : null);
    if (
      input.data.status !== undefined &&
      (typeof input.data.status !== "string" || normalizePayosStatus(input.data.status) !== status)
    ) {
      return decision("unknown", false, true);
    }
    if (status === "PENDING") return decision("pending", false, false);
    if (status === "CANCELLED") return decision("cancelled", false, false);
    if (status === "EXPIRED") return decision("expired", false, false);
    if (status === "UNKNOWN") return decision("unknown", false, true);
  }

  const receivedAmount = polling && input.data.amountPaid !== undefined ? input.data.amountPaid : input.data.amount;
  if (typeof receivedAmount !== "number" || !Number.isSafeInteger(receivedAmount) || receivedAmount <= 0) {
    return decision("no_payment", false, false);
  }
  if (input.expectedAmount === undefined) return decision("unknown", false, true);

  const receivedCurrency = polling && input.data.currency === undefined ? "VND" : input.data.currency;
  if (typeof receivedCurrency !== "string" || !receivedCurrency.trim()) {
    return decision("paid_currency_mismatch", false, true);
  }

  const amountMatch = matchPayosAmountAndCurrency({
    receivedAmount,
    expectedAmount: input.expectedAmount,
    receivedCurrency,
    expectedCurrency: input.expectedCurrency,
  });
  if (amountMatch.kind === "matched") return decision("paid_exact", true, false, amountMatch);
  if (amountMatch.kind === "currency_mismatch") return decision("paid_currency_mismatch", false, true, amountMatch);
  return decision("paid_amount_mismatch", false, true, amountMatch);
}
