export interface OpenRouterAccounting {
  /** Exact provider-reported cost in USD when `usage: { include: true }` was accepted, or null. */
  readonly costUsd: number | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

export interface ModelPricingPerMillionUsd {
  readonly inputPerMillionUsd: number;
  readonly cachedInputPerMillionUsd?: number;
  readonly outputPerMillionUsd: number;
}

export interface OpenRouterRequestInput {
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly unknown[];
  readonly reasoning?: { readonly effort: "low" | "medium" | "high" };
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly zeroRetention?: boolean;
  readonly allowFallbacks?: boolean;
  readonly requireParameters?: boolean;
  readonly includeUsage?: boolean;
}

export interface OpenRouterChatRequest {
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly unknown[];
  readonly reasoning?: { readonly effort: "low" | "medium" | "high" };
  readonly temperature?: number;
  readonly top_p?: number;
  readonly max_tokens?: number;
  readonly usage: { readonly include: boolean };
  readonly provider: {
    readonly data_collection?: "deny";
    readonly zdr?: true;
    readonly allow_fallbacks: boolean;
    readonly require_parameters?: boolean;
  };
}

/**
 * Reference USD pricing per 1M tokens used ONLY as a fallback when a provider
 * response omits `usage.cost`. Hosts may override with their own pricing map.
 */
export const DEFAULT_OPENROUTER_PRICING_USD: Readonly<
  Record<string, ModelPricingPerMillionUsd>
> = {
  "openai/gpt-6-luna": {
    inputPerMillionUsd: 1.75,
    cachedInputPerMillionUsd: 0.44,
    outputPerMillionUsd: 7.0,
  },
  "openai/gpt-6.1-terra": {
    inputPerMillionUsd: 2.0,
    cachedInputPerMillionUsd: 0.5,
    outputPerMillionUsd: 8.0,
  },
  "google/gemini-3.8-flash": {
    inputPerMillionUsd: 0.3,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 2.5,
  },
};

export const DEFAULT_USD_TO_VND_RATE = 25_500;

function readFiniteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * OpenAI reasoning models routed through OpenRouter (e.g. `openai/gpt-6-luna`,
 * `openai/o3`, `openai/o4-mini`) reject sampling parameters such as `temperature`
 * and `top_p`; sending them with `require_parameters` causes 400/404 errors.
 */
export function isOpenAiReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized.startsWith("openai/");
}

export function stripUnsupportedSamplingParams(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...body };
  delete copy.temperature;
  delete copy.top_p;
  delete copy.frequency_penalty;
  delete copy.presence_penalty;
  return copy;
}

/**
 * Builds a clean OpenRouter chat-completions payload that:
 * - Omits sampling parameters for `openai/` reasoning models automatically.
 * - Requests exact cost & token accounting (`usage: { include: true }`) by default.
 * - Requests ZDR routing. Exclude Safety Retention in account settings for strict ZDR.
 */
export function buildOpenRouterChatRequest(
  input: OpenRouterRequestInput,
): OpenRouterChatRequest {
  const reasoningModel = isOpenAiReasoningModel(input.model);
  const provider: {
    data_collection?: "deny";
    zdr?: true;
    allow_fallbacks: boolean;
    require_parameters?: boolean;
  } = {
    allow_fallbacks: input.allowFallbacks ?? false,
  };
  if (input.zeroRetention) {
    provider.data_collection = "deny";
    provider.zdr = true;
  }
  if (input.requireParameters) {
    provider.require_parameters = true;
  }

  return {
    model: input.model,
    messages: input.messages,
    ...(input.tools && input.tools.length > 0 ? { tools: input.tools } : {}),
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    ...(!reasoningModel && typeof input.temperature === "number"
      ? { temperature: input.temperature }
      : {}),
    ...(!reasoningModel && typeof input.topP === "number"
      ? { top_p: input.topP }
      : {}),
    ...(typeof input.maxTokens === "number"
      ? { max_tokens: input.maxTokens }
      : {}),
    usage: { include: input.includeUsage ?? true },
    provider,
  };
}

/**
 * Extracts ONLY bounded numeric token & cost accounting from an OpenRouter response body.
 * No prompts, headers, tool arguments, or reply text leave this function.
 */
export function parseOpenRouterAccounting(
  responseBody: unknown,
): OpenRouterAccounting {
  const root = asRecord(responseBody);
  const usage = asRecord(root.usage);
  const promptDetails = asRecord(usage.prompt_tokens_details);
  const completionDetails = asRecord(usage.completion_tokens_details);

  const promptTokens = readFiniteNonNegative(usage.prompt_tokens) ?? 0;
  const completionTokens = readFiniteNonNegative(usage.completion_tokens) ?? 0;
  const cacheReadTokens = readFiniteNonNegative(promptDetails.cached_tokens) ?? 0;
  const cacheWriteTokens =
    readFiniteNonNegative(promptDetails.cache_write_tokens) ?? 0;
  const reasoningTokens =
    readFiniteNonNegative(completionDetails.reasoning_tokens) ?? 0;
  const totalTokens =
    readFiniteNonNegative(usage.total_tokens) ?? promptTokens + completionTokens;
  const costUsd = readFiniteNonNegative(usage.cost) ?? null;

  return {
    costUsd,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

/**
 * Returns the provider-reported USD cost when present, or estimates USD cost
 * from token counts using the pricing table so P&L telemetry is never blank.
 */
export function resolveOpenRouterCostUsd(
  model: string,
  accounting: OpenRouterAccounting,
  pricingTable: Readonly<Record<string, ModelPricingPerMillionUsd>> = DEFAULT_OPENROUTER_PRICING_USD,
): number {
  if (accounting.costUsd !== null) {
    return accounting.costUsd;
  }
  const pricing = pricingTable[model];
  if (!pricing) {
    return 0;
  }
  const uncachedPrompt = Math.max(
    0,
    accounting.promptTokens - accounting.cacheReadTokens,
  );
  const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd;
  const inputCost =
    (uncachedPrompt * pricing.inputPerMillionUsd +
      accounting.cacheReadTokens * cachedRate) /
    1_000_000;
  const outputCost =
    (accounting.completionTokens * pricing.outputPerMillionUsd) / 1_000_000;
  return Number((inputCost + outputCost).toFixed(6));
}

export function usdToIntegerVnd(
  costUsd: number,
  fxRateVndPerUsd: number = DEFAULT_USD_TO_VND_RATE,
): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  if (!Number.isFinite(fxRateVndPerUsd) || fxRateVndPerUsd <= 0) return 0;
  return Math.round(costUsd * fxRateVndPerUsd);
}
