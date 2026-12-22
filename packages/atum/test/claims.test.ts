import { describe, expect, it, vi } from "vitest";
import {
  CLAIM_PROFILE_V1,
  CLAIM_PROFILE_V2,
  deriveClaimIdempotencyKey,
  hashExternalAccountRef,
  issueAccountClaim,
  validateRedemptionUriOrigin,
} from "../src/claims.js";

describe("outbound atum.claims/2 issuer", () => {
  it("derives deterministic 43-char HMAC external_account_ref_hash and guards redemption_uri origin", () => {
    const refA = hashExternalAccountRef({
      accountId: "acc_123",
      secret: "super-secret-hmac-key-0123456789",
      appId: "taylor",
    });
    const refB = hashExternalAccountRef({
      accountId: "acc_123",
      secret: "super-secret-hmac-key-0123456789",
      appId: "taylor",
    });
    const refOther = hashExternalAccountRef({
      accountId: "acc_123",
      secret: "different-secret-key-0123456789",
      appId: "taylor",
    });

    expect(refA).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(refA).toBe(refB);
    expect(refA).not.toBe(refOther);
    expect(() =>
      hashExternalAccountRef({ accountId: "acc_1", secret: "short" }),
    ).toThrow(/16/);

    expect(
      deriveClaimIdempotencyKey({
        appId: "app-1",
        accountId: "acc_1",
        idempotencyKey: "req-12345678",
      }),
    ).toMatch(/^[0-9a-f]{64}$/);

    expect(
      validateRedemptionUriOrigin(
        "https://api.atumplatform.com/claims/redeem",
        "https://api.atumplatform.com",
      )?.href,
    ).toBe("https://api.atumplatform.com/claims/redeem");
    expect(
      validateRedemptionUriOrigin(
        "https://evil.example/claims/redeem",
        "https://api.atumplatform.com",
      ),
    ).toBeNull();
    expect(
      validateRedemptionUriOrigin(
        "https://api.atumplatform.com/claims/redeem?x=1",
        "https://api.atumplatform.com",
      ),
    ).toBeNull();
  });

  it("issues an atum.claims/2 claim and appends claim_token strictly in URL fragment", async () => {
    const nowMs = Date.parse("2026-11-04T00:00:00.000Z");
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.profile).toBe(CLAIM_PROFILE_V2);
      expect(sent.link_attempt).toBe("A".repeat(43));
      return new Response(
        JSON.stringify({
          profile: CLAIM_PROFILE_V2,
          claim_id: "11111111-1111-4111-8111-111111111111",
          claim_token: "T".repeat(43),
          status: "pending",
          expires_at: "2026-11-04T00:05:00.000Z",
          redemption_uri: "https://api.atumplatform.com/link/redeem",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });

    const result = await issueAccountClaim({
      platformOrigin: "https://api.atumplatform.com",
      credential: "claim_secret_token",
      externalAccountRefHash: "R".repeat(43),
      idempotencyKey: "claim_12345678",
      returnUri: "https://app.example/atum/callback",
      linkAttempt: "A".repeat(43),
      ttlSeconds: 300,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    expect(result).toEqual({
      ok: true,
      profile: CLAIM_PROFILE_V2,
      claimId: "11111111-1111-4111-8111-111111111111",
      expiresAt: "2026-11-04T00:05:00.000Z",
      redemptionUrl: `https://api.atumplatform.com/link/redeem#${"T".repeat(43)}`,
    });
  });

  it("rejects mismatched redemption_uri origin, excessive expiry, and 200 replay", async () => {
    const nowMs = Date.parse("2026-11-04T00:00:00.000Z");
    const base = {
      platformOrigin: "https://api.atumplatform.com",
      credential: "claim_secret_token",
      externalAccountRefHash: "R".repeat(43),
      idempotencyKey: "claim_12345678",
      returnUri: "https://app.example/atum/callback",
      ttlSeconds: 300,
      now: () => nowMs,
    };

    const evilOriginRes = await issueAccountClaim({
      ...base,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            profile: CLAIM_PROFILE_V1,
            claim_id: "11111111-1111-4111-8111-111111111111",
            claim_token: "T".repeat(43),
            status: "pending",
            expires_at: "2026-11-04T00:05:00.000Z",
            redemption_uri: "https://phishing.example/redeem",
          }),
          { status: 201 },
        )) as unknown as typeof fetch,
    });
    expect(evilOriginRes).toMatchObject({
      ok: false,
      status: 409,
      error: "redemption_origin_mismatch",
    });

    const badExpiryRes = await issueAccountClaim({
      ...base,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            profile: CLAIM_PROFILE_V1,
            claim_id: "11111111-1111-4111-8111-111111111111",
            claim_token: "T".repeat(43),
            status: "pending",
            expires_at: "2026-11-04T01:00:00.000Z",
            redemption_uri: "https://api.atumplatform.com/redeem",
          }),
          { status: 201 },
        )) as unknown as typeof fetch,
    });
    expect(badExpiryRes).toMatchObject({
      ok: false,
      status: 409,
      error: "claim_expiry_invalid",
    });

    const replayRes = await issueAccountClaim({
      ...base,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            profile: CLAIM_PROFILE_V1,
            claim_id: "11111111-1111-4111-8111-111111111111",
            expires_at: "2026-11-04T00:05:00.000Z",
            token_returned: false,
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(replayRes).toMatchObject({
      ok: false,
      status: 409,
      error: "claim_restart_required",
    });
  });
});
