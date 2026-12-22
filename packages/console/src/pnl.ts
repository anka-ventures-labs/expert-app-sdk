import type {
  PnlDailyPoint,
  PnlFixedCostInput,
  PnlLlmUsageInput,
  PnlModelCostBreakdown,
  PnlOrderInput,
  PnlPeriod,
  PnlReport,
  PnlSkuBreakdown,
} from "./types.js";

const DEFAULT_FX_VND_PER_USD = 25_500;
const DEFAULT_TIMEZONE = "Asia/Ho_Chi_Minh";

export function periodToDays(period: PnlPeriod): number {
  if (period === "7d") return 7;
  if (period === "90d") return 90;
  return 30;
}

/**
 * Formats an ISO timestamp into `YYYY-MM-DD` in a fixed UTC offset (default +07:00 Vietnam).
 */
export function isoToLocalDay(iso: string, offsetMinutes: number = 420): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "1970-01-01";
  const shifted = new Date(ms + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function listRecentLocalDays(
  days: number,
  nowIso: string,
  offsetMinutes: number = 420,
): string[] {
  const nowMs = Date.parse(nowIso);
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const t = new Date(safeNow - i * 86_400_000).toISOString();
    out.push(isoToLocalDay(t, offsetMinutes));
  }
  return out;
}

export interface ComputePnlInput {
  readonly period: PnlPeriod;
  readonly nowIso?: string;
  readonly timezone?: string;
  readonly timezoneOffsetMinutes?: number;
  readonly fxRateVndPerUsd?: number;
  readonly orders: readonly PnlOrderInput[];
  readonly llmUsage: readonly PnlLlmUsageInput[];
  readonly fixedCosts?: readonly PnlFixedCostInput[];
}

/**
 * Pure integer-VND P&L calculator shared by every expert app's Mission Control.
 * Computes revenue, refunds, payment fees, LLM API cost by model, amortized fixed costs,
 * gross/net margins, unit economics, and daily time series with zero floating-point drift.
 */
export function computePnlReport(input: ComputePnlInput): PnlReport {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const days = periodToDays(input.period);
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  const offsetMinutes = input.timezoneOffsetMinutes ?? 420;
  const fxRate = input.fxRateVndPerUsd ?? DEFAULT_FX_VND_PER_USD;

  const dayList = listRecentLocalDays(days, nowIso, offsetMinutes);
  const daySet = new Set(dayList);
  const dailyMap = new Map<
    string,
    { revenueVnd: number; llmCostVnd: number; orders: number; llmCalls: number }
  >();
  for (const day of dayList) {
    dailyMap.set(day, { revenueVnd: 0, llmCostVnd: 0, orders: 0, llmCalls: 0 });
  }

  let grossVnd = 0;
  let refundsVnd = 0;
  let paymentFeesVnd = 0;
  let paidOrders = 0;
  const payerSet = new Set<string>();
  const skuMap = new Map<
    string,
    { label: string; orders: number; grossVnd: number; refundsVnd: number }
  >();

  for (const order of input.orders) {
    const day = isoToLocalDay(order.occurredAt, offsetMinutes);
    if (!daySet.has(day)) continue;
    const amount = Math.max(0, Math.round(order.amountVnd));
    const fee = Math.max(0, Math.round(order.feeVnd ?? 0));
    const skuBucket = skuMap.get(order.sku) ?? {
      label: order.skuLabel ?? order.sku,
      orders: 0,
      grossVnd: 0,
      refundsVnd: 0,
    };
    const dailyBucket = dailyMap.get(day)!;

    if (order.status === "paid") {
      grossVnd += amount;
      paymentFeesVnd += fee;
      paidOrders += 1;
      payerSet.add(order.accountId);
      skuBucket.orders += 1;
      skuBucket.grossVnd += amount;
      dailyBucket.revenueVnd += amount - fee;
      dailyBucket.orders += 1;
    } else if (order.status === "refunded") {
      refundsVnd += amount;
      skuBucket.refundsVnd += amount;
      dailyBucket.revenueVnd -= amount;
    }
    skuMap.set(order.sku, skuBucket);
  }

  let llmTotalUsd = 0;
  let llmTotalVnd = 0;
  let llmCalls = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCachedTokens = 0;
  const modelMap = new Map<
    string,
    {
      calls: number;
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
      costVnd: number;
    }
  >();

  for (const usage of input.llmUsage) {
    const day = isoToLocalDay(usage.occurredAt, offsetMinutes);
    if (!daySet.has(day)) continue;
    const costUsd = Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0;
    const costVnd =
      typeof usage.costVnd === "number" && Number.isFinite(usage.costVnd)
        ? Math.max(0, Math.round(usage.costVnd))
        : Math.round(costUsd * fxRate);
    const promptTokens = Math.max(0, Math.round(usage.promptTokens));
    const completionTokens = Math.max(0, Math.round(usage.completionTokens));
    const cachedTokens = Math.max(0, Math.round(usage.cachedTokens ?? 0));

    llmTotalUsd += costUsd;
    llmTotalVnd += costVnd;
    llmCalls += 1;
    totalPromptTokens += promptTokens;
    totalCompletionTokens += completionTokens;
    totalCachedTokens += cachedTokens;

    const bucket = modelMap.get(usage.model) ?? {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      costVnd: 0,
    };
    bucket.calls += 1;
    bucket.promptTokens += promptTokens;
    bucket.completionTokens += completionTokens;
    bucket.cachedTokens += cachedTokens;
    bucket.costUsd += costUsd;
    bucket.costVnd += costVnd;
    modelMap.set(usage.model, bucket);

    const dailyBucket = dailyMap.get(day)!;
    dailyBucket.llmCostVnd += costVnd;
    dailyBucket.llmCalls += 1;
  }

  const monthlyFixedVnd = (input.fixedCosts ?? []).reduce(
    (sum, item) => sum + Math.max(0, Math.round(item.monthlyVnd)),
    0,
  );
  const fixedAmortizedVnd = Math.round((monthlyFixedVnd * days) / 30);

  const netRevenueVnd = grossVnd - refundsVnd - paymentFeesVnd;
  const grossProfitVnd = netRevenueVnd - llmTotalVnd;
  const totalCostsVnd = llmTotalVnd + fixedAmortizedVnd;
  const netProfitVnd = netRevenueVnd - totalCostsVnd;

  const bySku: PnlSkuBreakdown[] = [...skuMap.entries()]
    .map(([sku, item]) => ({
      sku,
      label: item.label,
      orders: item.orders,
      grossVnd: item.grossVnd,
      refundsVnd: item.refundsVnd,
      netVnd: item.grossVnd - item.refundsVnd,
    }))
    .sort((a, b) => b.netVnd - a.netVnd);

  const byModel: PnlModelCostBreakdown[] = [...modelMap.entries()]
    .map(([model, item]) => ({
      model,
      calls: item.calls,
      promptTokens: item.promptTokens,
      completionTokens: item.completionTokens,
      cachedTokens: item.cachedTokens,
      costUsd: Number(item.costUsd.toFixed(6)),
      costVnd: item.costVnd,
    }))
    .sort((a, b) => b.costVnd - a.costVnd);

  const daily: PnlDailyPoint[] = dayList.map((day) => {
    const b = dailyMap.get(day)!;
    return {
      day,
      revenueVnd: b.revenueVnd,
      llmCostVnd: b.llmCostVnd,
      netVnd: b.revenueVnd - b.llmCostVnd,
      orders: b.orders,
      llmCalls: b.llmCalls,
    };
  });

  const uniquePayers = payerSet.size;

  return {
    generatedAt: nowIso,
    period: input.period,
    days,
    timezone,
    fxRateVndPerUsd: fxRate,
    revenue: {
      grossVnd,
      refundsVnd,
      paymentFeesVnd,
      netVnd: netRevenueVnd,
      paidOrders,
      uniquePayers,
      bySku,
    },
    costs: {
      llmTotalUsd: Number(llmTotalUsd.toFixed(6)),
      llmTotalVnd,
      llmCalls,
      totalPromptTokens,
      totalCompletionTokens,
      totalCachedTokens,
      fixedAmortizedVnd,
      totalCostsVnd,
      byModel,
    },
    margin: {
      grossProfitVnd,
      grossMarginPct:
        netRevenueVnd > 0
          ? Number(((grossProfitVnd / netRevenueVnd) * 100).toFixed(1))
          : null,
      netProfitVnd,
      netMarginPct:
        netRevenueVnd > 0
          ? Number(((netProfitVnd / netRevenueVnd) * 100).toFixed(1))
          : null,
      arpuVnd: uniquePayers > 0 ? Math.round(netRevenueVnd / uniquePayers) : null,
      llmCostPerCallVnd: llmCalls > 0 ? Math.round(llmTotalVnd / llmCalls) : null,
      llmCostPerPaidOrderVnd:
        paidOrders > 0 ? Math.round(llmTotalVnd / paidOrders) : null,
    },
    daily,
  };
}
