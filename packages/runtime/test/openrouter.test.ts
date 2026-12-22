import { describe, expect, it } from "vitest";
import {
  buildOpenRouterChatRequest,
  isOpenAiReasoningModel,
  parseOpenRouterAccounting,
  resolveOpenRouterCostUsd,
  usdToIntegerVnd,
} from "../src/index.js";

describe("OpenRouter runtime helpers", () => {
  it("omits sampling params for openai/ reasoning models while preserving them for Gemini", () => {
    expect(isOpenAiReasoningModel("openai/gpt-6-luna")).toBe(true);
    expect(isOpenAiReasoningModel("google/gemini-3.8-flash")).toBe(false);

    const lunaReq = buildOpenRouterChatRequest({
      model: "openai/gpt-6-luna",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.2,
      topP: 0.9,
      reasoning: { effort: "low" },
      zeroRetention: true,
      allowFallbacks: false,
    });
    expect("temperature" in lunaReq).toBe(false);
    expect("top_p" in lunaReq).toBe(false);
    expect(lunaReq.usage).toEqual({ include: true });
    expect(lunaReq.provider).toEqual({
      data_collection: "deny",
      zdr: true,
      allow_fallbacks: false,
    });

    const geminiReq = buildOpenRouterChatRequest({
      model: "google/gemini-3.8-flash",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.1,
      zeroRetention: true,
    });
    expect(geminiReq.temperature).toBe(0.1);
  });

  it("extracts bounded numeric accounting and resolves VND cost", () => {
    const accounting = parseOpenRouterAccounting({
      choices: [{ message: { content: "secret user text" } }],
      usage: {
        cost: 0.0042,
        prompt_tokens: 1200,
        completion_tokens: 300,
        total_tokens: 1500,
        prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
        completion_tokens_details: { reasoning_tokens: 120 },
      },
    });
    expect(accounting).toEqual({
      costUsd: 0.0042,
      promptTokens: 1200,
      completionTokens: 300,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      reasoningTokens: 120,
      totalTokens: 1500,
    });
    expect(resolveOpenRouterCostUsd("openai/gpt-6-luna", accounting)).toBe(0.0042);
    expect(usdToIntegerVnd(0.0042, 25_500)).toBe(107);

    const fallbackEstimate = resolveOpenRouterCostUsd("openai/gpt-6-luna", {
      ...accounting,
      costUsd: null,
    });
    expect(fallbackEstimate).toBeGreaterThan(0);
  });
});
