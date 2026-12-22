export type ConsoleRole = "owner" | "operator" | "analyst" | "support";

export type ConsoleCapability =
  | "console:overview"
  | "pnl:view"
  | "users:view"
  | "purchases:view"
  | "attention:view"
  | "referrals:view"
  | "analytics:view";

export interface StaffPrincipal {
  readonly accountId: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: ConsoleRole;
  readonly extraCapabilities?: readonly ConsoleCapability[];
}

export type ConsoleErrorCode =
  | "unauthorized"
  | "forbidden"
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "internal";

export interface ConsoleError {
  readonly error: string;
  readonly code: ConsoleErrorCode;
  readonly traceId: string;
}

export interface FeatureTile {
  readonly key: string;
  readonly label: string;
  readonly today: number;
  readonly total: number;
  readonly failed: number;
  readonly pending: number;
}

export interface ConsoleSnapshot {
  readonly generatedAt: string;
  readonly timezone: string;
  readonly windowStart: string;
  readonly stats: {
    readonly users: number;
    readonly newToday: number;
    readonly newThisWeek: number;
    readonly activeToday: number;
    readonly messagesToday: number;
    readonly paidUsersToday: number;
    readonly revenueTodayVnd: number;
    readonly paidTransactionsToday: number;
    readonly llmCostTodayVnd: number;
    readonly grossMarginTodayVnd: number;
  };
  readonly features: readonly FeatureTile[];
  readonly attentionCount: number;
}

export type AttentionSeverity = "critical" | "warning" | "info";

export type AttentionCategory =
  | "stuck_deliverable"
  | "failed_turn"
  | "payment_uncertain"
  | "consent_pending"
  | "worker_health"
  | "custom";

export interface AttentionItem {
  readonly id: string;
  readonly severity: AttentionSeverity;
  readonly category: AttentionCategory;
  readonly title: string;
  readonly detail: string;
  readonly accountId?: string;
  readonly createdAt: string;
  readonly href?: string;
}

export interface ConsolePurchaseRow {
  readonly orderId: string;
  readonly orderCode?: string | number;
  readonly accountId: string;
  readonly userName: string;
  readonly userEmail: string;
  readonly sku: string;
  readonly amountVnd: number;
  readonly status: "pending" | "paid" | "refunded" | "cancelled" | "failed";
  readonly createdAt: string;
  readonly paidAt?: string | null;
}

export interface ConsoleUserRow {
  readonly accountId: string;
  readonly displayName: string;
  readonly email: string;
  readonly createdAt: string;
  readonly entityCount: number;
  readonly turnCount: number;
  readonly paidBalance: number;
  readonly totalSpentVnd: number;
  readonly memoryConsentOn: boolean;
  readonly lastActiveAt: string | null;
}

export interface ConsoleReferralRow {
  readonly referrerAccountId: string;
  readonly referrerName: string;
  readonly referralCode: string;
  readonly referredCount: number;
  readonly rewardedCount: number;
  readonly bonusMessagesGranted: number;
}

export interface ConsoleFunnelStep {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly conversionFromPrevPct: number | null;
}

export type PnlPeriod = "7d" | "30d" | "90d";

export interface PnlOrderInput {
  readonly orderId: string;
  readonly sku: string;
  readonly skuLabel?: string;
  readonly amountVnd: number;
  readonly feeVnd?: number;
  readonly status: "paid" | "refunded";
  readonly accountId: string;
  readonly occurredAt: string;
}

export interface PnlLlmUsageInput {
  readonly model: string;
  readonly purpose?: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens?: number;
  readonly costUsd: number;
  readonly costVnd?: number;
  readonly accountId?: string;
  readonly occurredAt: string;
}

export interface PnlFixedCostInput {
  readonly id: string;
  readonly label: string;
  readonly monthlyVnd: number;
}

export interface PnlSkuBreakdown {
  readonly sku: string;
  readonly label: string;
  readonly orders: number;
  readonly grossVnd: number;
  readonly refundsVnd: number;
  readonly netVnd: number;
}

export interface PnlModelCostBreakdown {
  readonly model: string;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly costUsd: number;
  readonly costVnd: number;
}

export interface PnlDailyPoint {
  readonly day: string;
  readonly revenueVnd: number;
  readonly llmCostVnd: number;
  readonly netVnd: number;
  readonly orders: number;
  readonly llmCalls: number;
}

export interface PnlReport {
  readonly generatedAt: string;
  readonly period: PnlPeriod;
  readonly days: number;
  readonly timezone: string;
  readonly fxRateVndPerUsd: number;
  readonly revenue: {
    readonly grossVnd: number;
    readonly refundsVnd: number;
    readonly paymentFeesVnd: number;
    readonly netVnd: number;
    readonly paidOrders: number;
    readonly uniquePayers: number;
    readonly bySku: readonly PnlSkuBreakdown[];
  };
  readonly costs: {
    readonly llmTotalUsd: number;
    readonly llmTotalVnd: number;
    readonly llmCalls: number;
    readonly totalPromptTokens: number;
    readonly totalCompletionTokens: number;
    readonly totalCachedTokens: number;
    readonly fixedAmortizedVnd: number;
    readonly totalCostsVnd: number;
    readonly byModel: readonly PnlModelCostBreakdown[];
  };
  readonly margin: {
    readonly grossProfitVnd: number;
    readonly grossMarginPct: number | null;
    readonly netProfitVnd: number;
    readonly netMarginPct: number | null;
    readonly arpuVnd: number | null;
    readonly llmCostPerCallVnd: number | null;
    readonly llmCostPerPaidOrderVnd: number | null;
  };
  readonly daily: readonly PnlDailyPoint[];
}

export interface MissionControlPayload {
  readonly appName: string;
  readonly snapshot: ConsoleSnapshot;
  readonly pnl: PnlReport;
  readonly attention: readonly AttentionItem[];
  readonly funnel: readonly ConsoleFunnelStep[];
  readonly recentPurchases: readonly ConsolePurchaseRow[];
  readonly recentUsers: readonly ConsoleUserRow[];
  readonly referrals: readonly ConsoleReferralRow[];
}
