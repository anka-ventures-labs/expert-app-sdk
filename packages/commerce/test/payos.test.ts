import { describe, expect, it } from "vitest";
import {
  canonicalizePayosWebhookData,
  classifyPayosReconciliation,
  computePayosPaymentRequestSignature,
  computePayosReceiptSha256,
  computePayosWebhookSignature,
  isPayosRegistrationPing,
  matchPayosAmountAndCurrency,
  normalizePayosStatus,
  verifyPayosWebhookSignature,
} from "../src/payos.js";

describe("@anka-ventures/expert-commerce/payos", () => {
  const checksumKey = "test-payos-checksum-key-0123456789abcdef";

  it("canonicalizes sorted keys and verifies HMAC-SHA256 signatures in constant time", () => {
    const data = {
      orderCode: 987654,
      amount: 199000,
      description: "EXPERT 987654",
      currency: "VND",
      virtualAccountName: null,
      counterAccountBankId: "null",
      items: [{ z: 1, a: 2 }],
    };

    const canonical = canonicalizePayosWebhookData(data);
    expect(canonical).toBe(
      'amount=199000&counterAccountBankId=&currency=VND&description=EXPERT 987654&items=[{"a":2,"z":1}]&orderCode=987654&virtualAccountName=',
    );

    const sig = computePayosWebhookSignature(data, checksumKey);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPayosWebhookSignature(data, sig, checksumKey)).toBe(true);
    expect(verifyPayosWebhookSignature(data, sig.toUpperCase(), checksumKey)).toBe(true);

    // Negative: tampered payload, wrong key, malformed hex, empty key
    expect(
      verifyPayosWebhookSignature({ ...data, amount: 1 }, sig, checksumKey),
    ).toBe(false);
    expect(verifyPayosWebhookSignature(data, sig, "wrong-key")).toBe(false);
    expect(verifyPayosWebhookSignature(data, "not-a-hex-sig", checksumKey)).toBe(false);
    expect(verifyPayosWebhookSignature(data, sig, "")).toBe(false);
  });

  it("signs payment requests and hashes receipts deterministically", () => {
    const sig = computePayosPaymentRequestSignature(
      {
        orderCode: 12345,
        amount: 99000,
        description: "ORDER 12345",
        returnUrl: "https://app.example/return",
        cancelUrl: "https://app.example/cancel",
      },
      checksumKey,
    );
    expect(sig).toMatch(/^[0-9a-f]{64}$/);

    const digestA = computePayosReceiptSha256('{"code":"00"}');
    const digestB = computePayosReceiptSha256(Buffer.from('{"code":"00"}'));
    expect(digestA).toBe(digestB);
    expect(digestA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches amounts/currencies and classifies reconciliation states", () => {
    expect(
      matchPayosAmountAndCurrency({ receivedAmount: 199000, expectedAmount: 199000 }),
    ).toMatchObject({ ok: true, kind: "matched", difference: 0 });
    expect(
      matchPayosAmountAndCurrency({ receivedAmount: 100000, expectedAmount: 199000 }),
    ).toMatchObject({ ok: false, kind: "underpaid", difference: -99000 });
    expect(
      matchPayosAmountAndCurrency({ receivedAmount: 250000, expectedAmount: 199000 }),
    ).toMatchObject({ ok: false, kind: "overpaid", difference: 51000 });
    expect(
      matchPayosAmountAndCurrency({
        receivedAmount: 199000,
        expectedAmount: 199000,
        receivedCurrency: "USD",
        expectedCurrency: "VND",
      }),
    ).toMatchObject({ ok: false, kind: "currency_mismatch" });

    expect(normalizePayosStatus("paid")).toBe("PAID");
    expect(normalizePayosStatus("PROCESSING")).toBe("PENDING");
    expect(normalizePayosStatus("cancelled")).toBe("CANCELLED");
    expect(normalizePayosStatus("EXPIRED")).toBe("EXPIRED");
    expect(normalizePayosStatus("weird")).toBe("UNKNOWN");

    expect(isPayosRegistrationPing({ orderCode: 123, description: "VQRIO123" })).toBe(true);

    expect(
      classifyPayosReconciliation({
        signatureValid: false,
        orderExists: true,
        data: { orderCode: 1, amount: 1000 },
      }),
    ).toMatchObject({ state: "invalid_signature", shouldFulfill: false });

    expect(
      classifyPayosReconciliation({
        signatureValid: true,
        orderExists: false,
        data: { orderCode: 123, description: "VQRIO123", amount: 3000 },
      }),
    ).toMatchObject({ state: "orphan_registration_ping", shouldFulfill: false });

    expect(
      classifyPayosReconciliation({
        signatureValid: true,
        orderExists: false,
        data: { orderCode: 99999, description: "REAL", amount: 50000 },
      }),
    ).toMatchObject({ state: "orphan_unknown_order", shouldFulfill: false });

    expect(
      classifyPayosReconciliation({
        signatureValid: true,
        orderExists: true,
        expectedPaymentLinkId: "link_A",
        data: { orderCode: 99999, paymentLinkId: "link_B", amount: 50000 },
      }),
    ).toMatchObject({ state: "payment_link_mismatch", shouldFulfill: false });

    expect(
      classifyPayosReconciliation({
        signatureValid: true,
        orderExists: true,
        expectedAmount: 199000,
        data: { orderCode: 99999, code: "00", amount: 199000, currency: "VND" },
      }),
    ).toMatchObject({ state: "paid_exact", shouldFulfill: true, requiresIncidentLog: false });

    expect(
      classifyPayosReconciliation({
        signatureValid: true,
        orderExists: true,
        expectedAmount: 199000,
        data: { orderCode: 99999, code: "00", amount: 150000, currency: "VND" },
      }),
    ).toMatchObject({
      state: "paid_amount_mismatch",
      shouldFulfill: false,
      requiresIncidentLog: true,
    });
  });

  it("requires a confirmed payment matched to the order before fulfillment", () => {
    const order = { signatureValid: true, orderExists: true, expectedAmount: 199000, expectedPaymentLinkId: "A" };
    const receipt = { orderCode: 1, amount: 199000, currency: "VND", paymentLinkId: "A", code: "00" };
    for (const change of [
      { code: "01" }, { code: undefined }, { currency: "" }, { paymentLinkId: undefined },
      { status: "PENDING" }, { amount: 200000 }, { amount: 1 }, { amount: [199000] },
    ]) {
      expect(classifyPayosReconciliation({ ...order, data: { ...receipt, ...change } }).shouldFulfill).toBe(false);
    }
    expect(classifyPayosReconciliation({
      ...order, expectedAmount: undefined, data: receipt,
    }).shouldFulfill).toBe(false);
    const poll = { id: "A", orderCode: 1, amount: 199000, status: "PAID", amountPaid: 199000 };
    expect(classifyPayosReconciliation({ ...order, data: poll }).shouldFulfill).toBe(true);
    expect(classifyPayosReconciliation({
      ...order, data: { ...poll, amountPaid: 0 },
    }).shouldFulfill).toBe(false);
    expect(classifyPayosReconciliation({
      ...order, providerStatus: "PAID", data: { ...poll, status: "PENDING" },
    }).shouldFulfill).toBe(false);
  });
});
