import { describe, expect, it } from "vitest";
import {
  evaluateSalesOpportunity,
  renderSalesOpportunityPrompt,
  type SalesProductRule,
} from "../src/index.js";

const RULES: readonly SalesProductRule[] = [
  {
    sku: "risk_audit",
    label: "Rà Soát Rủi Ro 14 Hạng Mục",
    priceVnd: 190_000,
    detailHref: "/goi-ho-so?product=risk_audit",
    explicitPatterns: [/goi ra soat|kiem tra 14 hang muc/i],
    contextualPatterns: [/rui ro|kiem tra thue|bi phat/i],
  },
];

describe("Sales opportunity evaluator", () => {
  it("always returns null on commerce-free surfaces and dedups repeated offers", () => {
    expect(
      evaluateSalesOpportunity({
        latestUserText: "Mình muốn mua gói rà soát rủi ro",
        history: [],
        products: RULES,
        commerceFree: true,
      }),
    ).toBeNull();

    const first = evaluateSalesOpportunity({
      latestUserText: "Hộ kinh doanh của mình có rủi ro bị phạt không?",
      history: [],
      products: RULES,
    });
    expect(first?.sku).toBe("risk_audit");
    expect(first?.intentStrength).toBe("contextual_deep_dive");
    expect(renderSalesOpportunityPrompt(first)).toContain("Sales Opportunity");

    const deduped = evaluateSalesOpportunity({
      latestUserText: "Có rủi ro nào nữa không?",
      history: [{ role: "assistant", content: "Bạn xem thêm nhé", offeredSku: "risk_audit" }],
      products: RULES,
    });
    expect(deduped).toBeNull();
  });
});
