import { describe, expect, it } from "vitest";
import { canonicalJson, defineActionInputSchema } from "../src/action-schema.js";
import { validateActionInput } from "../src/actions.js";

const schema = defineActionInputSchema({
  type: "object",
  properties: {
    name: { type: "string", minLength: 2, maxLength: 4 },
    kind: { type: "string", enum: ["a", "b"] },
    count: { type: "integer", minimum: 1, maximum: 5 },
    ratio: { type: "number" },
    on: { type: "boolean" },
  },
  required: ["name"],
  additionalProperties: false,
});
const empty = defineActionInputSchema({ type: "object", properties: {}, additionalProperties: false });
const errors = (raw: unknown, against = schema) => {
  const result = validateActionInput(against, raw);
  return result.ok ? [] : result.errors;
};

describe("validateActionInput", () => {
  it("returns a frozen copy of valid input, from an object or raw JSON", () => {
    const result = validateActionInput(schema, { name: "abc", kind: "a", count: 2, ratio: -0, on: false });
    expect(result).toEqual({ ok: true, value: { name: "abc", kind: "a", count: 2, ratio: 0, on: false } });
    expect(result.ok && Object.isFrozen(result.value)).toBe(true);
    expect(validateActionInput(schema, '{"name":"abc"}')).toEqual({ ok: true, value: { name: "abc" } });
  });

  it.each<[string, unknown, string[]]>([
    ["a missing field", {}, ["name:required"]],
    ["a numeric string", { name: "abc", count: "2" }, ["count:type"]],
    ["a fraction for an integer", { name: "abc", count: 1.5 }, ["count:type"]],
    ["an unsafe integer", { name: "abc", count: 2 ** 60 }, ["count:type"]],
    ["NaN", { name: "abc", ratio: NaN }, ["ratio:type"]],
    ["Infinity", { name: "abc", ratio: Infinity }, ["ratio:type"]],
    ["out of range", { name: "abc", count: 6 }, ["count:maximum"]],
    ["too long", { name: "abcde" }, ["name:max_length"]],
    ["too short", { name: "a" }, ["name:min_length"]],
    ["outside the enum", { name: "abc", kind: "c" }, ["kind:enum"]],
    ["a truthy boolean", { name: "abc", on: 1 }, ["on:type"]],
    ["null", { name: null }, ["name:type"]],
    ["a lone surrogate", { name: "a\ud800" }, ["name:malformed_text"]],
    ["NUL", { name: "a\u0000b" }, ["name:malformed_text"]],
    ["an array", [], ["input:type"]],
    ["nothing", undefined, ["input:type"]],
    ["a class instance", new (class Input { name = "abc"; })(), ["input:type"]],
  ])("rejects %s", (_name, raw, expected) => {
    expect(errors(raw)).toEqual(expected);
  });

  it("does not repeat an unknown field name or a value", () => {
    const result = errors({ name: "abc", eyJhbGciOi: "secret-value", other: 1 });
    expect(result).toEqual(["input:unexpected_field"]);
  });

  it("rejects malformed JSON and extra fields even when no argument is expected", () => {
    expect(errors("{", empty)).toEqual(["input:malformed_json"]);
    expect(errors("", empty)).toEqual(["input:malformed_json"]);
    expect(errors({ policy: "execute_now" }, empty)).toEqual(["input:unexpected_field"]);
    expect(errors(JSON.parse('{"__proto__":{"a":1}}'), empty)).toEqual(["input:unexpected_field"]);
    expect(errors(Object.create({ name: "abc" }))).toEqual(["input:type"]);
    expect(errors({}, empty)).toEqual([]);
  });

  it("caps aggregate object arguments just like raw input", () => {
    const properties = Object.fromEntries(Array.from({ length: 5 }, (_, i) => ["v" + i, { type: "string", maxLength: 8000 }]));
    const large = defineActionInputSchema({ ...empty, properties });
    const values = Object.fromEntries(Object.keys(properties).map((key) => [key, "a".repeat(8000)]));
    expect(errors(values, large)).toEqual(["input:too_large"]);
    expect(errors(JSON.stringify(values), large)).toEqual(["input:too_large"]);
  });

  it("never runs a getter", () => {
    let read = false;
    expect(errors({ get name() { read = true; return "abc"; } })).toEqual(["name:type"]);
    expect(read).toBe(false);
  });

  it("counts characters, not UTF-16 units", () => {
    expect(errors({ name: "🌙🌙🌙🌙" })).toEqual([]);
  });
});

it("canonicalJson ignores key order at every level", () => {
  expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
});
