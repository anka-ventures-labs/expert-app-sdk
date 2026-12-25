import { createPublicKey, verify, type KeyObject } from "node:crypto";

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export const KEY_ID_PATTERN = /^[!-~]{1,128}$/u;
export const RAW_ED25519_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const ED25519_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/u;
export const ROUTE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;
export const PAIRWISE_SUBJECT_PATTERN = /^ps_[A-Za-z0-9_-]{43}$/u;
export const EXTERNAL_REF_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const UTC_MILLIS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * Exact canonical HTTPS origin grammar shared with `@atum-platform/app-protocol`:
 * lowercase ASCII DNS labels with letter-initial final label (no IP literals),
 * optional non-default port 1..65535 excluding 443, no userinfo/path/query/hash.
 */
export const CANONICAL_ATUM_ORIGIN_PATTERN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?$/u;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isUtcMillisTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_MILLIS_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export function isCanonicalAtumOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  const match = CANONICAL_ATUM_ORIGIN_PATTERN.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (port < 1 || port > 65_535 || port === 443) return false;
  }
  if (!value.includes("xn--")) return true;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "" &&
      value === url.origin
    );
  } catch {
    return false;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasExactKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  let count = 0;
  for (const _key in value) {
    if (Object.prototype.hasOwnProperty.call(value, _key)) count += 1;
  }
  if (count !== keys.length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, keys[i]!)) return false;
  }
  return true;
}

/**
 * Strict preserved-JSON scanner shared by signed wire verifiers
 * (`atum.app-launch/1`, `atum.app-launch/2`, `atum.app-lifecycle/2`).
 *
 * Rejects UTF-8 BOMs, invalid UTF-8, duplicate object keys, non-integer numbers,
 * integers outside JS safe-integer range, and trailing data without normalizing
 * or reserializing signed strings.
 */
export class JsonFrameScanner {
  private offset = 0;
  private readonly text: string;
  private readonly length: number;

  constructor(text: string) {
    this.text = text;
    this.length = text.length;
  }

  scan(): void {
    if (this.text.charCodeAt(0) === 0xfeff) {
      throw new SyntaxError("UTF-8 BOM is forbidden");
    }
    this.value();
    this.whitespace();
    if (this.offset !== this.length) {
      throw new SyntaxError("trailing JSON data");
    }
  }

  private whitespace(): void {
    const text = this.text;
    const len = this.length;
    let i = this.offset;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 32 || ch === 10 || ch === 13 || ch === 9) i += 1;
      else break;
    }
    this.offset = i;
  }

  private value(): void {
    this.whitespace();
    const ch = this.text.charCodeAt(this.offset);
    if (ch === 123) return this.object(); // '{'
    if (ch === 91) return this.array(); // '['
    if (ch === 34) {
      this.string(false);
      return;
    }
    if (ch === 116 && this.text.startsWith("true", this.offset)) {
      this.offset += 4;
      return;
    }
    if (ch === 102 && this.text.startsWith("false", this.offset)) {
      this.offset += 5;
      return;
    }
    if (ch === 110 && this.text.startsWith("null", this.offset)) {
      this.offset += 4;
      return;
    }
    if (ch === 45 || (ch >= 48 && ch <= 57)) {
      this.integer();
      return;
    }
    throw new SyntaxError(`invalid JSON value at offset ${this.offset}`);
  }

  private integer(): void {
    const text = this.text;
    const len = this.length;
    const start = this.offset;
    let i = start;
    if (text.charCodeAt(i) === 45) i += 1; // '-'
    if (i >= len) throw new SyntaxError(`invalid JSON value at offset ${start}`);
    const first = text.charCodeAt(i);
    if (first === 48) {
      i += 1;
    } else if (first >= 49 && first <= 57) {
      i += 1;
      while (i < len) {
        const d = text.charCodeAt(i);
        if (d >= 48 && d <= 57) i += 1;
        else break;
      }
    } else {
      throw new SyntaxError(`invalid JSON value at offset ${start}`);
    }
    if (i < len) {
      const next = text.charCodeAt(i);
      if (next === 46 || next === 101 || next === 69 || (next >= 48 && next <= 57)) {
        throw new SyntaxError("numbers must be canonical decimal integers");
      }
    }
    this.offset = i;
    const raw = text.slice(start, i);
    if (!Number.isSafeInteger(Number(raw))) {
      throw new SyntaxError("integer exceeds interoperable range");
    }
  }

  private object(): void {
    this.offset += 1;
    this.whitespace();
    if (this.text.charCodeAt(this.offset) === 125) {
      this.offset += 1;
      return;
    }
    const keys = new Set<string>();
    while (true) {
      this.whitespace();
      const key = this.string(true);
      if (keys.has(key)) throw new SyntaxError(`duplicate JSON key: ${key}`);
      keys.add(key);
      this.whitespace();
      if (this.text.charCodeAt(this.offset) !== 58) throw new SyntaxError("object key missing colon");
      this.offset += 1;
      this.value();
      this.whitespace();
      const next = this.text.charCodeAt(this.offset);
      if (next === 125) {
        this.offset += 1;
        return;
      }
      if (next !== 44) throw new SyntaxError("object member missing comma");
      this.offset += 1;
    }
  }

  private array(): void {
    this.offset += 1;
    this.whitespace();
    if (this.text.charCodeAt(this.offset) === 93) {
      this.offset += 1;
      return;
    }
    while (true) {
      this.value();
      this.whitespace();
      const next = this.text.charCodeAt(this.offset);
      if (next === 93) {
        this.offset += 1;
        return;
      }
      if (next !== 44) throw new SyntaxError("array value missing comma");
      this.offset += 1;
    }
  }

  private string(needValue: boolean): string {
    const text = this.text;
    const len = this.length;
    const start = this.offset;
    if (text.charCodeAt(start) !== 34) throw new SyntaxError("expected JSON string");
    let i = start + 1;
    let hasEscape = false;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 34) {
        this.offset = i + 1;
        if (hasEscape) return JSON.parse(text.slice(start, this.offset)) as string;
        return needValue ? text.slice(start + 1, i) : "";
      }
      if (ch < 32) throw new SyntaxError("unescaped control character in JSON string");
      if (ch === 92) {
        hasEscape = true;
        i += 1;
        if (text.charCodeAt(i) === 117) i += 4;
      }
      i += 1;
    }
    throw new SyntaxError("unterminated JSON string");
  }
}

/** Internal single-decode helper returning both the preserved text and parsed value. */
export function parsePreservedJsonFrameWithText(
  bytes: string | Uint8Array,
  maxBytes?: number,
): { readonly text: string; readonly value: unknown } {
  if (bytes instanceof Uint8Array) {
    if (bytes.byteLength === 0 || (maxBytes !== undefined && bytes.byteLength > maxBytes)) {
      throw new RangeError("JSON payload size out of bounds");
    }
    if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new SyntaxError("UTF-8 BOM is forbidden");
    }
  } else if (bytes.length === 0 || (maxBytes !== undefined && Buffer.byteLength(bytes, "utf8") > maxBytes)) {
    throw new RangeError("JSON payload size out of bounds");
  }
  const text = typeof bytes === "string" ? bytes : UTF8_DECODER.decode(bytes);
  new JsonFrameScanner(text).scan();
  return { text, value: JSON.parse(text) as unknown };
}

export function parsePreservedJsonFrame(
  bytes: string | Uint8Array,
  maxBytes?: number,
): unknown {
  return parsePreservedJsonFrameWithText(bytes, maxBytes).value;
}

export function decodeCanonicalBase64url(value: unknown, maxBytes: number): Uint8Array {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    value.length > Math.ceil((maxBytes * 4) / 3) ||
    !BASE64URL_PATTERN.test(value)
  ) {
    throw new SyntaxError("invalid base64url encoding");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength === 0 || decoded.byteLength > maxBytes || decoded.toString("base64url") !== value) {
    throw new SyntaxError("non-canonical or out-of-bounds base64url payload");
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

export interface Ed25519KeyRingEntry {
  readonly keyId: string;
  readonly publicKeyBase64url: string;
  readonly keyObject: KeyObject;
  readonly verifyUntilMs?: number;
}

export type Ed25519KeyRing = ReadonlyMap<string, Ed25519KeyRingEntry>;

export interface Ed25519KeySlotsInput {
  readonly currentKeyId?: string | undefined;
  readonly currentPublicKey?: string | undefined;
  readonly previousKeyId?: string | undefined;
  readonly previousPublicKey?: string | undefined;
  readonly previousVerifyUntil?: string | undefined;
}

export interface LoadEd25519KeyRingOptions {
  readonly now?: Date | undefined;
  /** Other key ring(s) whose key material must never collide with this ring. */
  readonly disjointFrom?: Ed25519KeyRing | readonly Ed25519KeyRing[] | undefined;
  /** Label used in error messages (e.g. "launch" or "lifecycle"). */
  readonly ringName?: string | undefined;
}

function buildKeyEntry(keyId: string, publicKeyBase64url: string, ringName: string): Ed25519KeyRingEntry {
  const id = keyId.trim();
  const key = publicKeyBase64url.trim();
  if (!KEY_ID_PATTERN.test(id)) throw new Error(`Invalid ${ringName} key_id`);
  if (!RAW_ED25519_PUBLIC_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid ${ringName} Ed25519 public key format for key_id "${id}"`);
  }
  const raw = Buffer.from(key, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== key) {
    throw new Error(`Non-canonical ${ringName} Ed25519 public key for key_id "${id}"`);
  }
  const keyObject = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
  return { keyId: id, publicKeyBase64url: key, keyObject };
}

/**
 * Verify two Ed25519 key rings share zero key material (contract invariant LA-10 / IO-4).
 * Throws if any public key appears in both rings.
 */
export function assertDisjointKeyRings(
  ringA: Ed25519KeyRing,
  ringB: Ed25519KeyRing,
  labelA = "launch",
  labelB = "lifecycle",
): void {
  const seen = new Set<string>();
  for (const entry of ringA.values()) seen.add(entry.publicKeyBase64url);
  for (const entry of ringB.values()) {
    if (seen.has(entry.publicKeyBase64url)) {
      throw new Error(`Ed25519 key ring collision: ${labelA} and ${labelB} rings share key material`);
    }
  }
}

export function loadEd25519KeyRing(
  source: string | Readonly<Record<string, string>> | Ed25519KeySlotsInput,
  options: LoadEd25519KeyRingOptions = {},
): Ed25519KeyRing {
  const ringName = options.ringName ?? "ed25519";
  const nowMs = (options.now ?? new Date()).getTime();
  const ring = new Map<string, Ed25519KeyRingEntry>();
  const rawKeys = new Set<string>();

  const add = (id: string, key: string, verifyUntilMs?: number): void => {
    const entry = buildKeyEntry(id, key, ringName);
    if (ring.has(entry.keyId)) throw new Error(`Duplicate ${ringName} key_id: "${entry.keyId}"`);
    if (rawKeys.has(entry.publicKeyBase64url)) {
      throw new Error(`Duplicate ${ringName} public key material across key IDs`);
    }
    ring.set(entry.keyId, verifyUntilMs === undefined ? entry : { ...entry, verifyUntilMs });
    rawKeys.add(entry.publicKeyBase64url);
  };

  const addRecord = (obj: Record<string, unknown>) => {
    for (const [id, value] of Object.entries(obj)) {
      if (typeof value !== "string") {
        throw new Error(`Expected string public key for ${ringName} key_id "${id}"`);
      }
      add(id, value);
    }
  };

  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return ring;
    const parsed = parsePreservedJsonFrame(trimmed);
    if (!isPlainObject(parsed)) throw new Error(`Expected ${ringName} JSON key map object`);
    addRecord(parsed);
  } else if (
    "currentKeyId" in source ||
    "currentPublicKey" in source ||
    "previousKeyId" in source ||
    "previousPublicKey" in source ||
    "previousVerifyUntil" in source
  ) {
    const slots = source as Ed25519KeySlotsInput;
    const curId = slots.currentKeyId?.trim();
    const curKey = slots.currentPublicKey?.trim();
    if (Boolean(curId) !== Boolean(curKey)) throw new Error(`Incomplete ${ringName} CURRENT key slot`);
    if (curId && curKey) add(curId, curKey);

    const prevId = slots.previousKeyId?.trim();
    const prevKey = slots.previousPublicKey?.trim();
    if (Boolean(prevId) !== Boolean(prevKey)) throw new Error(`Incomplete ${ringName} PREVIOUS key slot`);
    if (prevId && prevKey) {
      const untilRaw = slots.previousVerifyUntil?.trim();
      const untilMs = untilRaw ? Date.parse(untilRaw) : undefined;
      if (untilMs !== undefined && !Number.isFinite(untilMs)) {
        throw new Error(`Invalid ${ringName} previousVerifyUntil timestamp`);
      }
      if (untilMs === undefined || nowMs < untilMs) add(prevId, prevKey, untilMs);
    }
  } else {
    addRecord(source as Record<string, unknown>);
  }

  if (options.disjointFrom) {
    const others = Array.isArray(options.disjointFrom) ? options.disjointFrom : [options.disjointFrom];
    for (const other of others) assertDisjointKeyRings(ring, other, ringName, "other");
  }

  return ring;
}

export interface LoadEd25519KeyRingFromEnvOptions extends LoadEd25519KeyRingOptions {
  /** Prefix for slot variables: `<prefix>_KEY_ID_{CURRENT,PREVIOUS}` & `<prefix>_PUBLIC_KEY_{CURRENT,PREVIOUS}` & `<prefix>_PREVIOUS_VERIFY_UNTIL`. */
  readonly prefix: string;
  /** Optional JSON-map env variable name (e.g. `ATUM_LAUNCH_PUBLIC_KEYS`). Checked if slot vars are absent. */
  readonly jsonMapVar?: string | undefined;
}

export function loadEd25519KeyRingFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: LoadEd25519KeyRingFromEnvOptions,
): Ed25519KeyRing {
  const { prefix, jsonMapVar } = options;
  const currentKeyId = env[`${prefix}_KEY_ID_CURRENT`];
  const currentPublicKey = env[`${prefix}_PUBLIC_KEY_CURRENT`];
  const previousKeyId = env[`${prefix}_KEY_ID_PREVIOUS`];
  const previousPublicKey = env[`${prefix}_PUBLIC_KEY_PREVIOUS`];
  const previousVerifyUntil = env[`${prefix}_PREVIOUS_VERIFY_UNTIL`];
  const opts = { ...options, ringName: options.ringName ?? prefix };

  if (currentKeyId?.trim() || currentPublicKey?.trim() || previousKeyId?.trim() || previousPublicKey?.trim()) {
    return loadEd25519KeyRing(
      { currentKeyId, currentPublicKey, previousKeyId, previousPublicKey, previousVerifyUntil },
      opts,
    );
  }
  if (jsonMapVar && env[jsonMapVar]?.trim()) {
    return loadEd25519KeyRing(env[jsonMapVar]!, opts);
  }
  return new Map();
}

export function verifyEd25519Signature(
  signingInput: Uint8Array,
  signature: string,
  keyId: string,
  ring: Ed25519KeyRing,
  now?: Date,
): boolean {
  const entry = ring.get(keyId);
  if (
    !entry ||
    !ED25519_SIGNATURE_PATTERN.test(signature) ||
    (entry.verifyUntilMs !== undefined && !((now ? now.getTime() : Date.now()) < entry.verifyUntilMs))
  ) {
    return false;
  }
  const sigBytes = Buffer.from(signature, "base64url");
  if (sigBytes.length !== 64 || sigBytes.toString("base64url") !== signature) return false;
  try {
    return verify(null, signingInput, entry.keyObject, sigBytes);
  } catch {
    return false;
  }
}
