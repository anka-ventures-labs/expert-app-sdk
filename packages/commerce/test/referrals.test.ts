import { describe, expect, it } from "vitest";
import {
  buildReferralInviteLink,
  buildReferralSummary,
  claimReferral,
  deriveReferralCode,
  type ReferralHost,
} from "../src/index.js";

describe("Referral coordinator", () => {
  it("does not report a reward or overwrite attribution when a grant is unconfirmed", async () => {
    const result = await claimReferral({
      code: "REF-123456", refereeAccountId: "bob", refereeDisplayName: "Bob",
    }, {
      resolveReferrerByCode: () => "alice",
      getExistingReferrerForReferee: () => null,
      recordAttribution: () => ({ recorded: true }),
      grantBonusMessages: () => ({ granted: false }),
      markAttributionRewarded: () => { throw new Error("grant not confirmed"); },
    });
    expect(result).toEqual({
      status: "reward_unconfirmed", referrerAccountId: "alice", sourceRef: "referral:bob",
    });
  });

  it("derives deterministic prefixed codes and blocks self-referral & double claims", async () => {
    const code = await deriveReferralCode("acc_alice", {
      prefix: "NOBI",
      salt: "nobitax-ref-v1",
    });
    expect(code).toMatch(/^NOBI-[0-9A-F]{6}$/);
    expect(buildReferralInviteLink("https://nobitax.vn/", code)).toBe(
      `https://nobitax.vn/?ref=${code}`,
    );

    const attributions = new Map<string, string>();
    const grantedRefs = new Set<string>();
    const host: ReferralHost = {
      resolveReferrerByCode: (candidate) => (candidate === code ? "acc_alice" : null),
      getExistingReferrerForReferee: (refereeId) => attributions.get(refereeId) ?? null,
      recordAttribution: ({ refereeAccountId, referrerAccountId }) => {
        if (attributions.has(refereeAccountId)) return { recorded: false };
        attributions.set(refereeAccountId, referrerAccountId);
        return { recorded: true };
      },
      grantBonusMessages: ({ sourceRef }) => {
        if (grantedRefs.has(sourceRef)) return { granted: false };
        grantedRefs.add(sourceRef);
        return { granted: true };
      },
    };

    const selfAttempt = await claimReferral(
      { code, refereeAccountId: "acc_alice", refereeDisplayName: "Alice" },
      host,
    );
    expect(selfAttempt).toEqual({ status: "self_referral" });

    const first = await claimReferral(
      { code: code.toLowerCase(), refereeAccountId: "acc_bob", refereeDisplayName: "Bob" },
      host,
    );
    expect(first).toEqual({
      status: "rewarded",
      referrerAccountId: "acc_alice",
      bonusMessages: 3,
      sourceRef: "referral:acc_bob",
    });

    const repeat = await claimReferral(
      { code, refereeAccountId: "acc_bob", refereeDisplayName: "Bob" },
      host,
    );
    expect(repeat).toEqual({
      status: "already_claimed",
      referrerAccountId: "acc_alice",
    });

    const summary = buildReferralSummary({
      referralCode: code,
      inviteLink: buildReferralInviteLink("https://nobitax.vn", code),
      entries: [
        {
          refereeAccountId: "acc_bob",
          displayName: "Bob",
          rewarded: true,
          createdAt: "2026-12-13T10:00:00Z",
        },
      ],
    });
    expect(summary.referredCount).toBe(1);
    expect(summary.rewardedCount).toBe(1);
  });
});
