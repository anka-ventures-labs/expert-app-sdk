import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  BotApiErrorSchema,
  BotApiMethodRequestSchemas,
  BotApiMethodResponseSchemas,
  BotApiSupportedMethodSchema,
  BotApiUpdateSchema,
  classifyBotApiRejection,
} from "../src/index.js";

// The Shell produces these responses (apps/shell/src/lib/bot-api/app-protocol-vectors.test.ts).
// Here they must parse with the public schemas and classify with the public table,
// so an app can build its mock platform and contract tests from the file alone.
interface VectorCase {
  name: string;
  request: { http_method: string; method?: string; body?: unknown };
  expect_reason: string | null;
  response: { status: number; body: { ok: boolean; error_code?: number; description?: string } };
}
const vectors = JSON.parse(readFileSync(new URL("../vectors/bot-api-wire-1.json", import.meta.url), "utf8")) as {
  version: string;
  rejection_table: string;
  updates: Record<string, { update: unknown }>;
  cases: VectorCase[];
};

describe("bot-api-wire-1 vectors", () => {
  it("names its format and rejection table", () => {
    expect(vectors.version).toBe("atum.app-protocol.vectors/1");
    expect(vectors.rejection_table).toBe("atum.bot-api-rejections/1");
  });

  it("covers every Bot API method with a successful response", () => {
    const succeeded = new Set(vectors.cases.filter((c) => c.response.status === 200).map((c) => c.request.method));
    expect([...succeeded].sort()).toEqual([...BotApiSupportedMethodSchema.options].sort());
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))("%s", (_name, vector) => {
    const { response } = vector;
    if (response.status === 200) {
      const method = BotApiSupportedMethodSchema.parse(vector.request.method);
      expect(BotApiMethodRequestSchemas[method].safeParse(vector.request.body).success).toBe(true);
      expect(BotApiMethodResponseSchemas[method].safeParse(response.body).success).toBe(true);
      expect(vector.expect_reason).toBeNull();
      return;
    }
    const error = BotApiErrorSchema.parse(response.body);
    expect(error.error_code).toBe(response.status);
    expect(classifyBotApiRejection(error.error_code, error.description)?.reason ?? null).toBe(vector.expect_reason);
  });

  it.each(Object.entries(vectors.updates))("parses the %s update", (_kind, { update }) => {
    expect(BotApiUpdateSchema.safeParse(update).success).toBe(true);
  });
});
