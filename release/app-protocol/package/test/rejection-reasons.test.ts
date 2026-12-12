import { describe, expect, it } from "vitest";

import { BOT_API_REJECTION_REASONS, BOT_API_REJECTION_RULES, classifyBotApiRejection } from "../src/index.js";

describe("classifyBotApiRejection", () => {
  it("maps the descriptions app fallbacks depend on", () => {
    expect(classifyBotApiRejection(400, "Bad Request: can't parse entities")).toEqual({ reason: "parse_entities", definite: true });
    expect(classifyBotApiRejection(400, "Bad Request: BUTTON_ROUTE_INVALID")).toEqual({ reason: "button_route_invalid", definite: true });
    expect(classifyBotApiRejection(400, "Bad Request: BUTTON_URL_INVALID")).toEqual({ reason: "button_url_invalid", definite: true });
    expect(classifyBotApiRejection(400, "Bad Request: unsupported_button_type: atum_route"))
      .toEqual({ reason: "unsupported_button_type", definite: true, detail: "atum_route" });
  });

  it("never calls a reused idempotency key a definite rejection", () => {
    expect(classifyBotApiRejection(409, "Conflict: idempotency key reused")).toEqual({ reason: "idempotency_conflict", definite: false });
  });

  it("keeps an ambiguous panel reply unresolved and recognizes an empty JSON key", () => {
    expect(classifyBotApiRejection(400, "Bad Request: invalid panel operation"))
      .toEqual({ reason: "invalid_parameters", definite: false });
    expect(classifyBotApiRejection(400, "Bad Request: unsupported_parameter: "))
      .toEqual({ reason: "unsupported_parameter", definite: true, detail: "" });
  });

  it("requires matching status and description, including a named button type", () => {
    expect(classifyBotApiRejection(409, "Bad Request: can't parse entities")).toBeUndefined();
    expect(classifyBotApiRejection(400, "Bad Request: can't parse entities at offset 3")).toBeUndefined();
    expect(classifyBotApiRejection(400, "Bad Request: unsupported_button_type: ")).toBeUndefined();
    expect(classifyBotApiRejection(503, "Service Unavailable: bot API unavailable")).toBeUndefined();
  });

  it("uses every reason, only for 4xx, with unique descriptions", () => {
    expect(new Set(BOT_API_REJECTION_RULES.map((rule) => rule.reason))).toEqual(new Set(BOT_API_REJECTION_REASONS));
    expect(BOT_API_REJECTION_RULES.every((rule) => rule.status >= 400 && rule.status < 500)).toBe(true);
    const keys = BOT_API_REJECTION_RULES.map((rule) => `${rule.status} ${rule.description}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.isFrozen(BOT_API_REJECTION_RULES) && BOT_API_REJECTION_RULES.every(Object.isFrozen)).toBe(true);
  });
});
