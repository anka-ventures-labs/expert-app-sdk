import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  APP_LAUNCH_V1_PROFILE,
  APP_LAUNCH_V2_PROFILE,
  LaunchError,
  appLaunchV1SigningInput,
  appLaunchV2SigningInput,
  assertDisjointKeyRings,
  bindingRevisionMatches,
  buildLaunchFailureHtml,
  buildLaunchFailureResponse,
  isTopLevelNavigation,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  parseLaunchCode,
  parsePreservedJsonFrame,
  redeemAndAuthorizePanelLaunch,
  verifyAppLaunchV1Envelope,
  verifyPanelLaunchEnvelope,
} from "../src/launch.js";
import { lifecycleV2SigningInput } from "../src/lifecycle.js";

const vectorsDir = resolve(
  import.meta.dirname,
  "../../../release/app-protocol/package/vectors",
);

function createEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64url");
  return { publicKey, privateKey, rawPub };
}

function signLaunchV2(
  payloadJson: string,
  privateKey: ReturnType<typeof createEd25519Pair>["privateKey"],
  overrides: Partial<{
    profile: typeof APP_LAUNCH_V2_PROFILE;
    launch_id: string;
    key_id: string;
    signature: string;
    domain: "v2" | "v1" | "lifecycle";
  }> = {},
) {
  const bytes = Buffer.from(payloadJson, "utf8");
  const signingInput =
    overrides.domain === "v1"
      ? appLaunchV1SigningInput(bytes)
      : overrides.domain === "lifecycle"
        ? lifecycleV2SigningInput(bytes)
        : appLaunchV2SigningInput(bytes);
  const sig = overrides.signature ?? sign(null, signingInput, privateKey).toString("base64url");
  return {
    profile: overrides.profile ?? APP_LAUNCH_V2_PROFILE,
    launch_id: overrides.launch_id ?? "40000000-0000-4000-8000-000000000001",
    key_id: overrides.key_id ?? "launch-key",
    signature: sig,
    payload_base64url: bytes.toString("base64url"),
  };
}

const VALID_V2_PAYLOAD = {
  profile: "atum.app-launch/2",
  issuer: "https://atum.example",
  audience: "https://app.example",
  purpose: "app_launch",
  operation: "session.create",
  app_id: "00000000-0000-4000-8000-000000000002",
  app_version_id: "40000000-0000-4000-8000-000000000010",
  protocol_version: 0,
  key_id: "launch-key",
  issued_at: "2026-11-04T00:00:00.000Z",
  expires_at: "2026-11-04T00:01:00.000Z",
  launch: {
    launch_id: "40000000-0000-4000-8000-000000000001",
    route_id: "library",
  },
  subject: {
    kind: "bot_api",
    bot_id: "00000000-0000-4000-8000-000000000002",
    user_id: 432100001,
    binding_revision: 0,
  },
  surface: "panel",
  embed: {
    profile: "atum.panel/1",
    chrome: "host",
  },
};

describe("Ed25519 key ring & preserved JSON frame", () => {
  it("loads slot-based and JSON-map rings and rejects duplicates or cross-ring collisions", () => {
    const k1 = createEd25519Pair();
    const k2 = createEd25519Pair();
    const k3 = createEd25519Pair();

    const ring = loadEd25519KeyRingFromEnv(
      {
        ATUM_LAUNCH_KEY_ID_CURRENT: "cur-1",
        ATUM_LAUNCH_PUBLIC_KEY_CURRENT: k1.rawPub,
        ATUM_LAUNCH_KEY_ID_PREVIOUS: "prev-1",
        ATUM_LAUNCH_PUBLIC_KEY_PREVIOUS: k2.rawPub,
        ATUM_LAUNCH_PREVIOUS_VERIFY_UNTIL: "2027-01-01T00:00:00.000Z",
      },
      { prefix: "ATUM_LAUNCH", now: new Date("2026-11-01T00:00:00.000Z") },
    );
    expect([...ring.keys()]).toEqual(["cur-1", "prev-1"]);

    // Retired previous key is omitted after verify_until.
    const retiredRing = loadEd25519KeyRingFromEnv(
      {
        ATUM_LAUNCH_KEY_ID_CURRENT: "cur-1",
        ATUM_LAUNCH_PUBLIC_KEY_CURRENT: k1.rawPub,
        ATUM_LAUNCH_KEY_ID_PREVIOUS: "prev-1",
        ATUM_LAUNCH_PUBLIC_KEY_PREVIOUS: k2.rawPub,
        ATUM_LAUNCH_PREVIOUS_VERIFY_UNTIL: "2026-10-01T00:00:00.000Z",
      },
      { prefix: "ATUM_LAUNCH", now: new Date("2026-11-01T00:00:00.000Z") },
    );
    expect([...retiredRing.keys()]).toEqual(["cur-1"]);

    // JSON map support.
    const jsonRing = loadEd25519KeyRing(JSON.stringify({ "json-k": k3.rawPub }));
    expect(jsonRing.has("json-k")).toBe(true);
    expect(() => assertDisjointKeyRings(ring, jsonRing)).not.toThrow();

    // Colliding ring MUST throw.
    const collidingRing = loadEd25519KeyRing({ "other-id": k1.rawPub });
    expect(() => assertDisjointKeyRings(ring, collidingRing)).toThrow(/collision/i);
    expect(() =>
      loadEd25519KeyRing({ "other-id": k1.rawPub }, { disjointFrom: ring }),
    ).toThrow(/collision/i);

    // Duplicate key IDs in JSON map or duplicate key material within one ring throw.
    expect(() =>
      loadEd25519KeyRing(`{"k":"${k1.rawPub}","k":"${k2.rawPub}"}`),
    ).toThrow(/duplicate/i);
    expect(() =>
      loadEd25519KeyRing({ a: k1.rawPub, b: k1.rawPub }),
    ).toThrow(/duplicate/i);

    // Half-configured slot throws.
    expect(() =>
      loadEd25519KeyRing({ currentKeyId: "only-id" }),
    ).toThrow(/incomplete/i);
  });

  it("rejects duplicate JSON keys, BOM, non-integer numbers, and trailing garbage", () => {
    expect(parsePreservedJsonFrame('{"a":1,"b":true}')).toEqual({ a: 1, b: true });
    expect(() => parsePreservedJsonFrame('{"a":1,"a":2}')).toThrow(/duplicate/i);
    expect(() => parsePreservedJsonFrame('{"outer":[{"a":1,"\\u0061":2}]}')).toThrow(/duplicate/i);
    expect(() =>
      parsePreservedJsonFrame(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")])),
    ).toThrow(/BOM/i);
    expect(() => parsePreservedJsonFrame('{"a":1.5}')).toThrow(/integer/i);
    expect(() => parsePreservedJsonFrame('{"a":1} trailing')).toThrow(/trailing/i);
  });
});

describe("verifyAppLaunchV1Envelope (frozen app-protocol vectors)", () => {
  const v1Vector = JSON.parse(
    readFileSync(resolve(vectorsDir, "app-launch-v1.json"), "utf8"),
  ) as {
    fixture_key: { key_id: string; public_key_base64url: string };
    fixtures: Array<{
      subject: "linked" | "shadow";
      launch_id: string;
      payload_base64url: string;
      signature_base64url: string;
    }>;
  };
  const ring = loadEd25519KeyRing({
    [v1Vector.fixture_key.key_id]: v1Vector.fixture_key.public_key_base64url,
  });

  it("verifies both linked and shadow frozen v1 fixtures", () => {
    for (const fx of v1Vector.fixtures) {
      const expectedRoute = fx.subject === "linked" ? "readings" : "chat";
      const verified = verifyAppLaunchV1Envelope(
        {
          profile: APP_LAUNCH_V1_PROFILE,
          launch_id: fx.launch_id,
          key_id: v1Vector.fixture_key.key_id,
          signature: fx.signature_base64url,
          payload_base64url: fx.payload_base64url,
        },
        {
          issuer: "https://atum.example",
          audience: "https://moon.example",
          appId: "55555555-5555-4555-8555-555555555555",
          appVersionId: "66666666-6666-4666-8666-666666666666",
          routeId: expectedRoute,
          publicKeys: ring,
          now: new Date("2026-09-02T10:00:30.000Z"),
        },
      );
      expect(verified.payload.subject.link_state).toBe(fx.subject);
      expect(verified.payload.launch.route_id).toBe(expectedRoute);
      expect(verified.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("rejects tampered signature, wrong route, and expired timestamp", () => {
    const fx = v1Vector.fixtures[0]!;
    const badSig =
      (fx.signature_base64url[0] === "A" ? "B" : "A") + fx.signature_base64url.slice(1);
    const baseOpts = {
      issuer: "https://atum.example",
      audience: "https://moon.example",
      appId: "55555555-5555-4555-8555-555555555555",
      appVersionId: "66666666-6666-4666-8666-666666666666",
      routeId: "readings",
      publicKeys: ring,
      now: new Date("2026-09-02T10:00:30.000Z"),
    };

    expect(() =>
      verifyAppLaunchV1Envelope(
        {
          profile: APP_LAUNCH_V1_PROFILE,
          launch_id: fx.launch_id,
          key_id: v1Vector.fixture_key.key_id,
          signature: badSig,
          payload_base64url: fx.payload_base64url,
        },
        baseOpts,
      ),
    ).toThrow(LaunchError);

    expect(() =>
      verifyAppLaunchV1Envelope(
        {
          profile: APP_LAUNCH_V1_PROFILE,
          launch_id: fx.launch_id,
          key_id: v1Vector.fixture_key.key_id,
          signature: fx.signature_base64url,
          payload_base64url: fx.payload_base64url,
        },
        { ...baseOpts, routeId: "chat" },
      ),
    ).toThrow(/route/i);

    expect(() =>
      verifyAppLaunchV1Envelope(
        {
          profile: APP_LAUNCH_V1_PROFILE,
          launch_id: fx.launch_id,
          key_id: v1Vector.fixture_key.key_id,
          signature: fx.signature_base64url,
          payload_base64url: fx.payload_base64url,
        },
        { ...baseOpts, now: new Date("2026-09-02T10:02:00.000Z") },
      ),
    ).toThrow(LaunchError);
  });
});

describe("verifyPanelLaunchEnvelope & redeemAndAuthorizePanelLaunch", () => {
  it("retires a previous key at its deadline even when the ring is cached", () => {
    const pair = createEd25519Pair();
    const now = new Date(VALID_V2_PAYLOAD.issued_at);
    const previousVerifyUntil = "2026-11-04T00:00:30.000Z";
    const publicKeys = loadEd25519KeyRing({
      previousKeyId: "launch-key", previousPublicKey: pair.rawPub, previousVerifyUntil,
    }, { now });
    const wire = signLaunchV2(JSON.stringify(VALID_V2_PAYLOAD), pair.privateKey);
    const expected = {
      issuer: VALID_V2_PAYLOAD.issuer, audience: VALID_V2_PAYLOAD.audience,
      appId: VALID_V2_PAYLOAD.app_id, appVersionId: VALID_V2_PAYLOAD.app_version_id,
      botId: VALID_V2_PAYLOAD.subject.bot_id, publicKeys, now,
    };
    expect(verifyPanelLaunchEnvelope(wire, expected).keyId).toBe("launch-key");
    expect(() => verifyPanelLaunchEnvelope(wire, {
      ...expected, now: new Date(previousVerifyUntil),
    })).toThrow(/signature/);
  });

  it("uses the configured API origin, fences stale bindings and rolls back authorization errors", async () => {
    const pair = createEd25519Pair();
    const payload = {
      ...VALID_V2_PAYLOAD, subject: { ...VALID_V2_PAYLOAD.subject, binding_revision: 3 },
    };
    const wire = signLaunchV2(JSON.stringify(payload), pair.privateKey);
    const urls: string[] = [];
    const reserveSession = vi.fn(async () => ({ outcome: "reserved" as const, sessionId: "pending" }));
    const revokeSession = vi.fn(async () => undefined);
    const activateSession = vi.fn(async () => true);
    const options = {
      issuer: payload.issuer, audience: payload.audience, appId: payload.app_id,
      appVersionId: payload.app_version_id, botId: payload.subject.bot_id,
      code: "A".repeat(43), publicKeys: loadEd25519KeyRing({ "launch-key": pair.rawPub }),
      botToken: "fixture", apiBase: "https://bot.example", now: () => new Date(payload.issued_at),
      fetch: async (input: string | URL | Request) => {
        urls.push(String(input));
        if (String(input).endsWith("/authorizeLaunch")) throw new Error("offline");
        return Response.json({ ok: true, result: { outcome: "redeemed", replay: false, wire } });
      },
      resolveBinding: async () => ({ ok: true as const, accountId: "account", bindingRevision: 4 }),
      reserveSession, activateSession, revokeSession,
    };
    expect(await redeemAndAuthorizePanelLaunch({ ...options, apiBase: "http://bot.example" }))
      .toMatchObject({ ok: false, failureClass: "launch_not_configured" });
    expect(urls).toHaveLength(0);
    expect(await redeemAndAuthorizePanelLaunch(options)).toMatchObject({ ok: false, failureClass: "unlinked" });
    expect(reserveSession).not.toHaveBeenCalled();
    expect(await redeemAndAuthorizePanelLaunch({
      ...options, resolveBinding: async () => ({ ok: true, accountId: "account", bindingRevision: 3 }),
    })).toMatchObject({ ok: false, retryable: true });
    expect(urls).toEqual(["https://bot.example/botfixture/redeemLaunch",
      "https://bot.example/botfixture/redeemLaunch", "https://bot.example/botfixture/authorizeLaunch"]);
    expect(activateSession).not.toHaveBeenCalled();
    expect(revokeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "pending", reason: "authorize_failed" }));
  });

  it("verifies a valid v2 panel envelope and rejects tampered sig, wrong domain, or duplicate JSON keys", () => {
    const pair = createEd25519Pair();
    const ring = loadEd25519KeyRing({ "launch-key": pair.rawPub });
    const wire = signLaunchV2(JSON.stringify(VALID_V2_PAYLOAD), pair.privateKey);
    const expectations = {
      issuer: "https://atum.example",
      audience: "https://app.example",
      appId: "00000000-0000-4000-8000-000000000002",
      appVersionId: "40000000-0000-4000-8000-000000000010",
      botId: "00000000-0000-4000-8000-000000000002",
      publicKeys: ring,
      allowedRoutes: ["library", "chat"],
      now: new Date("2026-11-04T00:00:30.000Z"),
    };

    const verified = verifyPanelLaunchEnvelope(wire, expectations);
    expect(verified.payload.subject.binding_revision).toBe(0);
    expect(verified.payload.launch.route_id).toBe("library");
    const allowedRoutes: ReadonlySet<string> = runInNewContext('new Set(["library"])');
    expect(verifyPanelLaunchEnvelope(wire, { ...expectations, allowedRoutes }).payload.launch.route_id).toBe("library");

    // Wrong signing domain (v1 or lifecycle) must fail.
    const wrongDomainWire = signLaunchV2(JSON.stringify(VALID_V2_PAYLOAD), pair.privateKey, {
      domain: "lifecycle",
    });
    expect(() => verifyPanelLaunchEnvelope(wrongDomainWire, expectations)).toThrow(LaunchError);

    // Duplicate JSON key signed by real key must fail preserved-JSON scanner.
    const dupJson = JSON.stringify(VALID_V2_PAYLOAD).replace(
      '"surface":"panel"',
      '"surface":"panel","surface":"panel"',
    );
    const dupWire = signLaunchV2(dupJson, pair.privateKey);
    expect(() => verifyPanelLaunchEnvelope(dupWire, expectations)).toThrow(LaunchError);
  });

  it("orchestrates 503 retry -> verify -> binding_revision 0 compat -> reserve -> authorizeLaunch -> activate", async () => {
    const pair = createEd25519Pair();
    const ring = loadEd25519KeyRing({ "launch-key": pair.rawPub });
    const wire = signLaunchV2(JSON.stringify(VALID_V2_PAYLOAD), pair.privateKey);
    const code = "A".repeat(43);

    const redeemLaunch = vi
      .fn()
      .mockResolvedValueOnce({ status: "pending", code: 503, retryAfterSeconds: 1 })
      .mockResolvedValueOnce({
        status: "accepted",
        value: { outcome: "redeemed", replay: false, wire },
      });
    const authorizeLaunch = vi
      .fn()
      .mockResolvedValue({ status: "accepted", value: true });
    const revokeSession = vi.fn(async () => undefined);

    const res = await redeemAndAuthorizePanelLaunch({
      code,
      issuer: "https://atum.example",
      audience: "https://app.example",
      appId: VALID_V2_PAYLOAD.app_id,
      appVersionId: VALID_V2_PAYLOAD.app_version_id,
      botId: VALID_V2_PAYLOAD.subject.bot_id,
      publicKeys: ring,
      botClient: { redeemLaunch, authorizeLaunch },
      allowedRoutes: ["library"],
      now: () => new Date("2026-11-04T00:00:30.000Z"),
      sleep: async () => undefined,
      resolveBinding: async ({ bindingRevision }) => {
        // Local binding at revision 4 accepts launch with binding_revision === 0 compat.
        if (!bindingRevisionMatches(4, bindingRevision)) {
          return { ok: false, failureClass: "unlinked" };
        }
        return { ok: true, accountId: "acc_1", bindingRevision: 4 };
      },
      reserveSession: async () => ({ outcome: "reserved", sessionId: "ses_1" }),
      activateSession: async () => true,
      revokeSession,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.accountId).toBe("acc_1");
      expect(res.sessionId).toBe("ses_1");
      expect(res.routeId).toBe("library");
    }
    expect(redeemLaunch).toHaveBeenCalledTimes(2);
    expect(authorizeLaunch).toHaveBeenCalledWith(VALID_V2_PAYLOAD.launch.launch_id);
    expect(revokeSession).not.toHaveBeenCalled();
  });

  it("revokes provisional session when authorizeLaunch returns false", async () => {
    const pair = createEd25519Pair();
    const ring = loadEd25519KeyRing({ "launch-key": pair.rawPub });
    const wire = signLaunchV2(JSON.stringify(VALID_V2_PAYLOAD), pair.privateKey);
    const revokeSession = vi.fn(async () => undefined);
    const activateSession = vi.fn(async () => true);

    const res = await redeemAndAuthorizePanelLaunch({
      code: "B".repeat(43),
      issuer: "https://atum.example",
      audience: "https://app.example",
      appId: VALID_V2_PAYLOAD.app_id,
      appVersionId: VALID_V2_PAYLOAD.app_version_id,
      botId: VALID_V2_PAYLOAD.subject.bot_id,
      publicKeys: ring,
      botClient: {
        redeemLaunch: vi.fn(async () => ({
          status: "accepted" as const,
          value: { outcome: "redeemed" as const, replay: false, wire },
        })),
        authorizeLaunch: vi.fn(async () => ({ status: "accepted" as const, value: false })),
      },
      now: () => new Date("2026-11-04T00:00:30.000Z"),
      resolveBinding: async () => ({ ok: true, accountId: "acc_1", bindingRevision: 0 }),
      reserveSession: async () => ({ outcome: "reserved", sessionId: "ses_provisional" }),
      activateSession,
      revokeSession,
    });

    expect(res).toMatchObject({
      ok: false,
      failureClass: "launch_not_authorized",
      status: 403,
    });
    expect(activateSession).not.toHaveBeenCalled();
    expect(revokeSession).toHaveBeenCalledWith({
      launchId: VALID_V2_PAYLOAD.launch.launch_id,
      sessionId: "ses_provisional",
      accountId: "acc_1",
      reason: "authorize_refused",
    });
  });

  it("builds safe escaped launch failure HTML and parses codes/navigation guards", () => {
    expect(parseLaunchCode(new URL(`https://app.example/launch?code=${"C".repeat(43)}`))).toBe(
      "C".repeat(43),
    );
    expect(parseLaunchCode(new URL(`https://app.example/launch?code=${"C".repeat(43)}&extra=1`))).toBeNull();
    expect(isTopLevelNavigation(new Request("https://app.example/launch", { headers: { "sec-fetch-mode": "cors" } }))).toBe(false);
    expect(isTopLevelNavigation(new Request("https://app.example/launch", { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }))).toBe(true);

    const failure = buildLaunchFailureHtml("launch_replayed", {
      appName: 'App <script>alert(1)</script>',
    });
    expect(failure.status).toBe(400);
    expect(failure.headers["atum-launch-error"]).toBe("launch_replayed");
    expect(failure.headers["x-frame-options"]).toBe("DENY");
    expect(failure.html).toContain('data-atum-launch-error="launch_replayed"');
    expect(failure.html).not.toContain("<script>");

    const resp = buildLaunchFailureResponse("unlinked");
    expect(resp.status).toBe(409);
    expect(resp.headers.get("atum-launch-error")).toBe("unlinked");
  });
});
