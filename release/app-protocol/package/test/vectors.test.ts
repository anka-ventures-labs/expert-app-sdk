import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  APP_LAUNCH_PROFILE,
  APP_LAUNCH_SIGNING_DOMAIN,
  APP_LIFECYCLE_V2_PROFILE,
  APP_LIFECYCLE_V2_SIGNING_DOMAIN,
  APP_PUBLIC_URL_PATTERN,
  AppLaunchEnvelopePayloadSchema,
  AppManageSchema,
  AppPanelSchema,
  AppPublicUrlSchema,
  BotApiErrorSchema,
  BotApiMethodRequestSchemas,
  BotApiMethodResponseSchemas,
  BotApiSupportedMethodSchema,
  BotApiUpdateSchema,
  LookPackPublishedSchema,
  appLaunchSigningInput,
  appManageSchemaForRoutes,
  appPanelSchemaForRoutes,
  classifyBotApiRejection,
  decodeLookPack,
  lifecycleSigningInput,
  lifecycleV2SigningInput,
  lookPackDigest,
  parseAppLaunchEnvelope,
  parseAppLaunchV2Envelope,
  parseLifecycleEnvelope,
  parseLifecycleV2Envelope,
  resolveLookPanelAppearance,
  sanitizeLookPackSvg,
  validateLookPackSubmission,
  type AppRouteDescriptor,
} from "../src/index.js";

const readVectorBytes = (name: string) => readFileSync(new URL(`../vectors/${name}`, import.meta.url));
const readVectorJson = <T = unknown>(name: string): T => JSON.parse(readVectorBytes(name).toString("utf8")) as T;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function ed25519PublicKeyFromBase64Url(raw: string) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64url")]),
    format: "der",
    type: "spki",
  });
}

function ed25519PrivateKeyFromSeedBase64Url(seed: string) {
  return createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "base64url")]),
    format: "der",
    type: "pkcs8",
  });
}

describe("vector manifest integrity", () => {
  const manifest = readVectorJson<{
    version: string;
    package_version: string;
    files: Record<string, { sha256: string; bytes: number }>;
    spec_pins: Record<string, string>;
  }>("manifest.json");

  it("pins the exact SHA-256 and byte length of every shipped vector file", () => {
    expect(manifest.version).toBe("atum.app-protocol.vector-manifest/1");
    for (const [file, pin] of Object.entries(manifest.files)) {
      const bytes = readVectorBytes(file);
      expect(bytes.byteLength, file).toBe(pin.bytes);
      expect(sha256(bytes), file).toBe(pin.sha256);
    }
    expect(manifest.files["app-launch-v1.json"]!.sha256).toBe(manifest.spec_pins["spec/app-launch/v1/PINNED-SHA256"]);
    expect(manifest.files["app-launch-v2.json"]!.sha256).toBe(manifest.spec_pins["spec/app-launch/v2/fixtures.json"]);
    expect(manifest.files["lifecycle-v2.json"]!.sha256).toBe(manifest.spec_pins["spec/lifecycle/v2/PINNED-SHA256"]);
  });
});

// The Shell produces these responses (apps/shell/src/lib/bot-api/app-protocol-vectors.test.ts).
// Here they must parse with the public schemas and classify with the public table,
// so an app can build its mock platform and contract tests from the file alone.
interface VectorCase {
  name: string;
  request: { http_method: string; method?: string; body?: unknown };
  expect_reason: string | null;
  response: { status: number; body: { ok: boolean; error_code?: number; description?: string } };
}
const vectors = readVectorJson<{
  version: string;
  rejection_table: string;
  updates: Record<string, { update: unknown }>;
  cases: VectorCase[];
}>("bot-api-wire-1.json");

describe("bot-api-wire-1 vectors", () => {
  it("names its format and rejection table", () => {
    expect(vectors.version).toBe("atum.app-protocol.vectors/1");
    expect(vectors.rejection_table).toBe("atum.bot-api-rejections/1");
  });

  it("covers every Bot API method with a successful response", () => {
    const succeeded = new Set(vectors.cases.filter((c) => c.response.status === 200).map((c) => c.request.method));
    // The frozen wire-1 vector manifest predates v1.6. Exercise the new method
    // with its portable test-only fixture before comparing the complete surface.
    const report = JSON.parse(readFileSync(new URL("./fixtures/bot-api-v1.6/report-linked.json", import.meta.url), "utf8"));
    BotApiMethodRequestSchemas.reportBinding.parse(report);
    BotApiMethodResponseSchemas.reportBinding.parse({ ok: true, result: {
      applied: true, duplicate: false, stale: false, binding_revision: 1, linked: true, link_confirmed: true,
    } });
    succeeded.add("reportBinding");
    expect([...succeeded].sort()).toEqual([...BotApiSupportedMethodSchema.options].sort());
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))("%s", (_name, vector) => {
    const { response } = vector;
    if (response.status === 200) {
      const method = BotApiSupportedMethodSchema.parse(vector.request.method);
      expect(BotApiMethodRequestSchemas[method].safeParse(vector.request.body).success).toBe(true);
      expect(BotApiMethodResponseSchemas[method].safeParse(response.body).success).toBe(true);
      expect(vector.expect_reason).toBeNull();
      return;
    }
    const error = BotApiErrorSchema.parse(response.body);
    expect(error.error_code).toBe(response.status);
    expect(classifyBotApiRejection(error.error_code, error.description)?.reason ?? null).toBe(vector.expect_reason);
  });

  it.each(Object.entries(vectors.updates))("parses the %s update", (_kind, { update }) => {
    expect(BotApiUpdateSchema.safeParse(update).success).toBe(true);
  });
});

describe("app-launch-v1 frozen contract vectors (all 38 mandatory negatives)", () => {
  const contract = readVectorJson<{
    signing: { domain: string };
    fixture_key: { key_id: string; private_key_seed_base64url: string; public_key_base64url: string };
    fixtures: Array<{ subject: "linked" | "shadow"; operation: string; launch_id: string; payload_base64url: string; signature_base64url: string }>;
    mandatory_negative_vectors: string[];
  }>("app-launch-v1.json");
  const publicKey = ed25519PublicKeyFromBase64Url(contract.fixture_key.public_key_base64url);
  const privateKey = ed25519PrivateKeyFromSeedBase64Url(contract.fixture_key.private_key_seed_base64url);
  const bySubject = Object.fromEntries(contract.fixtures.map((f) => [f.subject, f])) as Record<"linked" | "shadow", (typeof contract.fixtures)[number]>;
  const verifyFn = (input: Uint8Array, signature: string, keyId: string) =>
    keyId === contract.fixture_key.key_id && verify(null, input, publicKey, Buffer.from(signature, "base64url"));
  const baseExpected = {
    issuer: "https://atum.example",
    audience: "https://moon.example",
    appId: "55555555-5555-4555-8555-555555555555",
    appVersionId: "66666666-6666-4666-8666-666666666666",
    routeId: "readings",
    now: new Date("2026-09-02T10:00:30.000Z"),
    verify: verifyFn,
  };
  const wireFor = (subject: "linked" | "shadow") => ({
    profile: APP_LAUNCH_PROFILE,
    launch_id: bySubject[subject].launch_id,
    key_id: contract.fixture_key.key_id,
    signature: bySubject[subject].signature_base64url,
    payload_base64url: bySubject[subject].payload_base64url,
  });
  const payloadOf = (subject: "linked" | "shadow") =>
    JSON.parse(Buffer.from(bySubject[subject].payload_base64url, "base64url").toString("utf8"));
  const signPayload = (payload: Record<string, any>) => {
    const bytes = Buffer.from(JSON.stringify(payload));
    return {
      profile: APP_LAUNCH_PROFILE,
      launch_id: payload.launch.launch_id,
      key_id: payload.key_id,
      signature: sign(null, appLaunchSigningInput(bytes), privateKey).toString("base64url"),
      payload_base64url: bytes.toString("base64url"),
    };
  };

  it("verifies both frozen linked and shadow fixtures", () => {
    expect(contract.signing.domain).toBe(APP_LAUNCH_SIGNING_DOMAIN);
    const linked = parseAppLaunchEnvelope(wireFor("linked"), baseExpected);
    expect(linked.payload.subject.link_state).toBe("linked");
    const shadow = parseAppLaunchEnvelope(wireFor("shadow"), { ...baseExpected, routeId: "chat" });
    expect(shadow.payload.subject.link_state).toBe("shadow");
  });

  it("enforces all 38 mandatory negative vectors from the frozen catalogue", () => {
    expect(contract.mandatory_negative_vectors).toHaveLength(38);
    const wire = wireFor("linked");
    const lifecyclePair = generateKeyPairSync("ed25519");
    const mutate = (fn: (p: any) => void, subject: "linked" | "shadow" = "linked") => {
      const p = payloadOf(subject);
      fn(p);
      return signPayload(p);
    };
    const cases: Record<string, () => unknown> = {
      "altered signature": () => parseAppLaunchEnvelope({ ...wire, signature: `${wire.signature[0] === "A" ? "B" : "A"}${wire.signature.slice(1)}` }, baseExpected),
      "unknown key_id": () => parseAppLaunchEnvelope(mutate((p) => { p.key_id = "unknown-key"; }), baseExpected),
      "lifecycle key presented for a launch envelope": () => {
        const bytes = Buffer.from(wire.payload_base64url, "base64url");
        return parseAppLaunchEnvelope({ ...wire, signature: sign(null, appLaunchSigningInput(bytes), lifecyclePair.privateKey).toString("base64url") }, baseExpected);
      },
      "wrong audience": () => parseAppLaunchEnvelope(wire, { ...baseExpected, audience: "https://other.example" }),
      "wrong issuer": () => parseAppLaunchEnvelope(wire, { ...baseExpected, issuer: "https://other.example" }),
      "expired envelope": () => parseAppLaunchEnvelope(wire, { ...baseExpected, now: new Date("2026-09-02T10:01:00.000Z") }),
      "issued_at beyond skew": () => parseAppLaunchEnvelope(mutate((p) => { p.issued_at = "2026-09-02T10:02:31.000Z"; p.expires_at = "2026-09-02T10:03:00.000Z"; }), baseExpected),
      "TTL over 60 seconds": () => parseAppLaunchEnvelope(mutate((p) => { p.expires_at = "2026-09-02T10:01:00.001Z"; }), baseExpected),
      "wrong profile": () => parseAppLaunchEnvelope({ ...wire, profile: "atum.app-launch/2" }, baseExpected),
      "operation outside session.create": () => parseAppLaunchEnvelope(mutate((p) => { p.operation = "session.refresh"; }), baseExpected),
      "purpose other than app_launch": () => parseAppLaunchEnvelope(mutate((p) => { p.purpose = "app_lifecycle"; }), baseExpected),
      "wrong app_id": () => parseAppLaunchEnvelope(wire, { ...baseExpected, appId: "11111111-1111-4111-8111-111111111111" }),
      "wrong app_version_id": () => parseAppLaunchEnvelope(wire, { ...baseExpected, appVersionId: "11111111-1111-4111-8111-111111111111" }),
      "wrong route_id": () => parseAppLaunchEnvelope(wire, { ...baseExpected, routeId: "chat" }),
      "padded base64url": () => parseAppLaunchEnvelope({ ...wire, payload_base64url: `${wire.payload_base64url}=` }, baseExpected),
      "non-alphabet base64url": () => parseAppLaunchEnvelope({ ...wire, payload_base64url: "***" }, baseExpected),
      "wrong signature length": () => parseAppLaunchEnvelope({ ...wire, signature: "A".repeat(85) }, baseExpected),
      "duplicate signed JSON key": () => {
        const dup = Buffer.from(Buffer.from(wire.payload_base64url, "base64url").toString("utf8").replace("{", '{"purpose":"app_launch",'));
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: dup.toString("base64url"), signature: sign(null, appLaunchSigningInput(dup), privateKey).toString("base64url") }, baseExpected);
      },
      "invalid UTF-8": () => {
        const bad = Buffer.from([0xff, 0xfe, 0xfd]);
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: bad.toString("base64url"), signature: sign(null, appLaunchSigningInput(bad), privateKey).toString("base64url") }, baseExpected);
      },
      "BOM": () => {
        const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]);
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: bom.toString("base64url"), signature: sign(null, appLaunchSigningInput(bom), privateKey).toString("base64url") }, baseExpected);
      },
      "trailing JSON data": () => {
        const trailing = Buffer.from("{}{}");
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: trailing.toString("base64url"), signature: sign(null, appLaunchSigningInput(trailing), privateKey).toString("base64url") }, baseExpected);
      },
      "outer launch_id mismatch": () => parseAppLaunchEnvelope({ ...wire, launch_id: "11111111-1111-4111-8111-111111111111" }, baseExpected),
      "outer key_id mismatch": () => parseAppLaunchEnvelope({ ...wire, key_id: "other-key" }, { ...baseExpected, verify: (i, s) => verify(null, i, publicKey, Buffer.from(s, "base64url")) }),
      "legacy UUID pairwise subject": () => parseAppLaunchEnvelope(mutate((p) => { p.subject.pairwise_subject = "77777777-7777-4777-8777-777777777777"; }), baseExpected),
      "byte change with identical JSON meaning": () => {
        const reserialized = JSON.stringify(payloadOf("linked"), null, 1);
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: Buffer.from(reserialized).toString("base64url") }, baseExpected);
      },
      "signature from the lifecycle signing domain": () => {
        const bytes = Buffer.from(wire.payload_base64url, "base64url");
        return parseAppLaunchEnvelope({ ...wire, signature: sign(null, lifecycleV2SigningInput(bytes), privateKey).toString("base64url") }, baseExpected);
      },
      "path in place of route_id": () => parseAppLaunchEnvelope(mutate((p) => { p.launch = { launch_id: p.launch.launch_id, path: "/readings" }; }), baseExpected),
      "route_id shaped like a path": () => parseAppLaunchEnvelope(mutate((p) => { p.launch.route_id = "/readings"; }), baseExpected),
      "linked subject without link_epoch": () => parseAppLaunchEnvelope(mutate((p) => { delete p.subject.link_epoch; }), baseExpected),
      "shadow subject with link_epoch": () => parseAppLaunchEnvelope(mutate((p) => { p.subject.link_epoch = 1; }, "shadow"), { ...baseExpected, routeId: "chat" }),
      "global user id claim": () => parseAppLaunchEnvelope(mutate((p) => { p.subject.user_id = "11111111-1111-4111-8111-111111111111"; }), baseExpected),
      "email or phone claim": () => parseAppLaunchEnvelope(mutate((p) => { p.subject.email = "person@example.com"; }), baseExpected),
      "display name claim": () => parseAppLaunchEnvelope(mutate((p) => { p.display_name = "Minh"; }), baseExpected),
      "non-zero protocol_version": () => parseAppLaunchEnvelope(mutate((p) => { p.protocol_version = 1; }), baseExpected),
      "key_id outside visible ASCII 1-128 bounds": () => parseAppLaunchEnvelope(mutate((p) => { p.key_id = "k".repeat(129); }), baseExpected),
      "decoded payload over 4096 bytes": () => {
        const oversized = Buffer.concat([Buffer.from(JSON.stringify(payloadOf("linked"))), Buffer.alloc(4097, 0x20)]);
        return parseAppLaunchEnvelope({ ...wire, payload_base64url: oversized.toString("base64url"), signature: sign(null, appLaunchSigningInput(oversized), privateKey).toString("base64url") }, baseExpected);
      },
      "origin outside the canonical ASCII grammar": () => AppLaunchEnvelopePayloadSchema.parse({ ...payloadOf("linked"), issuer: "https://Atum.example" }),
      "IP literal or numeric-final host": () => AppLaunchEnvelopePayloadSchema.parse({ ...payloadOf("linked"), issuer: "https://127.0.0.1" }),
    };
    expect(Object.keys(cases).sort()).toEqual([...contract.mandatory_negative_vectors].sort());
    for (const name of contract.mandatory_negative_vectors) {
      expect(() => cases[name]!(), name).toThrow();
    }
  });
});

describe("app-launch-v2 captured exchange vectors", () => {
  interface ExchangeStep<TResult> {
    launch: "primary" | "with_route";
    authority_state?: string;
    request: {
      http_method: "POST";
      method: "redeemLaunch" | "authorizeLaunch";
      raw_body_utf8: string;
      request_digest_sha256: string;
      body: Record<string, unknown>;
    };
    response: {
      status: number;
      raw_body_utf8: string;
      body: { ok: true; result: TResult };
    };
  }
  const exchange = readVectorJson<{
    version: string;
    fixture_key: { key_id: string; public_key_base64url: string };
    expected: { issuer: string; audience: string; app_id: string; app_version_id: string; bot_id: string; route_id: string };
    launches: Record<"primary" | "with_route", { launch_id: string; issued_at: string; expires_at: string; now: string; payload_utf8: string }>;
    redeem: ExchangeStep<{ outcome: "redeemed"; replay: false; wire: { launch_id: string; payload_base64url: string; signature: string; key_id: string; profile: string } }>;
    redeem_replay: ExchangeStep<{ outcome: "redeemed"; replay: true; wire: { launch_id: string; payload_base64url: string; signature: string; key_id: string; profile: string } }>;
    redeem_changed_request: ExchangeStep<{ outcome: "invalid" }>;
    redeem_with_route: ExchangeStep<{ outcome: "redeemed"; replay: false; wire: { launch_id: string; payload_base64url: string; signature: string; key_id: string; profile: string } }>;
    authorize_true: ExchangeStep<boolean>;
    authorize_false: ExchangeStep<boolean>;
  }>("app-launch-v2-exchange.json");

  it("replays redeemLaunch, identical replay, changed-request refusal, separate route_id redeem, and authorizeLaunch (true/false)", () => {
    expect(exchange.version).toBe("atum.app-launch-v2-exchange/1");
    expect(exchange.launches.primary.launch_id).not.toBe(exchange.launches.with_route.launch_id);

    const redeemSteps = [
      exchange.redeem,
      exchange.redeem_replay,
      exchange.redeem_changed_request,
      exchange.redeem_with_route,
    ] as const;
    for (const step of redeemSteps) {
      expect(BotApiMethodRequestSchemas.redeemLaunch.safeParse(step.request.body).success).toBe(true);
      expect(BotApiMethodResponseSchemas.redeemLaunch.safeParse(step.response.body).success).toBe(true);
      expect(JSON.parse(step.request.raw_body_utf8)).toEqual(step.request.body);
      expect(JSON.parse(step.response.raw_body_utf8)).toEqual(step.response.body);
      expect(sha256(Buffer.from(step.request.raw_body_utf8, "utf8"))).toBe(step.request.request_digest_sha256);
    }

    // Identical replay shares exact raw bytes and digest and returns byte-identical wire with replay: true.
    expect(exchange.redeem_replay.request.raw_body_utf8).toBe(exchange.redeem.request.raw_body_utf8);
    expect(exchange.redeem_replay.request.request_digest_sha256).toBe(exchange.redeem.request.request_digest_sha256);
    expect(exchange.redeem.response.body.result.replay).toBe(false);
    expect(exchange.redeem_replay.response.body.result.replay).toBe(true);
    expect(exchange.redeem_replay.response.body.result.wire).toEqual(exchange.redeem.response.body.result.wire);

    // Adding route_id under the same idempotency_key changes the digest and is refused with outcome: "invalid".
    expect(exchange.redeem_changed_request.request.body.code).toBe(exchange.redeem.request.body.code);
    expect(exchange.redeem_changed_request.request.body.idempotency_key).toBe(exchange.redeem.request.body.idempotency_key);
    expect(exchange.redeem_changed_request.request.body.route_id).toBe(exchange.expected.route_id);
    expect(exchange.redeem_changed_request.request.request_digest_sha256).not.toBe(exchange.redeem.request.request_digest_sha256);
    expect(exchange.redeem_changed_request.response.body.result).toEqual({ outcome: "invalid" });

    // Separate launch with route_id has distinct code, idempotency_key, and launch_id and returns replay: false.
    expect(exchange.redeem_with_route.request.body.code).not.toBe(exchange.redeem.request.body.code);
    expect(exchange.redeem_with_route.request.body.idempotency_key).not.toBe(exchange.redeem.request.body.idempotency_key);
    expect(exchange.redeem_with_route.request.body.route_id).toBe(exchange.expected.route_id);
    expect(exchange.redeem_with_route.response.body.result.replay).toBe(false);
    expect(exchange.redeem_with_route.response.body.result.wire.launch_id).toBe(exchange.launches.with_route.launch_id);

    for (const authStep of [exchange.authorize_true, exchange.authorize_false] as const) {
      expect(BotApiMethodRequestSchemas.authorizeLaunch.safeParse(authStep.request.body).success).toBe(true);
      expect(BotApiMethodResponseSchemas.authorizeLaunch.safeParse(authStep.response.body).success).toBe(true);
      expect(JSON.parse(authStep.request.raw_body_utf8)).toEqual(authStep.request.body);
      expect(JSON.parse(authStep.response.raw_body_utf8)).toEqual(authStep.response.body);
    }

    const publicKey = ed25519PublicKeyFromBase64Url(exchange.fixture_key.public_key_base64url);
    const verifyWire = (wire: unknown, now: string) => parseAppLaunchV2Envelope(wire, {
      issuer: exchange.expected.issuer,
      audience: exchange.expected.audience,
      appId: exchange.expected.app_id,
      appVersionId: exchange.expected.app_version_id,
      botId: exchange.expected.bot_id,
      routeId: exchange.expected.route_id,
      now: new Date(now),
      verify: (input, sig, keyId) =>
        keyId === exchange.fixture_key.key_id && verify(null, input, publicKey, Buffer.from(sig, "base64url")),
    });

    const primaryVerified = verifyWire(exchange.redeem.response.body.result.wire, exchange.launches.primary.now);
    expect(primaryVerified.payload_utf8).toBe(exchange.launches.primary.payload_utf8);
    expect(primaryVerified.launch_id).toBe(exchange.launches.primary.launch_id);

    const routeVerified = verifyWire(exchange.redeem_with_route.response.body.result.wire, exchange.launches.with_route.now);
    expect(routeVerified.payload_utf8).toBe(exchange.launches.with_route.payload_utf8);
    expect(routeVerified.launch_id).toBe(exchange.launches.with_route.launch_id);

    // Simulate provisional reservation + authorizeLaunch gate: false revokes session.
    const sessions = new Set<string>();
    const completeLaunch = (authorized: boolean) => {
      const provisional = primaryVerified.launch_id;
      sessions.add(provisional);
      if (!authorized) {
        sessions.delete(provisional);
        return false;
      }
      return true;
    };
    expect(completeLaunch(exchange.authorize_false.response.body.result)).toBe(false);
    expect(sessions.size).toBe(0);
    expect(completeLaunch(exchange.authorize_true.response.body.result)).toBe(true);
    expect(sessions.has(primaryVerified.launch_id)).toBe(true);
  });
});

describe("lifecycle-v2 frozen contract vectors", () => {
  const contract = readVectorJson<{
    signing: { domain: string };
    fixture_key: { key_id: string; public_key_base64url: string };
    fixtures: Array<{ operation: "claim.redeemed" | "link.unlinked"; event_id: string; payload_base64url: string; signature_base64url: string }>;
  }>("lifecycle-v2.json");
  const publicKey = ed25519PublicKeyFromBase64Url(contract.fixture_key.public_key_base64url);
  const expected = {
    issuer: "https://atum.example",
    audience: "https://moon.example",
    appId: "55555555-5555-4555-8555-555555555555",
    appVersionId: "66666666-6666-4666-8666-666666666666",
    now: new Date("2026-08-20T05:03:00.000Z"),
    verify: (input: Uint8Array, signature: string, keyId: string) =>
      keyId === contract.fixture_key.key_id && verify(null, input, publicKey, Buffer.from(signature, "base64url")),
  };

  it("verifies both frozen claim.redeemed and link.unlinked fixtures and enforces domain separation", () => {
    expect(contract.signing.domain).toBe(APP_LIFECYCLE_V2_SIGNING_DOMAIN);
    for (const fixture of contract.fixtures) {
      const wire = {
        profile: APP_LIFECYCLE_V2_PROFILE,
        event_id: fixture.event_id,
        key_id: contract.fixture_key.key_id,
        signature: fixture.signature_base64url,
        payload_base64url: fixture.payload_base64url,
      };
      const parsed = parseLifecycleV2Envelope(wire, expected);
      expect(parsed.payload.operation).toBe(fixture.operation);
      expect(() => parseLifecycleEnvelope(wire, expected)).toThrow();
      const rawBytes = Buffer.from(fixture.payload_base64url, "base64url");
      expect(verify(null, lifecycleSigningInput(rawBytes), publicKey, Buffer.from(fixture.signature_base64url, "base64url"))).toBe(false);
    }
    const verifyFirst = vi.fn(() => false);
    expect(() => parseLifecycleV2Envelope({
      profile: APP_LIFECYCLE_V2_PROFILE,
      event_id: contract.fixtures[0]!.event_id,
      key_id: contract.fixture_key.key_id,
      signature: contract.fixtures[0]!.signature_base64url,
      payload_base64url: "__79",
    }, { ...expected, verify: verifyFirst })).toThrow("signature verification failed");
    expect(verifyFirst).toHaveBeenCalledOnce();
  });
});

describe("public-urls, manage, panel, and look-pack vectors", () => {
  it("replays every frozen public-URL accept and reject vector", () => {
    const publicUrls = readVectorJson<{ accept: string[]; reject: Array<{ value: string }> }>("public-urls.json");
    for (const url of publicUrls.accept) {
      expect(APP_PUBLIC_URL_PATTERN.test(url), url).toBe(true);
      expect(AppPublicUrlSchema.safeParse(url).success, url).toBe(true);
    }
    for (const { value } of publicUrls.reject) {
      expect(AppPublicUrlSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("replays every app-manage-v1 vector", () => {
    const managePack = readVectorJson<{
      open_route_id: string;
      routes: AppRouteDescriptor[];
      cases: Array<{ name: string; schema_valid: boolean; routes_valid: boolean; value: unknown }>;
    }>("app-manage-v1.json");
    for (const entry of managePack.cases) {
      expect(AppManageSchema.safeParse(entry.value).success, entry.name).toBe(entry.schema_valid);
      expect(appManageSchemaForRoutes(managePack.routes, managePack.open_route_id).safeParse(entry.value).success, entry.name)
        .toBe(entry.routes_valid);
    }
  });

  it("replays every app-panel-v1 vector", () => {
    const panelPack = readVectorJson<{
      open_route_id: string;
      routes: AppRouteDescriptor[];
      cases: Array<{ name: string; schema_valid: boolean; routes_valid: boolean; value: unknown }>;
    }>("app-panel-v1.json");
    for (const entry of panelPack.cases) {
      expect(AppPanelSchema.safeParse(entry.value).success, entry.name).toBe(entry.schema_valid);
      expect(appPanelSchemaForRoutes(panelPack.routes, panelPack.open_route_id).safeParse(entry.value).success, entry.name)
        .toBe(entry.routes_valid);
    }
  });

  it("replays every look-pack v1 and v1.3 vector", () => {
    const lookPack = readVectorJson<{
      assets: Record<string, { utf8: string }>;
      submissions: Array<{
        name: string; expect_valid: boolean; assets?: string[];
        ground_worst?: { light?: string; dark?: string }; expect_reasons: string[]; value: unknown;
      }>;
      svg_unsafe_cases: { cases: Array<{ name: string; svg: string }> };
      v1_3: {
        published: Array<{ value: unknown }>;
        fallback: { value: Array<{ preference: unknown; route: string; outer: "light" | "dark"; expected: "light" | "dark" | null }> };
      };
    }>("look-pack-v1.json");

    for (const entry of lookPack.submissions) {
      const assets = entry.assets
        ? Object.fromEntries(entry.assets.map((name) => [name, { bytes: Buffer.from(lookPack.assets[name]!.utf8, "utf8") }]))
        : undefined;
      const result = validateLookPackSubmission(entry.value, {
        ...(assets ? { assets } : {}),
        ...(entry.ground_worst ? { groundWorst: entry.ground_worst } : {}),
      });
      expect(result.success, entry.name).toBe(entry.expect_valid);
      if (!result.success) {
        const reasons = result.problems.map((p) => p.reason);
        for (const expectedReason of entry.expect_reasons) {
          expect(reasons, entry.name).toContain(expectedReason);
        }
      }
    }

    for (const svgCase of lookPack.svg_unsafe_cases.cases) {
      expect(sanitizeLookPackSvg(svgCase.svg).success, svgCase.name).toBe(false);
    }

    for (const published of lookPack.v1_3.published) {
      const parsed = LookPackPublishedSchema.parse(published.value);
      expect(lookPackDigest(parsed)).toBe(parsed.digest);
      expect(decodeLookPack(published.value)).not.toBeNull();
    }

    for (const fb of lookPack.v1_3.fallback.value) {
      const decoded = decodeLookPack({
        profile: "atum.look-pack/1",
        pack_id: "11111111-1111-4111-8111-111111111111",
        version: 1,
        digest: "0".repeat(64),
        publisher: { kind: "app", app_id: "22222222-2222-4222-8222-222222222222" },
        name: { en: "River" },
        accent: null,
        chat: null,
        start_card: null,
        regions: {},
        derived: {},
        panel_appearance: fb.preference,
      });
      expect(resolveLookPanelAppearance(decoded?.panel_appearance, fb.route, fb.outer)).toBe(fb.expected);
    }
  });
});
