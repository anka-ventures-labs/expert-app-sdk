import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { runInNewContext } from "node:vm";
import {
  ExpertMissionControl,
  ExpertNudgeBar,
  ExpertVisualWalkthrough,
  selectActiveNudges,
} from "../src/index.js";

describe("@anka-ventures/expert-react nudges & mission control", () => {
  it("supports dismissed IDs from another realm", () => {
    const dismissedIds: ReadonlySet<string> = runInNewContext('new Set(["memory_consent"])');
    expect(selectActiveNudges({ userTurns: 5, memoryConsentGranted: false, dismissedIds })).toEqual([]);
  });

  it("selects non-overlapping nudges prioritizing deliverable resume + memory consent + readiness", () => {
    const items = selectActiveNudges({
      userTurns: 3,
      memoryConsentGranted: false,
      alertsSupported: true,
      alertsConsentGranted: false,
      requiredDone: 1,
      requiredTotal: 4,
      deliverableResume: {
        id: "del_1",
        title: "Rà Soát Rủi Ro 14 Hạng Mục",
        status: "held",
        detail: "Cần bổ sung sao kê Q4",
      },
    });

    expect(items.filter((i) => i.slot === "banner")).toHaveLength(1);
    expect(items.filter((i) => i.slot === "chip")).toHaveLength(2);
    expect(items.map((i) => i.kind)).toEqual([
      "deliverable_resume",
      "memory_consent",
      "readiness_gap",
    ]);

    const html = renderToStaticMarkup(
      <ExpertNudgeBar items={items} onAction={() => {}} onDismiss={() => {}} />,
    );
    expect(html).toContain("Rà Soát Rủi Ro 14 Hạng Mục");
    expect(html).toContain("Bật ghi nhớ");
  });

  it("renders ExpertMissionControl server-side with P&L and KPI summary", () => {
    const html = renderToStaticMarkup(
      <ExpertMissionControl
        period="30d"
        data={{
          appName: "Nobitax",
          snapshot: {
            generatedAt: "2026-12-13T14:00:00Z",
            timezone: "Asia/Ho_Chi_Minh",
            stats: {
              users: 42,
              newToday: 5,
              newThisWeek: 18,
              activeToday: 12,
              messagesToday: 87,
              paidUsersToday: 2,
              revenueTodayVnd: 380_000,
              paidTransactionsToday: 2,
              llmCostTodayVnd: 12_500,
              grossMarginTodayVnd: 367_500,
            },
            features: [
              { key: "chat", label: "Hỏi đáp Nobi", today: 87, total: 540, failed: 1, pending: 0 },
            ],
            attentionCount: 0,
          },
          pnl: {
            period: "30d",
            days: 30,
            revenue: {
              grossVnd: 1_900_000,
              refundsVnd: 0,
              paymentFeesVnd: 10_000,
              netVnd: 1_890_000,
              paidOrders: 8,
              uniquePayers: 6,
              bySku: [],
            },
            costs: {
              llmTotalUsd: 2.5,
              llmTotalVnd: 63_750,
              llmCalls: 120,
              totalPromptTokens: 200_000,
              totalCompletionTokens: 45_000,
              totalCachedTokens: 90_000,
              fixedAmortizedVnd: 0,
              totalCostsVnd: 63_750,
              byModel: [],
            },
            margin: {
              grossProfitVnd: 1_826_250,
              grossMarginPct: 96.6,
              netProfitVnd: 1_826_250,
              netMarginPct: 96.6,
              arpuVnd: 315_000,
              llmCostPerCallVnd: 531,
              llmCostPerPaidOrderVnd: 7_969,
            },
            daily: [],
          },
          attention: [],
          funnel: [{ id: "signup", label: "Đăng ký", count: 42, conversionFromPrevPct: null }],
          recentPurchases: [],
          recentUsers: [],
          referrals: [],
        }}
      />,
    );
    expect(html).toContain("Nobitax Console");
    expect(html).toContain("1.890.000đ");
  });

  it("renders ExpertVisualWalkthrough with highlighted button and pre-filled copyable fields", () => {
    const html = renderToStaticMarkup(
      <ExpertVisualWalkthrough
        spec={{
          id: "etax_01_cnkd",
          portalName: "eTax Mobile",
          title: "Khai thuế HKD 01/CNKD",
          steps: [
            {
              id: "s1",
              stepNumber: 1,
              title: "Nhập doanh thu",
              caption: "Nhập doanh thu vào ô [28] rồi bấm Tiếp tục.",
              appBarTitle: "eTax Mobile · 01/CNKD",
              screenFrame: "phone",
              highlightedButton: { label: "Tiếp tục", calloutNumber: 2 },
              fields: [
                {
                  boxCode: "[28]",
                  label: "Doanh thu tính thuế GTGT",
                  value: "1.850.000.000đ",
                  highlight: true,
                  calloutNumber: 1,
                },
              ],
            },
          ],
        }}
      />,
    );
    expect(html).toContain("eTax Mobile");
    expect(html).toContain("1.850.000.000đ");
    expect(html).toContain("← Bấm vào đây");
  });
});
