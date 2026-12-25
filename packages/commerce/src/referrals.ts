import type { MaybePromise } from "./types.js";

export const DEFAULT_REFERRAL_BONUS_MESSAGES = 3;

export interface DeriveReferralCodeOptions {
  /** Short uppercase prefix, e.g. `"NOBI"` or `"MOON"`. Defaults to `"REF"`. */
  readonly prefix?: string;
  /** App-scoped domain separation salt. */
  readonly salt?: string;
  /** Hex characters appended after `<PREFIX>-`. Defaults to 6. */
  readonly length?: number;
}

export interface ReferralEntryView {
  readonly refereeAccountId: string;
  readonly displayName: string;
  readonly rewarded: boolean;
  readonly createdAt: string;
}

export interface ReferralSummaryView {
  readonly referralCode: string;
  readonly inviteLink: string;
  readonly bonusMessages: number;
  readonly referredCount: number;
  readonly rewardedCount: number;
  readonly referred: readonly {
    readonly name: string;
    readonly rewarded: boolean;
    readonly createdAt: string;
  }[];
}

export interface ClaimReferralInput {
  readonly code: string;
  readonly refereeAccountId: string;
  readonly refereeDisplayName: string;
  readonly bonusMessages?: number;
  readonly nowIso?: string;
}

export type ClaimReferralResult =
  | {
      /** Attribution recorded. Reconcile this source with the host before retrying a grant. */
      readonly status: "reward_unconfirmed";
      readonly referrerAccountId: string;
      readonly sourceRef: string;
    }
  | {
      readonly status: "rewarded";
      readonly referrerAccountId: string;
      readonly bonusMessages: number;
      readonly sourceRef: string;
    }
  | {
      readonly status: "already_claimed";
      readonly referrerAccountId: string;
    }
  | { readonly status: "not_found" }
  | { readonly status: "self_referral" }
  | { readonly status: "invalid_code" }
  | { readonly status: "ineligible"; readonly reason: string };

export interface ReferralHost {
  resolveReferrerByCode(code: string): MaybePromise<string | null>;
  getExistingReferrerForReferee(refereeAccountId: string): MaybePromise<string | null>;
  checkRefereeEligibility?(
    refereeAccountId: string,
  ): MaybePromise<{ readonly eligible: boolean; readonly reason?: string }>;
  recordAttribution(input: {
    readonly referrerAccountId: string;
    readonly refereeAccountId: string;
    readonly refereeDisplayName: string;
    readonly code: string;
    readonly createdAt: string;
  }): MaybePromise<{ readonly recorded: boolean }>;
  grantBonusMessages(input: {
    readonly referrerAccountId: string;
    readonly amount: number;
    readonly sourceRef: string;
  }): MaybePromise<{ readonly granted: boolean }>;
  markAttributionRewarded?(input: {
    readonly referrerAccountId: string;
    readonly refereeAccountId: string;
    readonly rewarded: boolean;
  }): MaybePromise<void>;
}

export function normalizeReferralCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
}

/**
 * Deterministically derives a human-shareable referral code (`<PREFIX>-<HEX>`)
 * using Web Crypto SHA-256 so it works identically in Node, Edge, and Browser.
 */
const UTF8_ENCODER = new TextEncoder();
const HEX_UPPER = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0").toUpperCase());

export async function deriveReferralCode(
  accountId: string,
  options: DeriveReferralCodeOptions = {},
): Promise<string> {
  const prefix = (options.prefix ?? "REF").trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || "REF";
  const salt = options.salt ?? "expert-sdk-ref-v1";
  const length = Math.max(4, Math.min(16, Math.trunc(options.length ?? 6)));
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(`${salt}:${accountId}`)),
  );
  let hex = "";
  for (let i = 0; hex.length < length && i < digest.length; i += 1) hex += HEX_UPPER[digest[i]!];
  return `${prefix}-${hex.slice(0, length)}`;
}

export function buildReferralInviteLink(
  origin: string,
  referralCode: string,
  paramName: string = "ref",
): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/?${encodeURIComponent(paramName)}=${encodeURIComponent(referralCode)}`;
}

export function buildReferralSummary(input: {
  readonly referralCode: string;
  readonly inviteLink: string;
  readonly bonusMessages?: number;
  readonly entries: readonly ReferralEntryView[];
}): ReferralSummaryView {
  const bonusMessages = input.bonusMessages ?? DEFAULT_REFERRAL_BONUS_MESSAGES;
  const rewardedCount = input.entries.filter((entry) => entry.rewarded).length;
  return {
    referralCode: input.referralCode,
    inviteLink: input.inviteLink,
    bonusMessages,
    referredCount: input.entries.length,
    rewardedCount,
    referred: input.entries.map((entry) => ({
      name: entry.displayName,
      rewarded: entry.rewarded,
      createdAt: entry.createdAt,
    })),
  };
}

/**
 * Host-owned referral claim coordinator enforcing:
 * - code normalization
 * - self-referral block
 * - idempotent single-claim per referee
 * - optional eligibility gate (e.g. referee completed onboarding / first profile)
 * - idempotent bonus message grant keyed by `referral:<refereeAccountId>`
 */
export async function claimReferral(
  input: ClaimReferralInput,
  host: ReferralHost,
): Promise<ClaimReferralResult> {
  const normalized = normalizeReferralCode(input.code);
  if (normalized.length < 4 || normalized.length > 32) {
    return { status: "invalid_code" };
  }

  const referrerAccountId = await host.resolveReferrerByCode(normalized);
  if (!referrerAccountId) {
    return { status: "not_found" };
  }
  if (referrerAccountId === input.refereeAccountId) {
    return { status: "self_referral" };
  }

  const existingReferrer = await host.getExistingReferrerForReferee(
    input.refereeAccountId,
  );
  if (existingReferrer) {
    return { status: "already_claimed", referrerAccountId: existingReferrer };
  }

  if (host.checkRefereeEligibility) {
    const eligibility = await host.checkRefereeEligibility(input.refereeAccountId);
    if (!eligibility.eligible) {
      return {
        status: "ineligible",
        reason: eligibility.reason ?? "referee_not_eligible",
      };
    }
  }

  const createdAt = input.nowIso ?? new Date().toISOString();
  const recorded = await host.recordAttribution({
    referrerAccountId,
    refereeAccountId: input.refereeAccountId,
    refereeDisplayName: input.refereeDisplayName,
    code: normalized,
    createdAt,
  });
  if (!recorded.recorded) {
    return { status: "already_claimed", referrerAccountId };
  }

  const bonusMessages = input.bonusMessages ?? DEFAULT_REFERRAL_BONUS_MESSAGES;
  const sourceRef = `referral:${input.refereeAccountId}`;
  const grant = await host.grantBonusMessages({
    referrerAccountId,
    amount: bonusMessages,
    sourceRef,
  });
  if (grant.granted !== true) {
    return { status: "reward_unconfirmed", referrerAccountId, sourceRef };
  }

  if (host.markAttributionRewarded) {
    await host.markAttributionRewarded({
      referrerAccountId,
      refereeAccountId: input.refereeAccountId,
      rewarded: grant.granted,
    });
  }

  return {
    status: "rewarded",
    referrerAccountId,
    bonusMessages,
    sourceRef,
  };
}
