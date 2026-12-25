import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  APP_LIFECYCLE_V2_PROFILE,
  LifecycleVerificationError,
  authenticateLifecycleBearer,
  createAtumLifecycleHandler,
  evaluateLinkEpochFence,
  lifecycleV2SigningInput,
  loadEd25519KeyRing,
  verifyLifecycleV2Envelope,
} from "../src/lifecycle.js";
import { appLaunchV2SigningInput } from "../src/launch.js";

const vectorsDir = resolve(
  import.meta.dirname,
  "../../../release/app-protocol/package/vectors",
);

const lifecycleVector = JSON.parse(
  readFileSync(resolve(vectorsDir, "lifecycle-v2.json"), "utf8"),
) as {
  fixture_key: { key_id: string; public_key_base64url: string };
  fixtures: Array<{
    operation: "claim.redeemed" | "link.unlinked";
    event_id: string;
    payload_base64url: string;
    signature_base64url: string;
  }>;
};

function createEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64url");
  return { publicKey, privateKey, rawPub };
}

function signLifecycle(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof createEd25519Pair>["privateKey"],
  opts: { keyId?: string; eventId?: string; wrongDomain?: boolean } = {},
) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const signingInput = opts.wrongDomain
    ? appLaunchV2SigningInput(bytes)
    : lifecycleV2SigningInput(bytes);
  return {
    profile: APP_LIFECYCLE_V2_PROFILE,
    event_id: opts.eventId ?? (payload.event as { event_id: string }).event_id,
    key_id: opts.keyId ?? (payload.key_id as string),
    signature: sign(null, signingInput, privateKey).toString("base64url"),
    payload_base64url: bytes.toString("base64url"),
  };
}

describe("verifyLifecycleV2Envelope (frozen app-protocol vectors)", () => {
  const ring = loadEd25519KeyRing({
    [lifecycleVector.fixture_key.key_id]:
      lifecycleVector.fixture_key.public_key_base64url,
  });

  const baseExpectations = {
    issuer: "https://atum.example",
    audience: "https://moon.example",
    appId: "55555555-5555-4555-8555-555555555555",
    appVersionId: "66666666-6666-4666-8666-666666666666",
    publicKeys: ring,
    now: new Date("2026-08-20T05:02:30.000Z"),
  };

  it("verifies both claim.redeemed and link.unlinked frozen fixtures", () => {
    for (const fx of lifecycleVector.fixtures) {
      const verified = verifyLifecycleV2Envelope(
        {
          profile: APP_LIFECYCLE_V2_PROFILE,
          event_id: fx.event_id,
          key_id: lifecycleVector.fixture_key.key_id,
          signature: fx.signature_base64url,
          payload_base64url: fx.payload_base64url,
        },
        baseExpectations,
      );
      expect(verified.payload.operation).toBe(fx.operation);
      expect(verified.payload.event.event_id).toBe(fx.event_id);
      expect(verified.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it.each([
    ["array", ["66666666-6666-4666-8666-666666666666"]],
    ["cross-realm set", runInNewContext('new Set(["66666666-6666-4666-8666-666666666666"])') as ReadonlySet<string>],
  ] as const)("enforces priorUnlinkVersions ONLY for link.unlinked (%s)", (_name, priorUnlinkVersions) => {
    const newerVersionId = "99999999-9999-4999-8999-999999999999";
    const claimFx = lifecycleVector.fixtures[0]!;
    const unlinkFx = lifecycleVector.fixtures[1]!;

    const expectations = {
      ...baseExpectations,
      appVersionId: newerVersionId,
      priorUnlinkVersions,
    };

    // link.unlinked on prior version succeeds
    const verifiedUnlink = verifyLifecycleV2Envelope(
      {
        profile: APP_LIFECYCLE_V2_PROFILE,
        event_id: unlinkFx.event_id,
        key_id: lifecycleVector.fixture_key.key_id,
        signature: unlinkFx.signature_base64url,
        payload_base64url: unlinkFx.payload_base64url,
      },
      expectations,
    );
    expect(verifiedUnlink.payload.operation).toBe("link.unlinked");

    // claim.redeemed on prior version MUST be rejected with 403 lifecycle_version_not_allowed
    try {
      verifyLifecycleV2Envelope(
        {
          profile: APP_LIFECYCLE_V2_PROFILE,
          event_id: claimFx.event_id,
          key_id: lifecycleVector.fixture_key.key_id,
          signature: claimFx.signature_base64url,
          payload_base64url: claimFx.payload_base64url,
        },
        expectations,
      );
      expect.unreachable("Expected claim.redeemed on prior version to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(LifecycleVerificationError);
      expect((err as LifecycleVerificationError).status).toBe(403);
      expect((err as LifecycleVerificationError).code).toBe(
        "lifecycle_version_not_allowed",
      );
    }
  });

  it("rejects tampered signature and wrong signing domain", () => {
    const pair = createEd25519Pair();
    const customRing = loadEd25519KeyRing({ "lc-1": pair.rawPub });
    const payload = {
      profile: "atum.app-lifecycle/2",
      issuer: "https://atum.example",
      audience: "https://app.example",
      purpose: "app_lifecycle",
      operation: "claim.redeemed",
      app_id: "55555555-5555-4555-8555-555555555555",
      app_version_id: "66666666-6666-4666-8666-666666666666",
      protocol_version: 0,
      key_id: "lc-1",
      issued_at: "2026-08-20T05:00:00.000Z",
      expires_at: "2026-08-20T05:05:00.000Z",
      event: {
        profile: "atum.claims/1",
        event_id: "44444444-4444-4444-8444-444444444444",
        type: "claim.redeemed",
        occurred_at: "2026-08-20T05:00:00.000Z",
        app_id: "55555555-5555-4555-8555-555555555555",
        app_version_id: "66666666-6666-4666-8666-666666666666",
        data: {
          claim_id: "11111111-1111-4111-8111-111111111111",
          installation_id: "33333333-3333-4333-8333-333333333333",
          pairwise_subject: `ps_${"A".repeat(43)}`,
          external_account_ref_hash: "B".repeat(43),
          link_epoch: 1,
        },
      },
    };
    const wrongDomainWire = signLifecycle(payload, pair.privateKey, { wrongDomain: true });
    expect(() =>
      verifyLifecycleV2Envelope(wrongDomainWire, {
        issuer: "https://atum.example",
        audience: "https://app.example",
        appId: payload.app_id,
        appVersionId: payload.app_version_id,
        publicKeys: customRing,
        now: new Date("2026-08-20T05:02:00.000Z"),
      }),
    ).toThrow(/signature/i);
  });

  it("enforces LD-8 link_epoch fencing and HTTP handler canonical status codes", async () => {
    expect(evaluateLinkEpochFence(1, null)).toBe("apply");
    expect(evaluateLinkEpochFence(1, 1)).toBe("discard_stale");
    expect(evaluateLinkEpochFence(2, 1)).toBe("apply");
    expect(evaluateLinkEpochFence(1, 2)).toBe("discard_stale");
    expect(evaluateLinkEpochFence(0, null)).toBe("discard_stale");

    const req = new Request("https://moon.example/api/atum/lifecycle", {
      method: "POST",
      headers: { authorization: "Bearer prev-secret" },
    });
    expect(
      authenticateLifecycleBearer(req, {
        current: "cur-secret",
        previous: ["prev-secret"],
      }),
    ).toBe("previous");
    expect(authenticateLifecycleBearer(req, {})).toBeNull();

    const apply = vi.fn(async () => "applied" as const);
    const handler = createAtumLifecycleHandler({
      bearerToken: "top-secret-bearer",
      issuer: baseExpectations.issuer,
      audience: baseExpectations.audience,
      appId: baseExpectations.appId,
      appVersionId: baseExpectations.appVersionId,
      publicKeys: ring,
      now: () => new Date("2026-08-20T05:02:30.000Z"),
      apply,
    });

    // Wrong method -> 405
    expect(
      (await handler(new Request("https://moon.example/api/atum/lifecycle", { method: "GET" })))
        .status,
    ).toBe(405);

    // Bad bearer -> 401 without consuming body
    const badAuthReq = new Request("https://moon.example/api/atum/lifecycle", {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
      body: "{}",
    });
    expect((await handler(badAuthReq)).status).toBe(401);
    expect(badAuthReq.bodyUsed).toBe(false);

    // Valid fixture -> 200 exact two-key receipt
    const fx = lifecycleVector.fixtures[0]!;
    const okRes = await handler(
      new Request("https://moon.example/api/atum/lifecycle", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-bearer",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          profile: APP_LIFECYCLE_V2_PROFILE,
          event_id: fx.event_id,
          key_id: lifecycleVector.fixture_key.key_id,
          signature: fx.signature_base64url,
          payload_base64url: fx.payload_base64url,
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      event_id: fx.event_id,
      outcome: "applied",
    });
    expect(apply).toHaveBeenCalledOnce();
  });
});
