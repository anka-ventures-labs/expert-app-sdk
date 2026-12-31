import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";

import {
  ATUM_ID_LINK_COMPLETE_ASSERTION_TYP,
  ATUM_ID_LINK_COMPLETE_DOMAIN,
  ATUM_ID_LINK_STATUS_ASSERTION_TYP,
  ATUM_ID_LINK_STATUS_DOMAIN,
  ATUM_ID_PARAMETERS,
  B64U43_PATTERN,
  KID_PATTERN,
  UUID_PATTERN,
} from "./constants.js";
import { assertServerOnly } from "./server-only.js";
import {
  AtumIdError,
  type AtumIdClientMetadata,
  type AtumIdGeneratedKeyPair,
  type AtumIdJwks,
  type AtumIdPrivateJwk,
  type AtumIdPublicJwk,
} from "./types.js";

const PUBLIC_JWK_KEYS = new Set(["kty", "crv", "x", "y", "kid", "alg", "use"]);
const PRIVATE_JWK_KEYS = new Set(["kty", "crv", "x", "y", "d", "kid", "alg", "use"]);

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function randomBase64url(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Strict UTF-8 JSON parser matching `spec/atum-id/v1` rules:
 * rejects BOM, duplicate object keys, invalid escapes, and trailing data.
 */
export function parseStrictJson(raw: string): unknown {
  if (raw.charCodeAt(0) === 0xfeff) {
    throw new SyntaxError("Unexpected UTF-8 byte order mark");
  }
  let index = 0;
  const fail = (reason: string): never => {
    throw new SyntaxError(`${reason} at ${index}`);
  };
  const skipWhitespace = (): void => {
    while (index < raw.length && " \t\n\r".includes(raw[index]!)) index += 1;
  };
  const consumeLiteral = (word: string): void => {
    if (raw.slice(index, index + word.length) !== word) fail("Invalid JSON");
    index += word.length;
  };
  const parseString = (): string => {
    consumeLiteral('"');
    let out = "";
    for (;;) {
      if (index >= raw.length) fail("Unterminated string");
      const ch = raw[index]!;
      if (ch === '"') {
        index += 1;
        return out;
      }
      if (ch === "\\") {
        const next = raw[index + 1];
        if (next === '"') { out += '"'; index += 2; continue; }
        if (next === "\\") { out += "\\"; index += 2; continue; }
        if (next === "/") { out += "/"; index += 2; continue; }
        if (next === "b") { out += "\b"; index += 2; continue; }
        if (next === "f") { out += "\f"; index += 2; continue; }
        if (next === "n") { out += "\n"; index += 2; continue; }
        if (next === "r") { out += "\r"; index += 2; continue; }
        if (next === "t") { out += "\t"; index += 2; continue; }
        const hex = raw.slice(index + 2, index + 6);
        if (next !== "u" || !/^[0-9a-fA-F]{4}$/u.test(hex)) fail("Invalid unicode escape");
        out += String.fromCharCode(parseInt(hex, 16));
        index += 6;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) fail("Control character in string");
      out += ch;
      index += 1;
    }
  };
  const parseValue = (): unknown => {
    skipWhitespace();
    const ch = raw[index];
    if (ch === "{") {
      index += 1;
      const out: Record<string, unknown> = {};
      skipWhitespace();
      if (raw[index] === "}") {
        index += 1;
        return out;
      }
      for (;;) {
        skipWhitespace();
        const key = parseString();
        if (hasOwn(out, key)) fail(`Duplicate key ${key}`);
        skipWhitespace();
        consumeLiteral(":");
        Object.defineProperty(out, key, {
          value: parseValue(),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipWhitespace();
        if (raw[index] === ",") {
          index += 1;
          continue;
        }
        consumeLiteral("}");
        return out;
      }
    }
    if (ch === "[") {
      index += 1;
      const out: unknown[] = [];
      skipWhitespace();
      if (raw[index] === "]") {
        index += 1;
        return out;
      }
      for (;;) {
        out.push(parseValue());
        skipWhitespace();
        if (raw[index] === ",") {
          index += 1;
          continue;
        }
        consumeLiteral("]");
        return out;
      }
    }
    if (ch === '"') return parseString();
    if (ch === "t") { consumeLiteral("true"); return true; }
    if (ch === "f") { consumeLiteral("false"); return false; }
    if (ch === "n") { consumeLiteral("null"); return null; }
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(raw.slice(index));
    if (!match) return fail("Invalid JSON value");
    index += match[0].length;
    return Number(match[0]);
  };
  const result = parseValue();
  skipWhitespace();
  if (index !== raw.length) fail("Trailing data");
  return result;
}

export function parseStrictJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = parseStrictJson(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isValidPublicJwk(value: unknown): value is AtumIdPublicJwk {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== PUBLIC_JWK_KEYS.size || keys.some((k) => !PUBLIC_JWK_KEYS.has(k))) {
    return false;
  }
  return (
    value.kty === "EC" &&
    value.crv === "P-256" &&
    typeof value.x === "string" &&
    B64U43_PATTERN.test(value.x) &&
    typeof value.y === "string" &&
    B64U43_PATTERN.test(value.y) &&
    typeof value.kid === "string" &&
    KID_PATTERN.test(value.kid) &&
    value.alg === "ES256" &&
    value.use === "sig"
  );
}

export function isValidPrivateJwk(value: unknown): value is AtumIdPrivateJwk {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== PRIVATE_JWK_KEYS.size || keys.some((k) => !PRIVATE_JWK_KEYS.has(k))) {
    return false;
  }
  return (
    value.kty === "EC" &&
    value.crv === "P-256" &&
    typeof value.x === "string" &&
    B64U43_PATTERN.test(value.x) &&
    typeof value.y === "string" &&
    B64U43_PATTERN.test(value.y) &&
    typeof value.d === "string" &&
    B64U43_PATTERN.test(value.d) &&
    typeof value.kid === "string" &&
    KID_PATTERN.test(value.kid) &&
    value.alg === "ES256" &&
    value.use === "sig"
  );
}

export function validateOpJwks(jwks: unknown): AtumIdJwks {
  if (!isPlainObject(jwks) || Object.keys(jwks).length !== 1 || !Array.isArray(jwks.keys)) {
    throw new AtumIdError("invalid_configuration", "opJwks must be an object with a single `keys` array");
  }
  if (jwks.keys.length < 1 || jwks.keys.length > ATUM_ID_PARAMETERS.jwksKeysMax) {
    throw new AtumIdError(
      "invalid_configuration",
      `opJwks.keys must contain between 1 and ${ATUM_ID_PARAMETERS.jwksKeysMax} keys`,
    );
  }
  const seenKids = new Set<string>();
  const validated: AtumIdPublicJwk[] = [];
  for (const key of jwks.keys) {
    if (!isValidPublicJwk(key)) {
      throw new AtumIdError(
        "invalid_configuration",
        "Every key in opJwks.keys must be a valid ES256 P-256 public JWK with kid, alg, and use=sig",
      );
    }
    if (seenKids.has(key.kid)) {
      throw new AtumIdError("invalid_configuration", `Duplicate kid "${key.kid}" in opJwks`);
    }
    seenKids.add(key.kid);
    validated.push(Object.freeze({ ...key }));
  }
  return Object.freeze({ keys: Object.freeze(validated) });
}

/**
 * Generate a local ES256 (P-256) keypair formatted for static Atum ID client registration.
 * Server-only: never ship `privateJwk` to browser code or client bundles.
 */
export async function generateClientKeyPair(options?: {
  readonly kid?: string | undefined;
}): Promise<AtumIdGeneratedKeyPair> {
  assertServerOnly();
  const kid = options?.kid ?? `rp-${randomBytes(12).toString("hex")}`;
  if (!KID_PATTERN.test(kid)) {
    throw new AtumIdError(
      "invalid_configuration",
      "kid must match ^[A-Za-z0-9._-]{1,64}$",
    );
  }
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const rawPub = await exportJWK(publicKey);
  const rawPriv = await exportJWK(privateKey);

  const publicJwk: AtumIdPublicJwk = Object.freeze({
    kty: "EC",
    crv: "P-256",
    x: String(rawPub.x),
    y: String(rawPub.y),
    kid,
    alg: "ES256",
    use: "sig",
  });
  const privateJwk: AtumIdPrivateJwk = Object.freeze({
    ...publicJwk,
    d: String(rawPriv.d),
  });

  if (!isValidPublicJwk(publicJwk) || !isValidPrivateJwk(privateJwk)) {
    throw new AtumIdError("server_error", "Generated keypair failed P-256 ES256 JWK validation");
  }
  return Object.freeze({ kid, publicJwk, privateJwk });
}

/**
 * Canonical UTF-8 bytes and SHA-256 hex digest for `POST <issuer>link/complete`.
 * Matches `spec/atum-id/v1/contract.json` `request_digests.link_complete` byte for byte.
 */
export function buildLinkCompleteCanonicalInput(input: {
  readonly url: string;
  readonly accessToken: string;
  readonly claimId: string;
  readonly claimToken: string;
}): string {
  return [
    ATUM_ID_LINK_COMPLETE_DOMAIN,
    "POST",
    input.url,
    sha256Hex(input.accessToken),
    input.claimId,
    sha256Hex(input.claimToken),
  ]
    .map((line) => `${line}\n`)
    .join("");
}

export function computeLinkCompleteRequestDigest(input: {
  readonly url: string;
  readonly accessToken: string;
  readonly claimId: string;
  readonly claimToken: string;
}): string {
  if (!UUID_PATTERN.test(input.claimId)) {
    throw new AtumIdError("invalid_request", "claimId must be a lowercase UUID");
  }
  return sha256Hex(buildLinkCompleteCanonicalInput(input));
}

/**
 * Canonical UTF-8 bytes and SHA-256 hex digest for `POST <issuer>link/status`.
 * Matches `spec/atum-id/v1/contract.json` `request_digests.link_status` byte for byte.
 */
export function buildLinkStatusCanonicalInput(input: {
  readonly url: string;
  readonly claimId: string;
  readonly linkAttempt: string;
}): string {
  return [
    ATUM_ID_LINK_STATUS_DOMAIN,
    "POST",
    input.url,
    input.claimId,
    sha256Hex(input.linkAttempt),
  ]
    .map((line) => `${line}\n`)
    .join("");
}

export function computeLinkStatusRequestDigest(input: {
  readonly url: string;
  readonly claimId: string;
  readonly linkAttempt: string;
}): string {
  if (!UUID_PATTERN.test(input.claimId)) {
    throw new AtumIdError("invalid_request", "claimId must be a lowercase UUID");
  }
  return sha256Hex(buildLinkStatusCanonicalInput(input));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Canonical JSON SHA-256 digest of static client registration metadata (`metadata_sha256`).
 */
export function computeClientMetadataDigest(metadata: AtumIdClientMetadata): string {
  const sorted = {
    ...metadata,
    jwks: {
      keys: [...metadata.jwks.keys].sort((a, b) =>
        a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0,
      ),
    },
  };
  return sha256Hex(canonicalJson(sorted));
}

export async function signLinkClientAssertion(options: {
  readonly kind: "link_complete" | "link_status";
  readonly clientId: string;
  readonly audience: string;
  readonly requestDigest: string;
  readonly privateJwk: AtumIdPrivateJwk;
  readonly nowSeconds: number;
  readonly ttlSeconds?: number | undefined;
  readonly jti?: string | undefined;
}): Promise<string> {
  assertServerOnly();
  const ttl = options.ttlSeconds ?? ATUM_ID_PARAMETERS.clientAssertionLifetimeSecondsMax;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > ATUM_ID_PARAMETERS.clientAssertionLifetimeSecondsMax) {
    throw new AtumIdError("invalid_request", "Client assertion lifetime must be 1..60 seconds");
  }
  const jti = options.jti ?? randomBase64url(32);
  const typ =
    options.kind === "link_complete"
      ? ATUM_ID_LINK_COMPLETE_ASSERTION_TYP
      : ATUM_ID_LINK_STATUS_ASSERTION_TYP;

  const key = await importJWK(options.privateJwk, "ES256");
  return new SignJWT({ atum_request_digest: options.requestDigest })
    .setProtectedHeader({ alg: "ES256", kid: options.privateJwk.kid, typ })
    .setIssuer(options.clientId)
    .setSubject(options.clientId)
    .setAudience(options.audience)
    .setIssuedAt(options.nowSeconds)
    .setExpirationTime(options.nowSeconds + ttl)
    .setJti(jti)
    .sign(key);
}
