import { describe, expect, it } from "vitest";
import {
  authorizeConsoleRequest,
  computePnlReport,
  createSharedSnapshotCache,
  formatPct,
  formatVnd,
} from "../src/index.js";

describe("@anka-ventures/expert-console", () => {
  it("enforces staff capability RBAC with typed ConsoleError", () => {
    const anon = authorizeConsoleRequest(null, "pnl:view", "tr_1");
    expect(anon.ok).toBe(false);
    if (!anon.ok) {
      expect(anon.status).toBe(401);
      expect(anon.body.code).toBe("unauthorized");
    }

    const support = authorizeConsoleRequest(
      {
        accountId: "acc_sup",
        email: "sup@nobitax.test",
        displayName: "Support",
        role: "support",
      },
      "pnl:view",
      "tr_2",
    );
    expect(support.ok).toBe(false);
    if (!support.ok) {
      expect(support.status).toBe(403);
      expect(support.body.code).toBe("forbidden");
    }

    const owner = authorizeConsoleRequest(
      {
        accountId: "acc_own",
        email: "owner@nobitax.test",
        displayName: "Owner",
        role: "owner",
      },
      "pnl:view",
      "tr_3",
    );
    expect(owner.ok).toBe(true);
  });

  it("computes exact integer-VND P&L across revenue, refunds, LLM cost, and fixed costs", () => {
    const report = computePnlReport({
      period: "7d",
      nowIso: "2026-12-13T14:00:00Z",
      fxRateVndPerUsd: 25_000,
      orders: [
        {
          orderId: "ord_1",
          sku: "risk_audit",
          skuLabel: "Rà soát rủi ro",
          amountVnd: 190_000,
          feeVnd: 2_000,
          status: "paid",
          accountId: "acc_1",
          occurredAt: "2026-12-13T10:00:00Z",
        },
        {
          orderId: "ord_2",
          sku: "msg_20",
          skuLabel: "Mở khóa 20 tin",
          amountVnd: 70_000,
          status: "paid",
          accountId: "acc_2",
          occurredAt: "2026-12-12T10:00:00Z",
        },
        {
          orderId: "ord_3",
          sku: "msg_20",
          amountVnd: 70_000,
          status: "refunded",
          accountId: "acc_3",
          occurredAt: "2026-12-12T12:00:00Z",
        },
      ],
      llmUsage: [
        {
          model: "openai/gpt-6-luna",
          promptTokens: 2_000,
          completionTokens: 500,
          cachedTokens: 1_000,
          costUsd: 0.2,
          occurredAt: "2026-12-13T10:05:00Z",
        },
      ],
      fixedCosts: [{ id: "asus", label: "Self-hosted Asus", monthlyVnd: 0 }],
    });

    expect(report.revenue.grossVnd).toBe(260_000);
    expect(report.revenue.refundsVnd).toBe(70_000);
    expect(report.revenue.paymentFeesVnd).toBe(2_000);
    expect(report.revenue.netVnd).toBe(188_000);
    expect(report.costs.llmTotalVnd).toBe(5_000);
    expect(report.margin.grossProfitVnd).toBe(183_000);
    expect(report.margin.grossMarginPct).toBe(97.3);
    expect(report.daily).toHaveLength(7);
    expect(formatVnd(report.margin.grossProfitVnd)).toBe("183.000đ");
    expect(formatPct(report.margin.grossMarginPct)).toBe("97.3%");
  });

  it("coalesces in-flight shared snapshots and evicts failures", async () => {
    const cache = createSharedSnapshotCache(60_000);
    let calls = 0;
    const [a, b] = await Promise.all([
      cache.getOrLoad("snap", async () => {
        calls += 1;
        return { ok: true, calls };
      }),
      cache.getOrLoad("snap", async () => {
        calls += 1;
        return { ok: true, calls };
      }),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);

    await expect(
      cache.getOrLoad("err", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const recovered = await cache.getOrLoad("err", async () => "ok");
    expect(recovered).toBe("ok");
  });
});
