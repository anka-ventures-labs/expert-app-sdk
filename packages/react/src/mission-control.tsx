"use client";

import { useEffect, useState, type ReactNode } from "react";

export type ConsoleTabId = "overview" | "pnl" | "purchases" | "users" | "referrals";

export interface MissionControlData {
  readonly appName: string;
  readonly snapshot: {
    readonly generatedAt: string;
    readonly timezone: string;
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
    readonly features: readonly {
      readonly key: string;
      readonly label: string;
      readonly today: number;
      readonly total: number;
      readonly failed: number;
      readonly pending: number;
    }[];
    readonly attentionCount: number;
  };
  readonly pnl: {
    readonly period: "7d" | "30d" | "90d";
    readonly days: number;
    readonly revenue: {
      readonly grossVnd: number;
      readonly refundsVnd: number;
      readonly paymentFeesVnd: number;
      readonly netVnd: number;
      readonly paidOrders: number;
      readonly uniquePayers: number;
      readonly bySku: readonly {
        readonly sku: string;
        readonly label: string;
        readonly orders: number;
        readonly netVnd: number;
      }[];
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
      readonly byModel: readonly {
        readonly model: string;
        readonly calls: number;
        readonly promptTokens: number;
        readonly completionTokens: number;
        readonly cachedTokens: number;
        readonly costUsd: number;
        readonly costVnd: number;
      }[];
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
    readonly daily: readonly {
      readonly day: string;
      readonly revenueVnd: number;
      readonly llmCostVnd: number;
      readonly netVnd: number;
      readonly orders: number;
      readonly llmCalls: number;
    }[];
  };
  readonly attention: readonly {
    readonly id: string;
    readonly severity: "critical" | "warning" | "info";
    readonly category: string;
    readonly title: string;
    readonly detail: string;
    readonly createdAt: string;
  }[];
  readonly funnel: readonly {
    readonly id: string;
    readonly label: string;
    readonly count: number;
    readonly conversionFromPrevPct: number | null;
  }[];
  readonly recentPurchases: readonly {
    readonly orderId: string;
    readonly userName: string;
    readonly userEmail: string;
    readonly sku: string;
    readonly amountVnd: number;
    readonly status: string;
    readonly createdAt: string;
  }[];
  readonly recentUsers: readonly {
    readonly accountId: string;
    readonly displayName: string;
    readonly email: string;
    readonly entityCount: number;
    readonly turnCount: number;
    readonly paidBalance: number;
    readonly totalSpentVnd: number;
    readonly memoryConsentOn: boolean;
    readonly lastActiveAt: string | null;
  }[];
  readonly referrals: readonly {
    readonly referrerAccountId: string;
    readonly referrerName: string;
    readonly referralCode: string;
    readonly referredCount: number;
    readonly rewardedCount: number;
    readonly bonusMessagesGranted: number;
  }[];
}

export interface ExpertMissionControlProps {
  readonly data: MissionControlData;
  readonly period: "7d" | "30d" | "90d";
  readonly loading?: boolean;
  readonly onPeriodChange?: (period: "7d" | "30d" | "90d") => void;
  readonly onRefresh?: () => void;
  /** Optional visibility-aware auto-refresh interval in ms (defaults to 60_000, set 0 to disable). */
  readonly autoRefreshMs?: number;
  readonly extraSection?: ReactNode;
}

function fmtVnd(value: number): string {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${abs}đ`;
}

function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.00";
  return Math.abs(value) > 0 && Math.abs(value) < 0.01
    ? `$${value.toFixed(4)}`
    : `$${value.toFixed(2)}`;
}

function fmtPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

const cardStyle = {
  borderRadius: 16,
  border: "1px solid var(--expert-console-border, rgba(16, 33, 61, 0.12))",
  background: "var(--expert-console-surface, #FFFFFF)",
  padding: 16,
};

/**
 * Reusable Mission Control + P&L console view for any expert app.
 * Automatically pauses background refreshes when the browser tab is hidden.
 */
export function ExpertMissionControl({
  data,
  period,
  loading = false,
  onPeriodChange,
  onRefresh,
  autoRefreshMs = 60_000,
  extraSection,
}: ExpertMissionControlProps) {
  const [tab, setTab] = useState<ConsoleTabId>("overview");

  useEffect(() => {
    if (!onRefresh || autoRefreshMs <= 0 || typeof document === "undefined") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        onRefresh();
      }
    }, autoRefreshMs);
    return () => window.clearInterval(timer);
  }, [onRefresh, autoRefreshMs]);

  const { snapshot, pnl, attention, funnel, recentPurchases, recentUsers, referrals } = data;
  const maxDailyRev = Math.max(1, ...pnl.daily.map((d) => Math.max(d.revenueVnd, d.llmCostVnd)));

  const tabs: readonly { id: ConsoleTabId; label: string }[] = [
    { id: "overview", label: "Tổng quan" },
    { id: "pnl", label: `P&L (${period})` },
    { id: "purchases", label: `Đơn hàng (${recentPurchases.length})` },
    { id: "users", label: `Người dùng (${snapshot.stats.users})` },
    { id: "referrals", label: `Giới thiệu (${referrals.length})` },
  ];

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700 }}>
            {data.appName} Console
          </h1>
          <div style={{ fontSize: 12.5, opacity: 0.7, marginTop: 2 }}>
            Cập nhật: {new Date(snapshot.generatedAt).toLocaleString("vi-VN")} · {snapshot.timezone}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {(["7d", "30d", "90d"] as const).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => onPeriodChange?.(p)}
              style={{
                borderRadius: 999,
                padding: "6px 12px",
                fontSize: 12.5,
                fontWeight: 600,
                cursor: "pointer",
                border: "1px solid var(--expert-console-border, rgba(16, 33, 61, 0.16))",
                background:
                  period === p
                    ? "var(--expert-console-accent, #10213D)"
                    : "var(--expert-console-surface, #FFFFFF)",
                color: period === p ? "#FFFFFF" : "inherit",
              }}
            >
              {p}
            </button>
          ))}
          {onRefresh ? (
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              style={{
                borderRadius: 999,
                padding: "6px 12px",
                fontSize: 12.5,
                fontWeight: 600,
                cursor: loading ? "wait" : "pointer",
                border: "1px solid var(--expert-console-border, rgba(16, 33, 61, 0.16))",
                background: "transparent",
                color: "inherit",
              }}
            >
              {loading ? "Đang tải..." : "Làm mới"}
            </button>
          ) : null}
        </div>
      </div>

      {/* Tab strip */}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            style={{
              borderRadius: 10,
              padding: "7px 12px",
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
              border: "1px solid var(--expert-console-border, rgba(16, 33, 61, 0.14))",
              background:
                tab === t.id
                  ? "var(--expert-console-accent, #10213D)"
                  : "var(--expert-console-surface, #FFFFFF)",
              color: tab === t.id ? "#FFFFFF" : "inherit",
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* KPI Strip */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: 10,
        }}
      >
        {[
          {
            label: "Người dùng",
            value: String(snapshot.stats.users),
            sub: `+${snapshot.stats.newToday} hôm nay · ${snapshot.stats.activeToday} active`,
          },
          {
            label: "Lượt hỏi hôm nay",
            value: String(snapshot.stats.messagesToday),
            sub: `Chi phí AI: ${fmtVnd(snapshot.stats.llmCostTodayVnd)}`,
          },
          {
            label: `Doanh thu ròng (${period})`,
            value: fmtVnd(pnl.revenue.netVnd),
            sub: `${pnl.revenue.paidOrders} đơn · ${pnl.revenue.uniquePayers} khách trả phí`,
          },
          {
            label: `Chi phí LLM (${period})`,
            value: fmtVnd(pnl.costs.llmTotalVnd),
            sub: `${fmtUsd(pnl.costs.llmTotalUsd)} · ${pnl.costs.llmCalls} lượt gọi`,
          },
          {
            label: `Lợi nhuận gộp (${period})`,
            value: fmtVnd(pnl.margin.grossProfitVnd),
            sub: `Biên gộp: ${fmtPct(pnl.margin.grossMarginPct)}`,
          },
          {
            label: "Cần chú ý",
            value: String(snapshot.attentionCount),
            sub: snapshot.attentionCount === 0 ? "Hệ thống ổn định" : "Cần kiểm tra ngay",
          },
        ].map((kpi) => (
          <div key={kpi.label} style={cardStyle}>
            <div style={{ fontSize: 12, opacity: 0.7 }}>{kpi.label}</div>
            <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
              {kpi.value}
            </div>
            <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 3 }}>{kpi.sub}</div>
          </div>
        ))}
      </div>

      {tab === "overview" ? (
        <div style={{ display: "grid", gap: 14 }}>
          {/* Attention queue */}
          <section style={cardStyle}>
            <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
              Hàng đợi cần chú ý ({attention.length})
            </h2>
            {attention.length === 0 ? (
              <div style={{ fontSize: 13, opacity: 0.75 }}>
                Không có lỗi nghiêm trọng hay hồ sơ bị treo.
              </div>
            ) : (
              <div style={{ display: "grid", gap: 8 }}>
                {attention.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      padding: "10px 12px",
                      borderRadius: 12,
                      border: "1px solid var(--expert-console-border, rgba(16, 33, 61, 0.12))",
                      background:
                        item.severity === "critical"
                          ? "rgba(220, 38, 38, 0.08)"
                          : item.severity === "warning"
                            ? "rgba(245, 158, 11, 0.1)"
                            : "rgba(59, 130, 246, 0.08)",
                    }}
                  >
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{item.title}</div>
                    <div style={{ fontSize: 12.5, opacity: 0.8, marginTop: 2 }}>{item.detail}</div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Feature tiles & Funnel */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 14 }}>
            <section style={cardStyle}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
                Hoạt động tính năng
              </h2>
              <div style={{ display: "grid", gap: 8 }}>
                {snapshot.features.map((f) => (
                  <div
                    key={f.key}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: 13,
                      paddingBottom: 6,
                      borderBottom: "1px solid rgba(16, 33, 61, 0.08)",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>{f.label}</div>
                      <div style={{ fontSize: 11.5, opacity: 0.7 }}>
                        Tổng: {f.total} · Chờ: {f.pending} · Lỗi: {f.failed}
                      </div>
                    </div>
                    <strong style={{ fontVariantNumeric: "tabular-nums" }}>
                      {f.today} hôm nay
                    </strong>
                  </div>
                ))}
              </div>
            </section>

            <section style={cardStyle}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
                Phễu chuyển đổi
              </h2>
              <div style={{ display: "grid", gap: 8 }}>
                {funnel.map((step) => (
                  <div
                    key={step.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: 13,
                    }}
                  >
                    <span>{step.label}</span>
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      <strong>{step.count}</strong>
                      {step.conversionFromPrevPct !== null ? (
                        <span style={{ opacity: 0.65, marginLeft: 6 }}>
                          ({fmtPct(step.conversionFromPrevPct)})
                        </span>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {extraSection}
        </div>
      ) : null}

      {tab === "pnl" ? (
        <div style={{ display: "grid", gap: 14 }}>
          <section style={cardStyle}>
            <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
              Báo cáo P&amp;L ({period})
            </h2>
            <div style={{ display: "grid", gap: 6, fontSize: 13.5 }}>
              {[
                ["Doanh thu gộp", fmtVnd(pnl.revenue.grossVnd)],
                ["Hoàn tiền", `-${fmtVnd(pnl.revenue.refundsVnd)}`],
                ["Phí cổng thanh toán", `-${fmtVnd(pnl.revenue.paymentFeesVnd)}`],
                ["Doanh thu ròng", fmtVnd(pnl.revenue.netVnd)],
                [
                  "Chi phí LLM API",
                  `-${fmtVnd(pnl.costs.llmTotalVnd)} (${fmtUsd(pnl.costs.llmTotalUsd)})`,
                ],
                ["Chi phí cố định phân bổ", `-${fmtVnd(pnl.costs.fixedAmortizedVnd)}`],
                ["Lợi nhuận ròng", `${fmtVnd(pnl.margin.netProfitVnd)} (${fmtPct(pnl.margin.netMarginPct)})`],
                ["ARPU (khách trả phí)", pnl.margin.arpuVnd !== null ? fmtVnd(pnl.margin.arpuVnd) : "—"],
                [
                  "Chi phí AI / lượt gọi",
                  pnl.margin.llmCostPerCallVnd !== null ? fmtVnd(pnl.margin.llmCostPerCallVnd) : "—",
                ],
              ].map(([k, v]) => (
                <div
                  key={k}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    paddingBottom: 6,
                    borderBottom: "1px solid rgba(16, 33, 61, 0.08)",
                  }}
                >
                  <span>{k}</span>
                  <strong style={{ fontVariantNumeric: "tabular-nums" }}>{v}</strong>
                </div>
              ))}
            </div>
          </section>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 14 }}>
            <section style={cardStyle}>
              <h3 style={{ margin: "0 0 10px", fontSize: 14.5, fontWeight: 700 }}>
                Doanh thu theo gói (SKU)
              </h3>
              {pnl.revenue.bySku.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.7 }}>Chưa có đơn hàng trong kỳ.</div>
              ) : (
                <div style={{ display: "grid", gap: 6, fontSize: 13 }}>
                  {pnl.revenue.bySku.map((sku) => (
                    <div key={sku.sku} style={{ display: "flex", justifyContent: "space-between" }}>
                      <span>
                        {sku.label} ({sku.orders})
                      </span>
                      <strong style={{ fontVariantNumeric: "tabular-nums" }}>{fmtVnd(sku.netVnd)}</strong>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section style={cardStyle}>
              <h3 style={{ margin: "0 0 10px", fontSize: 14.5, fontWeight: 700 }}>
                Chi phí theo model LLM
              </h3>
              {pnl.costs.byModel.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.7 }}>Chưa ghi nhận lượt gọi LLM trong kỳ.</div>
              ) : (
                <div style={{ display: "grid", gap: 6, fontSize: 13 }}>
                  {pnl.costs.byModel.map((m) => (
                    <div key={m.model} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                        {m.model} ({m.calls} lượt)
                      </span>
                      <strong style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {fmtVnd(m.costVnd)} ({fmtUsd(m.costUsd)})
                      </strong>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section style={cardStyle}>
            <h3 style={{ margin: "0 0 10px", fontSize: 14.5, fontWeight: 700 }}>
              Doanh thu vs Chi phí AI theo ngày
            </h3>
            <div style={{ display: "grid", gap: 6 }}>
              {pnl.daily.slice(-14).map((d) => (
                <div
                  key={d.day}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "92px 1fr 110px",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <span style={{ fontVariantNumeric: "tabular-nums", opacity: 0.75 }}>{d.day}</span>
                  <div style={{ display: "grid", gap: 2 }}>
                    <div
                      style={{
                        height: 6,
                        borderRadius: 4,
                        width: `${Math.max(2, Math.round((d.revenueVnd / maxDailyRev) * 100))}%`,
                        background: "#16A34A",
                      }}
                      title={`Doanh thu: ${fmtVnd(d.revenueVnd)}`}
                    />
                    <div
                      style={{
                        height: 5,
                        borderRadius: 4,
                        width: `${Math.max(2, Math.round((d.llmCostVnd / maxDailyRev) * 100))}%`,
                        background: "#D97706",
                      }}
                      title={`Chi phí AI: ${fmtVnd(d.llmCostVnd)}`}
                    />
                  </div>
                  <span style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {fmtVnd(d.netVnd)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : null}

      {tab === "purchases" ? (
        <section style={cardStyle}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
            Giao dịch gần đây
          </h2>
          {recentPurchases.length === 0 ? (
            <div style={{ fontSize: 13, opacity: 0.7 }}>Chưa có giao dịch nào.</div>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {recentPurchases.map((p) => (
                <div
                  key={p.orderId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 13,
                    paddingBottom: 8,
                    borderBottom: "1px solid rgba(16, 33, 61, 0.08)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      {p.sku} · {p.userName}
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.7 }}>
                      {p.userEmail} · {new Date(p.createdAt).toLocaleString("vi-VN")}
                    </div>
                  </div>
                  <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <strong>{fmtVnd(p.amountVnd)}</strong>
                    <div style={{ fontSize: 11.5, opacity: 0.75 }}>{p.status}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {tab === "users" ? (
        <section style={cardStyle}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
            Người dùng gần đây
          </h2>
          {recentUsers.length === 0 ? (
            <div style={{ fontSize: 13, opacity: 0.7 }}>Chưa có người dùng nào.</div>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {recentUsers.map((u) => (
                <div
                  key={u.accountId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 13,
                    paddingBottom: 8,
                    borderBottom: "1px solid rgba(16, 33, 61, 0.08)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>{u.displayName}</div>
                    <div style={{ fontSize: 11.5, opacity: 0.7 }}>
                      {u.email} · {u.entityCount} hồ sơ · {u.turnCount} lượt hỏi · Ghi nhớ:{" "}
                      {u.memoryConsentOn ? "Bật" : "Tắt"}
                    </div>
                  </div>
                  <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <strong>{fmtVnd(u.totalSpentVnd)}</strong>
                    <div style={{ fontSize: 11.5, opacity: 0.75 }}>Còn {u.paidBalance} tin</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {tab === "referrals" ? (
        <section style={cardStyle}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15.5, fontWeight: 700 }}>
            Chương trình Mời bạn bè
          </h2>
          {referrals.length === 0 ? (
            <div style={{ fontSize: 13, opacity: 0.7 }}>Chưa có lượt giới thiệu nào.</div>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {referrals.map((r) => (
                <div
                  key={r.referrerAccountId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 13,
                    paddingBottom: 8,
                    borderBottom: "1px solid rgba(16, 33, 61, 0.08)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      {r.referrerName} ({r.referralCode})
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.7 }}>
                      {r.referredCount} người mời · {r.rewardedCount} đã thưởng
                    </div>
                  </div>
                  <strong style={{ whiteSpace: "nowrap" }}>+{r.bonusMessagesGranted} tin</strong>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
