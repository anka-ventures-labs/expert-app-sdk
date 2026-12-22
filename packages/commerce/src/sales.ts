export type SalesIntentStrength =
  | "explicit_request"
  | "contextual_deep_dive"
  | "threshold_nudge";

export interface SalesProductRule {
  readonly sku: string;
  readonly label: string;
  readonly priceVnd: number;
  readonly detailHref: string;
  readonly sampleHref?: string;
  readonly explicitPatterns: readonly RegExp[];
  readonly contextualPatterns: readonly RegExp[];
  readonly alreadyPurchased?: boolean;
  readonly ctaLabel?: string;
}

export interface SalesHistoryMessage {
  readonly role: "user" | "assistant" | string;
  readonly content: string;
  readonly offeredSku?: string | null;
}

export interface EvaluateSalesOpportunityInput {
  readonly latestUserText: string;
  readonly history: readonly SalesHistoryMessage[];
  readonly products: readonly SalesProductRule[];
  /** Hard block on commerce-free surfaces (e.g. Atum Bot / Reader). */
  readonly commerceFree?: boolean;
  /** Minimum user turns before soft proactive threshold nudges. Default 5. */
  readonly minProactiveUserTurns?: number;
  /** Assistant-message dedup window for repeating the same SKU. Default 7. */
  readonly sameProductDedupWindow?: number;
  /** Assistant-message dedup window for any proactive offer. Default 10. */
  readonly proactiveDedupWindow?: number;
}

export interface SalesOpportunityDecision {
  readonly sku: string;
  readonly label: string;
  readonly priceVnd: number;
  readonly detailHref: string;
  readonly sampleHref?: string;
  readonly ctaLabel: string;
  readonly intentStrength: SalesIntentStrength;
  readonly alreadyPurchased: boolean;
  readonly reason: string;
  readonly recommendedAction:
    | "answer_and_offer_product"
    | "answer_first_soft_mention"
    | "reference_existing_purchase";
}

function normalizeText(input: string): string {
  return (input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

const EXPLICIT_BUY_RE =
  /\b(muon mua|mua goi|dat mua|thanh toan|tao bao cao|tao ho so|lap ho so|chuyen khoan|xem gia|bao nhieu tien|mua ban|lam tron goi)\b/i;

function hasRecentSkuOffer(
  history: readonly SalesHistoryMessage[],
  sku: string | null,
  window: number,
  allProducts: readonly SalesProductRule[],
): boolean {
  const assistantRows = history
    .filter((m) => m.role === "assistant")
    .slice(-Math.max(1, window));
  for (const row of assistantRows) {
    if (row.offeredSku) {
      if (sku === null || row.offeredSku === sku) return true;
    }
    const text = normalizeText(row.content);
    if (sku) {
      const rule = allProducts.find((p) => p.sku === sku);
      if (
        rule &&
        (text.includes(normalizeText(rule.detailHref)) ||
          text.includes(normalizeText(rule.label)))
      ) {
        return true;
      }
    } else if (
      allProducts.some(
        (p) =>
          text.includes(normalizeText(p.detailHref)) ||
          text.includes(normalizeText(p.label)),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Turn-local sales opportunity evaluator (generalized from Moon's proven anti-nagging policy).
 * - Always returns `null` on `commerceFree` surfaces (Atum Bot / Reader).
 * - Answers explicit purchase/product requests immediately like a calm front desk.
 * - Offers contextual deep-dive suggestions ONLY when un-deduped in the recent window.
 * - Never re-sells an `alreadyPurchased` product as new.
 */
export function evaluateSalesOpportunity(
  input: EvaluateSalesOpportunityInput,
): SalesOpportunityDecision | null {
  if (input.commerceFree || input.products.length === 0) return null;

  const text = normalizeText(input.latestUserText);
  if (!text.trim()) return null;

  const sameDedup = input.sameProductDedupWindow ?? 7;
  const proactiveDedup = input.proactiveDedupWindow ?? 10;
  const minTurns = input.minProactiveUserTurns ?? 5;
  const userTurnCount =
    input.history.filter((m) => m.role === "user").length + 1;

  const explicitBuy = EXPLICIT_BUY_RE.test(text);

  // 1. Explicit product match
  for (const product of input.products) {
    const matchedExplicit = product.explicitPatterns.some((re) => re.test(text));
    const matchedContextual = product.contextualPatterns.some((re) => re.test(text));
    if (matchedExplicit || (explicitBuy && matchedContextual)) {
      return {
        sku: product.sku,
        label: product.label,
        priceVnd: product.priceVnd,
        detailHref: product.detailHref,
        ...(product.sampleHref ? { sampleHref: product.sampleHref } : {}),
        ctaLabel: product.ctaLabel ?? `Xem ${product.label}`,
        intentStrength: "explicit_request",
        alreadyPurchased: Boolean(product.alreadyPurchased),
        reason: "User explicitly asked about this product or requested creating the deliverable.",
        recommendedAction: product.alreadyPurchased
          ? "reference_existing_purchase"
          : "answer_and_offer_product",
      };
    }
  }

  // 2. Contextual deep-dive match (deduped so assistant never nags)
  if (hasRecentSkuOffer(input.history, null, proactiveDedup, input.products)) {
    return null;
  }

  for (const product of input.products) {
    if (product.alreadyPurchased) continue;
    if (product.contextualPatterns.some((re) => re.test(text))) {
      if (hasRecentSkuOffer(input.history, product.sku, sameDedup, input.products)) {
        continue;
      }
      return {
        sku: product.sku,
        label: product.label,
        priceVnd: product.priceVnd,
        detailHref: product.detailHref,
        ...(product.sampleHref ? { sampleHref: product.sampleHref } : {}),
        ctaLabel: product.ctaLabel ?? `Xem ${product.label}`,
        intentStrength:
          userTurnCount >= minTurns ? "threshold_nudge" : "contextual_deep_dive",
        alreadyPurchased: false,
        reason: "User's question maps naturally to a deeper structured deliverable.",
        recommendedAction: "answer_first_soft_mention",
      };
    }
  }

  return null;
}

/**
 * Renders a concise, Moon-style turn-local sales guidance block for the LLM system/turn prompt.
 * Never pushy: always answer the user's question thoroughly FIRST, then add at most one warm CTA.
 */
export function renderSalesOpportunityPrompt(
  opportunity: SalesOpportunityDecision | null,
): string | null {
  if (!opportunity) return null;
  return [
    "## Sales Opportunity — Turn Local (Soft Guidance)",
    "This is a turn-local hint, NOT an order to hard-sell. Always answer the user's question thoroughly and accurately FIRST.",
    `Recommended product: ${opportunity.label} (sku=${opportunity.sku}, intent=${opportunity.intentStrength}, already_purchased=${String(opportunity.alreadyPurchased)})`,
    opportunity.alreadyPurchased
      ? "- The user ALREADY owns this deliverable. Do NOT sell it again; help them use or review their existing report."
      : opportunity.intentStrength === "explicit_request"
        ? `- The user asked for this deliverable directly. Explain clearly what is included and point them to the action button below (do not invent prices or payment links in prose; the host UI renders the verified product card/button).`
        : `- Answer the user's question completely first. At the end, add at most ONE calm, optional sentence noting that if they want the full reconciled deliverable, they can preview or open ${opportunity.label} using the button below. Never pressure or guarantee outcomes.`,
  ].join("\n");
}
