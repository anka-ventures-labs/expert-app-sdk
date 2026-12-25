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

const NON_ASCII = /[^\x00-\x7f]/;
const DIACRITICS = /[\u0300-\u036f]/g;
const EXPLICIT_BUY_RE =
  /\b(muon mua|mua goi|dat mua|thanh toan|tao bao cao|tao ho so|lap ho so|chuyen khoan|xem gia|bao nhieu tien|mua ban|lam tron goi)\b/i;

function normalizeText(input: string): string {
  if (!input) return "";
  if (!NON_ASCII.test(input)) return input.toLowerCase();
  return input.normalize("NFD").replace(DIACRITICS, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
}

function buildDecision(
  product: SalesProductRule,
  intentStrength: SalesIntentStrength,
  reason: string,
  recommendedAction: SalesOpportunityDecision["recommendedAction"],
): SalesOpportunityDecision {
  return {
    sku: product.sku,
    label: product.label,
    priceVnd: product.priceVnd,
    detailHref: product.detailHref,
    ...(product.sampleHref ? { sampleHref: product.sampleHref } : {}),
    ctaLabel: product.ctaLabel ?? `Xem ${product.label}`,
    intentStrength,
    alreadyPurchased: Boolean(product.alreadyPurchased),
    reason,
    recommendedAction,
  };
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

  const explicitBuy = EXPLICIT_BUY_RE.test(text);
  let firstContextual: SalesProductRule | null = null;

  // 1. Explicit product match (also records first contextual match to avoid re-running regexes).
  for (const product of input.products) {
    const matchedExplicit = product.explicitPatterns.some((re) => re.test(text));
    const matchedContextual = matchedExplicit ? false : product.contextualPatterns.some((re) => re.test(text));
    if (matchedExplicit || (explicitBuy && matchedContextual)) {
      return buildDecision(
        product,
        "explicit_request",
        "User explicitly asked about this product or requested creating the deliverable.",
        product.alreadyPurchased ? "reference_existing_purchase" : "answer_and_offer_product",
      );
    }
    if (matchedContextual && !product.alreadyPurchased && firstContextual === null) {
      firstContextual = product;
    }
  }
  if (!firstContextual) return null;

  // 2. Single-pass history check for proactive dedup + user turn count.
  const proactiveWindow = Math.max(1, input.proactiveDedupWindow ?? 10);
  const sameWindow = Math.max(1, input.sameProductDedupWindow ?? 7);
  const maxWindow = Math.max(proactiveWindow, sameWindow);
  const minTurns = input.minProactiveUserTurns ?? 5;

  const productNeedles = input.products.map((p) => ({
    sku: p.sku,
    href: normalizeText(p.detailHref),
    label: normalizeText(p.label),
  }));

  let userTurns = 1;
  let assistantSeen = 0;
  let sameProductBlocked = false;
  for (let i = input.history.length - 1; i >= 0; i -= 1) {
    const row = input.history[i]!;
    if (row.role === "user") {
      userTurns += 1;
      continue;
    }
    if (row.role !== "assistant" || assistantSeen >= maxWindow) continue;
    assistantSeen += 1;
    const inProactive = assistantSeen <= proactiveWindow;
    const inSame = assistantSeen <= sameWindow;
    if (row.offeredSku) {
      if (inProactive) return null;
      if (inSame && row.offeredSku === firstContextual.sku) sameProductBlocked = true;
    }
    const content = normalizeText(row.content);
    for (let j = 0; j < productNeedles.length; j += 1) {
      const needle = productNeedles[j]!;
      if (content.includes(needle.href) || content.includes(needle.label)) {
        if (inProactive) return null;
        if (inSame && needle.sku === firstContextual.sku) sameProductBlocked = true;
      }
    }
  }
  if (sameProductBlocked) return null;

  return buildDecision(
    firstContextual,
    userTurns >= minTurns ? "threshold_nudge" : "contextual_deep_dive",
    "User's question maps naturally to a deeper structured deliverable.",
    "answer_first_soft_mention",
  );
}

/**
 * Renders a concise, Moon-style turn-local sales guidance block for the LLM system/turn prompt.
 * Never pushy: always answer the user's question thoroughly FIRST, then add at most one warm CTA.
 */
export function renderSalesOpportunityPrompt(opportunity: SalesOpportunityDecision | null): string | null {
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
