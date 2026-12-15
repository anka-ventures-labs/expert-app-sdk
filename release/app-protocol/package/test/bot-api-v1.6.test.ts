import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  BotApiAllowedUpdatesSchema, BotApiErrorSchema, BotApiMethodRequestSchemas, classifyBotApiRejection,
  BotApiMethodResponseSchemas, BotApiUpdateSchema,
} from "../src/index.js";

const directory = fileURLToPath(new URL("./fixtures/bot-api-v1.6/", import.meta.url));
it.each(readdirSync(directory).filter(name => name.endsWith(".json")))("checks the exported v1.6 bytes of %s", name => {
  const schema = name.startsWith("report-") ? BotApiMethodRequestSchemas.reportBinding : BotApiUpdateSchema;
  expect(schema.safeParse(JSON.parse(readFileSync(directory + name, "utf8"))).success).toBe(!name.includes("reject"));
});

it("orders optional kinds canonically and still requires a unique message subscription", () => {
  expect(BotApiAllowedUpdatesSchema.parse(["chip_refresh", "chip_dismiss", "message"]))
    .toEqual(["message", "chip_dismiss", "chip_refresh"]);
  for (const kinds of [["chip_refresh"], ["message", "chip_refresh", "chip_refresh"], ["message", "other"]]) {
    expect(BotApiAllowedUpdatesSchema.safeParse(kinds).success).toBe(false);
  }
});

it("accepts only a single report disposition and known revision sources", () => {
  const result = { applied: false, stale: true, duplicate: false, linked: false, link_confirmed: false, binding_revision: 3 };
  const response = BotApiMethodResponseSchemas.reportBinding;
  expect(response.safeParse({ ok: true, result }).success).toBe(true);
  expect(response.safeParse({ ok: true, result: { ...result, duplicate: true } }).success).toBe(false);
  for (const source of ["set", "dismiss", "other"]) {
    expect(BotApiErrorSchema.safeParse({ ok: false, error_code: 409, description: "Conflict: revision_mismatch",
      parameters: { current_revision: 4, current_binding_revision: 3, current_revision_source: source } }).success)
      .toBe(source !== "other");
  }
});

it("keeps the published vector set and original bot wire bytes stable", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(pkg.files).toEqual(["dist", "vectors", "README.md", "LICENSE", "NOTICE"]);
  expect(Object.keys(pkg.exports).filter(k => k.startsWith("./vectors/")).sort())
    .toEqual(readdirSync(new URL("../vectors/", import.meta.url)).filter(k => k.endsWith(".json")).map(k => "./vectors/" + k).sort());
  expect(createHash("sha256").update(readFileSync(new URL("../vectors/bot-api-wire-1.json", import.meta.url))).digest("hex"))
    .toBe("9584358eea763d1ad540654a3a620fd5bf79443b84b203e78cd557472c48d15f");
});


it("classifies a sequence conflict and rejects attribution for revision zero", () => {
  expect(classifyBotApiRejection(409, "Conflict: report_seq_conflict")?.reason).toBe("report_seq_conflict");
  expect(BotApiErrorSchema.safeParse({ ok: false, error_code: 409, description: "Conflict: revision_mismatch",
    parameters: { current_revision: 0, current_binding_revision: 2, current_revision_source: "set" } }).success).toBe(false);
});
