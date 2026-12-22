import type { JsonObject } from "./capabilities.js";

/**
 * The only JSON Schema subset an action may use. Every keyword listed here is
 * enforced by {@link validateActionInput}; anything else is rejected at
 * registration so an unsupported keyword can never pass silently.
 */
export interface ActionInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, ActionInputProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export type ActionInputProperty =
  | {
      readonly type: "string";
      readonly description?: string;
      readonly enum?: readonly string[];
      readonly minLength?: number;
      readonly maxLength?: number;
    }
  | {
      readonly type: "integer" | "number";
      readonly description?: string;
      readonly minimum?: number;
      readonly maximum?: number;
    }
  | { readonly type: "boolean"; readonly description?: string };

export type ActionInputValidation =
  | { readonly ok: true; readonly value: JsonObject }
  | { readonly ok: false; readonly errors: readonly string[] };

const MAX_RAW_JSON_LENGTH = 32_768;
const MAX_STRING_LENGTH = 8_000;
const MAX_ENUM_VALUES = 200;
const PROPERTY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const PROPERTY_KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  string: new Set(["type", "description", "enum", "minLength", "maxLength"]),
  integer: new Set(["type", "description", "minimum", "maximum"]),
  number: new Set(["type", "description", "minimum", "maximum"]),
  boolean: new Set(["type", "description"]),
};
const SCHEMA_KEYWORDS = new Set(["type", "properties", "required", "additionalProperties"]);

/** Identity and authority. The server derives these; a model never supplies them. */
const IDENTITY_NAME =
  /^(?:user|account|actor|owner|tenant|entity|taxpayer|customer|profile|member|sender)_?(?:ids?|uuid|key|ref)$/;
const AUTHORITY_NAME =
  /^(?:(?:role|scope|is_?admin|permission|entitlement)s?|(?:app|conversation|chat|turn|idempotency|confirmation)_?(?:id|key|code)|(?:session|binding|channel|policy)(?:_?(?:id|key|revision|token|name|type))?|policies|channels|sessions)$/;
const PRICE_NAME =
  /^(?:price|amount|total|discount|currency|fee|credits?)(?:_?(?:vnd|usd))?$/;
const CREDENTIAL_NAME =
  /^(?:(?:[a-z0-9]+_)*(?:token|password|passwd|passcode|secret|credentials?|otp|jwt|cookie|signature)|(?:access|refresh|id|session|auth|bearer|csrf)token|authorization|auth|api_?key|private_?key|bearer)$/;

function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

/** Why a model must not be allowed to set a field with this name, or null. */
export function forbiddenInputNameReason(
  name: string,
): "identity" | "authority" | "price" | "credential" | null {
  const normalized = snakeCase(name).replace(/_+/g, "_");
  const compact = normalized.replace(/_/g, "");
  if (IDENTITY_NAME.test(normalized) || IDENTITY_NAME.test(compact)) return "identity";
  if (AUTHORITY_NAME.test(normalized) || AUTHORITY_NAME.test(compact)) return "authority";
  if (PRICE_NAME.test(normalized) || PRICE_NAME.test(compact)) return "price";
  if (CREDENTIAL_NAME.test(normalized) || CREDENTIAL_NAME.test(compact)) return "credential";
  return null;
}

export function isReservedKey(name: string): boolean {
  return name === "prototype" || name in Object.prototype;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** Lone surrogates and NUL break JSON stores and hashing. */
export function isWellFormedText(value: string): boolean {
  if (value.includes("\u0000")) return false;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Deterministic JSON: keys sorted at every level. Input must already be JSON. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function assertBound(
  value: unknown,
  where: string,
  accept: (candidate: number) => boolean,
): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !accept(value)) {
    throw new TypeError(`${where} is not a valid bound`);
  }
}

function copyProperty(raw: unknown, where: string): ActionInputProperty {
  if (!isPlainObject(raw)) throw new TypeError(`${where} must be an object`);
  const type = raw.type;
  const allowed =
    typeof type === "string" && Object.hasOwn(PROPERTY_KEYWORDS, type)
      ? PROPERTY_KEYWORDS[type]
      : undefined;
  if (!allowed) throw new TypeError(`${where}.type is not supported`);
  for (const keyword of Object.keys(raw)) {
    if (!allowed.has(keyword)) {
      throw new TypeError(`${where} uses unsupported schema keyword "${keyword}" for ${String(type)}`);
    }
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new TypeError(`${where}.description must be a string`);
  }
  if (type === "string") {
    const values = raw.enum;
    if (values !== undefined) {
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        values.length > MAX_ENUM_VALUES ||
        values.some((entry) => typeof entry !== "string" || !isWellFormedText(entry)) ||
        new Set(values).size !== values.length
      ) {
        throw new TypeError(`${where}.enum must be a non-empty list of unique strings`);
      }
    }
    const isLength = (candidate: number) =>
      Number.isInteger(candidate) && candidate >= 0 && candidate <= MAX_STRING_LENGTH;
    assertBound(raw.minLength, `${where}.minLength`, isLength);
    assertBound(raw.maxLength, `${where}.maxLength`, (value) => isLength(value) && value > 0);
    if (values === undefined && raw.maxLength === undefined) {
      throw new TypeError(`${where} is an unbounded string: set maxLength or enum`);
    }
    if (
      typeof raw.minLength === "number" &&
      typeof raw.maxLength === "number" &&
      raw.minLength > raw.maxLength
    ) {
      throw new TypeError(`${where} has minLength above maxLength`);
    }
    return Object.freeze({
      ...raw,
      ...(values === undefined ? {} : { enum: Object.freeze([...(values as string[])]) }),
    }) as unknown as ActionInputProperty;
  }
  if (type === "integer" || type === "number") {
    const isValue = (candidate: number) =>
      type === "integer" ? Number.isSafeInteger(candidate) : Number.isFinite(candidate);
    assertBound(raw.minimum, `${where}.minimum`, isValue);
    assertBound(raw.maximum, `${where}.maximum`, isValue);
    if (
      typeof raw.minimum === "number" &&
      typeof raw.maximum === "number" &&
      raw.minimum > raw.maximum
    ) {
      throw new TypeError(`${where} has minimum above maximum`);
    }
  }
  return Object.freeze({ ...raw }) as unknown as ActionInputProperty;
}

/** Validate a schema at registration and return a frozen copy. Throws on any problem. */
export function defineActionInputSchema(raw: unknown, where = "input"): ActionInputSchema {
  if (!isPlainObject(raw)) throw new TypeError(`${where} must be an object schema`);
  for (const keyword of Object.keys(raw)) {
    if (!SCHEMA_KEYWORDS.has(keyword)) {
      throw new TypeError(`${where} uses unsupported schema keyword "${keyword}"`);
    }
  }
  if (raw.type !== "object") throw new TypeError(`${where}.type must be "object"`);
  if (raw.additionalProperties !== false) {
    throw new TypeError(`${where}.additionalProperties must be false`);
  }
  if (!isPlainObject(raw.properties)) throw new TypeError(`${where}.properties must be an object`);
  const properties: Record<string, ActionInputProperty> = {};
  for (const name of Object.keys(raw.properties)) {
    if (!PROPERTY_NAME.test(name) || isReservedKey(name)) {
      throw new TypeError(`${where} has an invalid or reserved field name "${name}"`);
    }
    const reason = forbiddenInputNameReason(name);
    if (reason) {
      throw new TypeError(
        `${where} field "${name}" is a server-owned ${reason} field; never accept it from the model`,
      );
    }
    properties[name] = copyProperty(raw.properties[name], `${where}.${name}`);
  }
  const required = raw.required;
  if (required !== undefined) {
    if (
      !Array.isArray(required) ||
      new Set(required).size !== required.length ||
      required.some((name) => typeof name !== "string" || !Object.hasOwn(properties, name))
    ) {
      throw new TypeError(`${where}.required names an unknown or repeated field`);
    }
  }
  return Object.freeze({
    type: "object" as const,
    properties: Object.freeze(properties),
    ...(required === undefined ? {} : { required: Object.freeze([...(required as string[])]) }),
    additionalProperties: false as const,
  });
}

function propertyError(property: ActionInputProperty, value: unknown): string | null {
  switch (property.type) {
    case "string": {
      if (typeof value !== "string") return "type";
      if (!isWellFormedText(value)) return "malformed_text";
      if (property.enum && !property.enum.includes(value)) return "enum";
      const length = value.length > MAX_STRING_LENGTH * 2 ? Infinity : [...value].length;
      if (property.minLength !== undefined && length < property.minLength) return "min_length";
      if (length > (property.maxLength ?? MAX_STRING_LENGTH)) return "max_length";
      return null;
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "type";
      if (property.type === "integer" && !Number.isSafeInteger(value)) return "type";
      if (property.minimum !== undefined && value < property.minimum) return "minimum";
      if (property.maximum !== undefined && value > property.maximum) return "maximum";
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : "type";
  }
}

/**
 * Strict validation with no coercion and no defaults. A string is treated as
 * the raw JSON arguments of a provider tool call and must parse. Errors are
 * stable `field:code` pairs and never repeat a value or an unknown field name.
 */
export function validateActionInput(
  schema: ActionInputSchema,
  raw: unknown,
): ActionInputValidation {
  let candidate = raw;
  if (typeof raw === "string") {
    if (raw.length > MAX_RAW_JSON_LENGTH) return { ok: false, errors: ["input:too_large"] };
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, errors: ["input:malformed_json"] };
    }
  }
  if (!isPlainObject(candidate)) return { ok: false, errors: ["input:type"] };

  const errors: string[] = [];
  const value: Record<string, string | number | boolean> = {};
  const seen = new Set<string>();
  for (const key of Reflect.ownKeys(candidate)) {
    if (typeof key !== "string" || !Object.hasOwn(schema.properties, key)) {
      if (!errors.includes("input:unexpected_field")) errors.push("input:unexpected_field");
      continue;
    }
    seen.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      errors.push(`${key}:type`);
      continue;
    }
    const entry: unknown = descriptor.value;
    const error = propertyError(schema.properties[key] as ActionInputProperty, entry);
    if (error) errors.push(`${key}:${error}`);
    else value[key] = Object.is(entry, -0) ? 0 : (entry as string | number | boolean);
  }
  for (const name of schema.required ?? []) {
    if (!seen.has(name)) errors.push(`${name}:required`);
  }
  if (errors.length === 0 && JSON.stringify(value).length > MAX_RAW_JSON_LENGTH) {
    return { ok: false, errors: ["input:too_large"] };
  }
  return errors.length > 0
    ? { ok: false, errors: Object.freeze(errors) }
    : { ok: true, value: Object.freeze(value) };
}
