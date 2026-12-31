import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  buildLinkCompleteCanonicalInput,
  buildLinkStatusCanonicalInput,
  computeClientMetadataDigest,
  computeLinkCompleteRequestDigest,
  computeLinkStatusRequestDigest,
  sha256Hex,
  validateCallbackRequest,
  validateClientAssertion,
  validateDiscoveryDocument,
  validateTokenResponseBody,
  verifyIdToken,
  type AtumIdClientMetadata,
} from "../src/index.js";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/atum-id-v1", import.meta.url));
const AUTHORITATIVE_SPEC_DIR =
  process.env.ATUM_ID_SPEC_DIR ??
  "/Users/NM/Projects/atum-platform-worktrees/atum-id-phase0/spec/atum-id/v1";

interface FrozenFixtures {
  readonly clock: { readonly now: number; readonly now_iso: string; readonly clock_skew_seconds: number };
  readonly environment: {
    readonly issuer: string;
    readonly link_complete_url: string;
    readonly link_status_url: string;
  };
  readonly keys: Record<string, { readonly public_jwk: Record<string, unknown> }>;
  readonly jwks_sets: Record<string, readonly (string | Record<string, unknown>)[]>;
  readonly clients: Record<
    string,
    { readonly metadata: { readonly jwks: { readonly keys: readonly Record<string, unknown>[] } } }
  >;
}

interface FrozenVectorsFile {
  readonly contract_id: string;
  readonly version: number;
  readonly status: string;
  readonly fixtures: FrozenFixtures;
  readonly vectors: readonly Record<string, unknown>[];
}

const vectorsFile = JSON.parse(
  readFileSync(join(FIXTURE_DIR, "vectors.json"), "utf8"),
) as FrozenVectorsFile;
const { fixtures, vectors } = vectorsFile;

const jwksSets: Record<string, readonly Record<string, unknown>[]> = {};
for (const [name, entries] of Object.entries(fixtures.jwks_sets)) {
  jwksSets[name] = entries.map((entry) =>
    typeof entry === "string" ? fixtures.keys[entry]!.public_jwk : entry,
  );
}

describe("spec/atum-id/v1 PINNED-SHA256 integrity", () => {
  it("matches every pinned SHA-256 digest in PINNED-SHA256", () => {
    const pinnedText = readFileSync(join(FIXTURE_DIR, "PINNED-SHA256"), "utf8");
    const lines = pinnedText.trim().split("\n");
    expect(lines.length).toBe(3);

    for (const line of lines) {
      const match = /^([0-9a-f]{64})  (.+)$/u.exec(line);
      expect(match, `Malformed PINNED-SHA256 line: ${line}`).not.toBeNull();
      const [, expectedHash, filename] = match!;
      const actualHash = createHash("sha256")
        .update(readFileSync(join(FIXTURE_DIR, filename!)))
        .digest("hex");
      expect(actualHash, `SHA-256 mismatch for ${filename}`).toBe(expectedHash);
    }

    // If the authoritative platform spec directory is present on this machine, assert byte equality.
    const authoritativePin = join(AUTHORITATIVE_SPEC_DIR, "PINNED-SHA256");
    if (existsSync(authoritativePin)) {
      expect(pinnedText).toBe(readFileSync(authoritativePin, "utf8"));
    }
  });
});

describe("spec/atum-id/v1 request_digest vectors (15)", () => {
  const digestVectors = vectors.filter((v) => v.kind === "request_digest");
  const canonicalDigests: Record<string, string> = {};

  it("has all 15 frozen request_digest vectors", () => {
    expect(digestVectors.length).toBe(15);
  });

  for (const vector of digestVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, () => {
      const input = vector.input as Record<string, string>;
      const derived = vector.derived as Record<string, string>;
      const expectObj = vector.expect as Record<string, string>;
      const isComplete = vector.digest === "link_complete";

      if (vector.variant === "canonical") {
        const canonicalUtf8 = isComplete
          ? buildLinkCompleteCanonicalInput({
              url: input.url!,
              accessToken: input.access_token!,
              claimId: input.claim_id!,
              claimToken: input.claim_token!,
            })
          : buildLinkStatusCanonicalInput({
              url: input.url!,
              claimId: input.claim_id!,
              linkAttempt: input.link_attempt!,
            });
        const digest = isComplete
          ? computeLinkCompleteRequestDigest({
              url: input.url!,
              accessToken: input.access_token!,
              claimId: input.claim_id!,
              claimToken: input.claim_token!,
            })
          : computeLinkStatusRequestDigest({
              url: input.url!,
              claimId: input.claim_id!,
              linkAttempt: input.link_attempt!,
            });

        expect(canonicalUtf8).toBe(derived.canonical_utf8);
        expect(digest).toBe(derived.sha256);
        if (isComplete) {
          expect(sha256Hex(input.access_token!)).toBe(derived.token_sha256);
          expect(sha256Hex(input.claim_token!)).toBe(derived.claim_token_sha256);
        } else {
          expect(sha256Hex(input.link_attempt!)).toBe(derived.link_attempt_sha256);
        }
        canonicalDigests[id] = digest;
      } else {
        expect(expectObj.result).toBe("must_differ");
        const canonicalDigest = isComplete
          ? computeLinkCompleteRequestDigest({
              url: input.url!,
              accessToken: input.access_token!,
              claimId: input.claim_id!,
              claimToken: input.claim_token!,
            })
          : computeLinkStatusRequestDigest({
              url: input.url!,
              claimId: input.claim_id!,
              linkAttempt: input.link_attempt!,
            });
        expect(derived.sha256).not.toBe(canonicalDigest);
        expect(derived.sha256).not.toBe(canonicalDigests[expectObj.from!]);
      }
    });
  }
});

describe("spec/atum-id/v1 client_metadata_digest vectors (1)", () => {
  const metadataVectors = vectors.filter((v) => v.kind === "client_metadata_digest");

  it("matches frozen metadata_sha256 byte for byte", () => {
    expect(metadataVectors.length).toBe(1);
    const vec = metadataVectors[0]!;
    const derived = vec.derived as { readonly sha256: string };
    expect(computeClientMetadataDigest(vec.metadata as AtumIdClientMetadata)).toBe(derived.sha256);
  });
});

describe("spec/atum-id/v1 id_token vectors (82)", () => {
  const idTokenVectors = vectors.filter((v) => v.kind === "id_token");

  it("has all 82 frozen id_token vectors", () => {
    expect(idTokenVectors.length).toBe(82);
  });

  for (const vector of idTokenVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, async () => {
      const token = vector.token as { readonly jwt: string };
      const ctx = vector.context as {
        readonly client_id: string;
        readonly nonce: string;
        readonly now: number;
        readonly jwks: string;
      };
      const expected = vector.expect as { readonly result: "accept" | "reject"; readonly reason?: string };

      const result = await verifyIdToken(token.jwt, {
        issuer: fixtures.environment.issuer,
        clientId: ctx.client_id,
        nonce: ctx.nonce,
        nowSeconds: ctx.now,
        jwks: jwksSets[ctx.jwks]!,
      });

      if (expected.result === "accept") {
        expect(result.ok, `Expected accept for ${id}, got ${!result.ok ? result.reason : ""}`).toBe(true);
      } else {
        expect(result.ok, `Expected reject(${expected.reason}) for ${id}`).toBe(false);
        if (!result.ok) {
          expect(result.reason).toBe(expected.reason);
        }
      }
    });
  }
});

describe("spec/atum-id/v1 client_assertion vectors (42)", () => {
  const assertionVectors = vectors.filter((v) => v.kind === "client_assertion");

  it("has all 42 frozen client_assertion vectors", () => {
    expect(assertionVectors.length).toBe(42);
  });

  for (const vector of assertionVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, async () => {
      const kind = vector.assertion_kind as "token" | "link_complete" | "link_status";
      const token = vector.token as { readonly jwt: string };
      const ctx = vector.context as {
        readonly client_id: string;
        readonly now: number;
        readonly seen_jti: readonly string[];
        readonly request?: Record<string, string>;
      };
      const expected = vector.expect as { readonly result: "accept" | "reject"; readonly reason?: string };
      const client = fixtures.clients[ctx.client_id];

      let expectedDigest: string | null = null;
      if (kind === "link_complete" && ctx.request) {
        expectedDigest = computeLinkCompleteRequestDigest({
          url: fixtures.environment.link_complete_url,
          accessToken: ctx.request.access_token!,
          claimId: ctx.request.claim_id!,
          claimToken: ctx.request.claim_token!,
        });
      } else if (kind === "link_status" && ctx.request) {
        expectedDigest = computeLinkStatusRequestDigest({
          url: fixtures.environment.link_status_url,
          claimId: ctx.request.claim_id!,
          linkAttempt: ctx.request.link_attempt!,
        });
      }

      const audienceMap = {
        token: `${fixtures.environment.issuer}token`,
        link_complete: fixtures.environment.link_complete_url,
        link_status: fixtures.environment.link_status_url,
      } as const;

      const result = await validateClientAssertion(token.jwt, {
        kind,
        clientId: ctx.client_id,
        audience: audienceMap[kind],
        clientKeys: client ? client.metadata.jwks.keys : [],
        nowSeconds: ctx.now,
        seenJti: ctx.seen_jti,
        expectedDigest,
      });

      if (expected.result === "accept") {
        expect(result.ok, `Expected accept for ${id}, got ${!result.ok ? result.reason : ""}`).toBe(true);
      } else {
        expect(result.ok, `Expected reject(${expected.reason}) for ${id}`).toBe(false);
        if (!result.ok) {
          expect(result.reason).toBe(expected.reason);
        }
      }
    });
  }
});

describe("spec/atum-id/v1 rp_callback vectors (29)", () => {
  const callbackVectors = vectors.filter((v) => v.kind === "rp_callback");

  it("has all 29 frozen rp_callback vectors", () => {
    expect(callbackVectors.length).toBe(29);
  });

  for (const vector of callbackVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, () => {
      const req = vector.request as {
        readonly method: string;
        readonly query: string;
        readonly headers?: Record<string, string>;
      };
      const ctx = vector.context as {
        readonly binding: "match" | "missing" | "duplicate" | "mismatch";
        readonly transaction: "valid" | "unknown" | "spent" | "expired";
      };
      const expected = vector.expect as {
        readonly outcome: "exchange" | "reject";
        readonly reason: string | null;
        readonly state_spent: boolean;
      };

      const got = validateCallbackRequest(req, ctx, fixtures.environment.issuer);
      expect({
        outcome: got.outcome,
        reason: got.reason,
        state_spent: got.stateSpent,
      }).toEqual(expected);
    });
  }
});

describe("spec/atum-id/v1 discovery vectors (37)", () => {
  const discoveryVectors = vectors.filter((v) => v.kind === "discovery");
  const docs: Record<string, Record<string, unknown>> = {};

  it("has all 37 frozen discovery vectors", () => {
    expect(discoveryVectors.length).toBe(37);
  });

  for (const vector of discoveryVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, () => {
      let document = vector.document as Record<string, unknown> | undefined;
      if (!document) {
        const base = docs[String(vector.base)]!;
        const patch = vector.patch as {
          readonly set?: Record<string, unknown>;
          readonly remove?: readonly string[];
        };
        document = { ...base, ...(patch.set ?? {}) };
        for (const key of patch.remove ?? []) delete document[key];
      } else {
        docs[id] = document;
      }
      const expected = vector.expect as {
        readonly result: "accept" | "reject";
        readonly reasons?: readonly string[];
      };

      const reasons = validateDiscoveryDocument(document, fixtures.environment.issuer);
      if (expected.result === "accept") {
        expect(reasons).toEqual([]);
      } else {
        expect(reasons).toEqual(expected.reasons ?? []);
      }
    });
  }
});

describe("spec/atum-id/v1 token_response vectors (10)", () => {
  const tokenRespVectors = vectors.filter((v) => v.kind === "token_response");

  it("has all 10 frozen token_response vectors", () => {
    expect(tokenRespVectors.length).toBe(10);
  });

  for (const vector of tokenRespVectors) {
    const id = String(vector.id);
    it(`${id}: ${String(vector.title)}`, () => {
      const expected = vector.expect as {
        readonly result: "accept" | "reject";
        readonly violations?: readonly string[];
      };
      const got = validateTokenResponseBody(vector.response);
      if (expected.result === "accept") {
        expect(got.ok).toBe(true);
      } else {
        expect(got.ok).toBe(false);
        if (!got.ok) {
          expect(got.violations).toEqual(expected.violations ?? []);
        }
      }
    });
  }
});
