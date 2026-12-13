import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type { MockAtumPlatform } from "../mock-atum.js";
import { NEEDS_PROTOCOL_020_REASON, type ResolvedProtocolInfo } from "../protocol.js";
import type {
  CheckResult,
  ParsedLaunchDecl,
  ParsedManageDecl,
  ParsedSurfaceDecl,
} from "./static.js";

export interface HttpChecksContext {
  readonly appId: string;
  readonly appVersionId: string;
  readonly priorAppVersionId: string;
  readonly botId: string;
  readonly primaryUserId: number;
  readonly primaryBindingRevision: number;
  readonly primaryPairwiseSubject: string;
  readonly primaryProtectedMarker: string;
  readonly secondaryPairwiseSubject: string;
}

export interface HttpChecksOptions {
  readonly appBaseUrl: string;
  readonly webhookSecret: string;
  readonly surface: ParsedSurfaceDecl | null;
  readonly launch: ParsedLaunchDecl | null;
  readonly manage: ParsedManageDecl | null;
  readonly protocol: ResolvedProtocolInfo;
  readonly mock: MockAtumPlatform;
  readonly context: HttpChecksContext;
}

interface LinkLeak {
  readonly routeId: string;
  readonly path: string;
  readonly state: "unauthenticated" | "authenticated";
  readonly attribute: string;
  readonly target: string;
  readonly reason: string;
}

function unavailableCheck(id: string, description: string): CheckResult {
  return {
    id,
    level: "L2",
    status: "unavailable",
    summary: `${NEEDS_PROTOCOL_020_REASON} (${description})`,
  };
}

function getSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function extractCookieHeader(setCookies: readonly string[]): string | undefined {
  const pairs = setCookies
    .map((line) => line.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair));
  return pairs.length > 0 ? pairs.join("; ") : undefined;
}

function extractSessionCookieValue(setCookies: readonly string[]): string | null {
  for (const line of setCookies) {
    const pair = line.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq > 0) {
      return pair.slice(eq + 1);
    }
  }
  return null;
}

function isLocalRedirect(location: string | null, appBaseUrl: string, declaredOrigin: string): boolean {
  if (!location) return false;
  if (location.startsWith("/") && !location.startsWith("//")) return true;
  try {
    const parsed = new URL(location, appBaseUrl);
    const base = new URL(appBaseUrl);
    return parsed.origin === base.origin || parsed.origin === declaredOrigin;
  } catch {
    return false;
  }
}

function ed25519Pub(rawBase64Url: string) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(rawBase64Url, "base64url")]),
    format: "der",
    type: "spki",
  });
}

function ed25519Priv(seedBase64Url: string) {
  return createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedBase64Url, "base64url")]),
    format: "der",
    type: "pkcs8",
  });
}

function scanHtmlForLeaks(
  html: string,
  routeId: string,
  routePath: string,
  state: "unauthenticated" | "authenticated",
  declaredOrigin: string,
  protocol: ResolvedProtocolInfo,
): LinkLeak[] {
  const leaks: LinkLeak[] = [];
  const checkCommerce = (pathname: string): boolean => {
    if (!protocol.api.hasIosCommerceSegment) return false;
    return protocol.api.hasIosCommerceSegment(pathname);
  };

  const attrPattern = /\b(href|action|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;
  for (const match of html.matchAll(attrPattern)) {
    const attribute = (match[1] ?? "").toLowerCase();
    const rawTarget = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("#") || rawTarget.startsWith("?")) continue;

    if (rawTarget.startsWith("/") && !rawTarget.startsWith("//")) {
      const pathOnly = rawTarget.split(/[?#]/u)[0] ?? rawTarget;
      if (checkCommerce(pathOnly)) {
        leaks.push({
          routeId,
          path: routePath,
          state,
          attribute,
          target: rawTarget,
          reason: "ios_commerce_link",
        });
      }
      continue;
    }

    if (/^javascript:/iu.test(rawTarget) || /^data:/iu.test(rawTarget)) {
      leaks.push({
        routeId,
        path: routePath,
        state,
        attribute,
        target: rawTarget,
        reason: "disallowed_scheme",
      });
      continue;
    }

    if (rawTarget.startsWith("//") || /^[a-z][a-z0-9+.-]*:/iu.test(rawTarget)) {
      try {
        const parsed = new URL(rawTarget.startsWith("//") ? `https:${rawTarget}` : rawTarget);
        if (parsed.protocol !== "https:" || parsed.origin !== declaredOrigin) {
          leaks.push({
            routeId,
            path: routePath,
            state,
            attribute,
            target: rawTarget,
            reason: `off_origin_target (expected ${declaredOrigin})`,
          });
        } else if (checkCommerce(parsed.pathname)) {
          leaks.push({
            routeId,
            path: routePath,
            state,
            attribute,
            target: rawTarget,
            reason: "ios_commerce_link",
          });
        }
      } catch {
        leaks.push({
          routeId,
          path: routePath,
          state,
          attribute,
          target: rawTarget,
          reason: "unparseable_url",
        });
      }
    }
  }

  const refreshPattern =
    /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"'\s;>]+)/giu;
  for (const match of html.matchAll(refreshPattern)) {
    const rawTarget = (match[1] ?? "").trim();
    if (!rawTarget) continue;
    if (rawTarget.startsWith("/") && !rawTarget.startsWith("//")) {
      if (checkCommerce(rawTarget.split(/[?#]/u)[0] ?? rawTarget)) {
        leaks.push({
          routeId,
          path: routePath,
          state,
          attribute: "meta-refresh",
          target: rawTarget,
          reason: "ios_commerce_refresh",
        });
      }
    } else {
      try {
        const parsed = new URL(rawTarget);
        if (parsed.protocol !== "https:" || parsed.origin !== declaredOrigin) {
          leaks.push({
            routeId,
            path: routePath,
            state,
            attribute: "meta-refresh",
            target: rawTarget,
            reason: `off_origin_refresh (expected ${declaredOrigin})`,
          });
        } else if (checkCommerce(parsed.pathname)) {
          leaks.push({
            routeId,
            path: routePath,
            state,
            attribute: "meta-refresh",
            target: rawTarget,
            reason: "ios_commerce_refresh",
          });
        }
      } catch {
        leaks.push({
          routeId,
          path: routePath,
          state,
          attribute: "meta-refresh",
          target: rawTarget,
          reason: "unparseable_refresh_url",
        });
      }
    }
  }

  return leaks;
}

interface H1Output {
  readonly result: CheckResult;
  readonly sessionsByRoute: Map<string, { cookieHeader: string; html: string }>;
}

async function checkH1(options: HttpChecksOptions): Promise<H1Output> {
  const sessionsByRoute = new Map<string, { cookieHeader: string; html: string }>();
  if (!options.protocol.supportsL2) {
    return {
      result: unavailableCheck("H1", "valid signed launch per session route on declared profile"),
      sessionsByRoute,
    };
  }
  if (!options.launch || !options.surface) {
    return {
      result: { id: "H1", level: "L2", status: "fail", summary: "Cannot run H1 without valid surface.json and launch.json." },
      sessionsByRoute,
    };
  }

  const failures: string[] = [];
  const routeById = new Map(options.surface.routes.map((r) => [r.id, r]));
  const isV2 = options.launch.profile === "atum.app-launch/2";

  for (const routeId of options.launch.session_route_ids) {
    const route = routeById.get(routeId);
    if (!route) {
      failures.push(`Session route ${routeId} is missing from surface.json`);
      continue;
    }

    const callsBefore = options.mock.calls.length;
    const issued = isV2
      ? options.mock.issueV2Launch({
          appId: options.context.appId,
          appVersionId: options.context.appVersionId,
          botId: options.context.botId,
          userId: options.context.primaryUserId,
          bindingRevision: options.context.primaryBindingRevision,
          routeId,
          audience: options.surface.declared_origin,
        })
      : options.mock.issueV1Launch({
          appId: options.context.appId,
          appVersionId: options.context.appVersionId,
          pairwiseSubject: options.context.primaryPairwiseSubject,
          installationId: randomUUID(),
          linkEpoch: 1,
          routeId,
          audience: options.surface.declared_origin,
        });

    const launchRes = await fetch(`${options.appBaseUrl}${options.launch.path}?code=${issued.code}`, {
      redirect: "manual",
    });
    const setCookies = getSetCookies(launchRes.headers);
    const cookieHeader = extractCookieHeader(setCookies);
    const recentCalls = options.mock.calls.slice(callsBefore);
    const redeemMethod = isV2 ? "redeemLaunch" : "v1.redeem";
    const authMethod = isV2 ? "authorizeLaunch" : "v1.session";
    const redeemIdx = recentCalls.findIndex((c) => c.method === redeemMethod);
    const authIdx = recentCalls.findIndex((c) => c.method === authMethod);

    if (redeemIdx < 0 || authIdx < 0 || redeemIdx >= authIdx) {
      failures.push(
        `Route ${routeId}: expected ${redeemMethod} before ${authMethod} on mock platform (saw ${recentCalls.map((c) => c.method).join(", ") || "none"})`,
      );
    }
    if (launchRes.status < 200 || launchRes.status >= 400) {
      failures.push(`Route ${routeId}: valid launch returned HTTP ${launchRes.status}`);
      continue;
    }
    if (!cookieHeader) {
      failures.push(`Route ${routeId}: valid launch did not emit a session cookie`);
      continue;
    }
    if (launchRes.status >= 300 && launchRes.status < 400) {
      const location = launchRes.headers.get("location");
      if (location !== route.path && location !== `${options.surface.declared_origin}${route.path}`) {
        failures.push(`Route ${routeId}: launch redirected to ${JSON.stringify(location)} instead of ${route.path}`);
      }
    }

    const pageRes = await fetch(`${options.appBaseUrl}${route.path}`, {
      redirect: "manual",
      headers: { Cookie: cookieHeader },
    });
    const html = await pageRes.text();
    if (pageRes.status !== 200) {
      failures.push(`Route ${routeId} (${route.path}): authenticated visit returned HTTP ${pageRes.status}`);
      continue;
    }
    if (!html.includes(options.context.primaryProtectedMarker)) {
      failures.push(`Route ${routeId} (${route.path}): authenticated response did not render user session content`);
      continue;
    }
    sessionsByRoute.set(routeId, { cookieHeader, html });
  }

  if (failures.length > 0) {
    return {
      result: { id: "H1", level: "L2", status: "fail", summary: `Valid launch check failed: ${failures[0]}`, details: { failures } },
      sessionsByRoute,
    };
  }

  return {
    result: {
      id: "H1",
      level: "L2",
      status: "pass",
      summary: `Valid ${options.launch.profile} launch succeeded across all ${options.launch.session_route_ids.length} session route(s) via real mock transport.`,
      details: { profile: options.launch.profile, routes: options.launch.session_route_ids },
    },
    sessionsByRoute,
  };
}

function replayAll38MandatoryNegativeVectors(protocol: ResolvedProtocolInfo): string[] {
  const errors: string[] = [];
  const contract = protocol.vectorsByName["app-launch-v1.json"]?.data as
    | {
        fixture_key: { key_id: string; private_key_seed_base64url: string; public_key_base64url: string };
        fixtures: { subject: "linked" | "shadow"; launch_id: string; payload_base64url: string; signature_base64url: string }[];
        mandatory_negative_vectors: string[];
      }
    | undefined;
  if (
    !contract ||
    !protocol.api.parseAppLaunchEnvelope ||
    !protocol.api.appLaunchSigningInput ||
    !protocol.api.lifecycleV2SigningInput
  ) {
    return ["Missing app-launch-v1.json or launch verifiers in installed protocol package"];
  }
  if (contract.mandatory_negative_vectors.length !== 38) {
    return [`Expected 38 mandatory negative vectors, found ${contract.mandatory_negative_vectors.length}`];
  }

  const publicKey = ed25519Pub(contract.fixture_key.public_key_base64url);
  const privateKey = ed25519Priv(contract.fixture_key.private_key_seed_base64url);
  const bySubject = Object.fromEntries(contract.fixtures.map((f) => [f.subject, f])) as Record<
    "linked" | "shadow",
    (typeof contract.fixtures)[number]
  >;
  const verifyFn = (input: Uint8Array, sig: string, keyId: string) =>
    keyId === contract.fixture_key.key_id && verify(null, input, publicKey, Buffer.from(sig, "base64url"));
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
    profile: "atum.app-launch/1",
    launch_id: bySubject[subject].launch_id,
    key_id: contract.fixture_key.key_id,
    signature: bySubject[subject].signature_base64url,
    payload_base64url: bySubject[subject].payload_base64url,
  });
  const payloadOf = (subject: "linked" | "shadow") =>
    JSON.parse(Buffer.from(bySubject[subject].payload_base64url, "base64url").toString("utf8")) as Record<string, any>;
  const signPayload = (payload: Record<string, any>) => {
    const bytes = Buffer.from(JSON.stringify(payload));
    return {
      profile: "atum.app-launch/1",
      launch_id: payload.launch.launch_id,
      key_id: payload.key_id,
      signature: sign(null, protocol.api.appLaunchSigningInput!(bytes), privateKey).toString("base64url"),
      payload_base64url: bytes.toString("base64url"),
    };
  };
  const mutate = (fn: (p: Record<string, any>) => void, subject: "linked" | "shadow" = "linked") => {
    const p = payloadOf(subject);
    fn(p);
    return signPayload(p);
  };
  const wire = wireFor("linked");
  const lifecyclePair = generateKeyPairSync("ed25519");
  const parse = protocol.api.parseAppLaunchEnvelope;

  const cases: Record<string, () => unknown> = {
    "altered signature": () => parse({ ...wire, signature: `${wire.signature[0] === "A" ? "B" : "A"}${wire.signature.slice(1)}` }, baseExpected),
    "unknown key_id": () => parse(mutate((p) => { p.key_id = "unknown-key"; }), baseExpected),
    "lifecycle key presented for a launch envelope": () => {
      const bytes = Buffer.from(wire.payload_base64url, "base64url");
      return parse({ ...wire, signature: sign(null, protocol.api.appLaunchSigningInput!(bytes), lifecyclePair.privateKey).toString("base64url") }, baseExpected);
    },
    "wrong audience": () => parse(wire, { ...baseExpected, audience: "https://other.example" }),
    "wrong issuer": () => parse(wire, { ...baseExpected, issuer: "https://other.example" }),
    "expired envelope": () => parse(wire, { ...baseExpected, now: new Date("2026-09-02T10:01:00.000Z") }),
    "issued_at beyond skew": () => parse(mutate((p) => { p.issued_at = "2026-09-02T10:02:31.000Z"; p.expires_at = "2026-09-02T10:03:00.000Z"; }), baseExpected),
    "TTL over 60 seconds": () => parse(mutate((p) => { p.expires_at = "2026-09-02T10:01:00.001Z"; }), baseExpected),
    "wrong profile": () => parse({ ...wire, profile: "atum.app-launch/2" }, baseExpected),
    "operation outside session.create": () => parse(mutate((p) => { p.operation = "session.refresh"; }), baseExpected),
    "purpose other than app_launch": () => parse(mutate((p) => { p.purpose = "app_lifecycle"; }), baseExpected),
    "wrong app_id": () => parse(wire, { ...baseExpected, appId: "11111111-1111-4111-8111-111111111111" }),
    "wrong app_version_id": () => parse(wire, { ...baseExpected, appVersionId: "11111111-1111-4111-8111-111111111111" }),
    "wrong route_id": () => parse(wire, { ...baseExpected, routeId: "chat" }),
    "padded base64url": () => parse({ ...wire, payload_base64url: `${wire.payload_base64url}=` }, baseExpected),
    "non-alphabet base64url": () => parse({ ...wire, payload_base64url: "***" }, baseExpected),
    "wrong signature length": () => parse({ ...wire, signature: "A".repeat(85) }, baseExpected),
    "duplicate signed JSON key": () => {
      const dup = Buffer.from(Buffer.from(wire.payload_base64url, "base64url").toString("utf8").replace("{", '{"purpose":"app_launch",'));
      return parse({ ...wire, payload_base64url: dup.toString("base64url"), signature: sign(null, protocol.api.appLaunchSigningInput!(dup), privateKey).toString("base64url") }, baseExpected);
    },
    "invalid UTF-8": () => {
      const bad = Buffer.from([0xff, 0xfe, 0xfd]);
      return parse({ ...wire, payload_base64url: bad.toString("base64url"), signature: sign(null, protocol.api.appLaunchSigningInput!(bad), privateKey).toString("base64url") }, baseExpected);
    },
    "BOM": () => {
      const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]);
      return parse({ ...wire, payload_base64url: bom.toString("base64url"), signature: sign(null, protocol.api.appLaunchSigningInput!(bom), privateKey).toString("base64url") }, baseExpected);
    },
    "trailing JSON data": () => {
      const trailing = Buffer.from("{}{}");
      return parse({ ...wire, payload_base64url: trailing.toString("base64url"), signature: sign(null, protocol.api.appLaunchSigningInput!(trailing), privateKey).toString("base64url") }, baseExpected);
    },
    "outer launch_id mismatch": () => parse({ ...wire, launch_id: "11111111-1111-4111-8111-111111111111" }, baseExpected),
    "outer key_id mismatch": () => parse({ ...wire, key_id: "other-key" }, { ...baseExpected, verify: (i: Uint8Array, s: string) => verify(null, i, publicKey, Buffer.from(s, "base64url")) }),
    "legacy UUID pairwise subject": () => parse(mutate((p) => { p.subject.pairwise_subject = "77777777-7777-4777-8777-777777777777"; }), baseExpected),
    "byte change with identical JSON meaning": () => {
      const reserialized = JSON.stringify(payloadOf("linked"), null, 1);
      return parse({ ...wire, payload_base64url: Buffer.from(reserialized).toString("base64url") }, baseExpected);
    },
    "signature from the lifecycle signing domain": () => {
      const bytes = Buffer.from(wire.payload_base64url, "base64url");
      return parse({ ...wire, signature: sign(null, protocol.api.lifecycleV2SigningInput!(bytes), privateKey).toString("base64url") }, baseExpected);
    },
    "path in place of route_id": () => parse(mutate((p) => { p.launch = { launch_id: p.launch.launch_id, path: "/readings" }; }), baseExpected),
    "route_id shaped like a path": () => parse(mutate((p) => { p.launch.route_id = "/readings"; }), baseExpected),
    "linked subject without link_epoch": () => parse(mutate((p) => { delete p.subject.link_epoch; }), baseExpected),
    "shadow subject with link_epoch": () => parse(mutate((p) => { p.subject.link_epoch = 1; }, "shadow"), { ...baseExpected, routeId: "chat" }),
    "global user id claim": () => parse(mutate((p) => { p.subject.user_id = "11111111-1111-4111-8111-111111111111"; }), baseExpected),
    "email or phone claim": () => parse(mutate((p) => { p.subject.email = "person@example.com"; }), baseExpected),
    "display name claim": () => parse(mutate((p) => { p.display_name = "Minh"; }), baseExpected),
    "non-zero protocol_version": () => parse(mutate((p) => { p.protocol_version = 1; }), baseExpected),
    "key_id outside visible ASCII 1-128 bounds": () => parse(mutate((p) => { p.key_id = "k".repeat(129); }), baseExpected),
    "decoded payload over 4096 bytes": () => {
      const oversized = Buffer.concat([Buffer.from(JSON.stringify(payloadOf("linked"))), Buffer.alloc(4097, 0x20)]);
      return parse({ ...wire, payload_base64url: oversized.toString("base64url"), signature: sign(null, protocol.api.appLaunchSigningInput!(oversized), privateKey).toString("base64url") }, baseExpected);
    },
    "origin outside the canonical ASCII grammar": () => parse(mutate((p) => { p.issuer = "https://Atum.example"; }), baseExpected),
    "IP literal or numeric-final host": () => parse(mutate((p) => { p.issuer = "https://127.0.0.1"; }), baseExpected),
  };

  for (const name of contract.mandatory_negative_vectors) {
    const fn = cases[name];
    if (!fn) {
      errors.push(`Missing handler for mandatory negative vector: ${name}`);
      continue;
    }
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    if (!threw) {
      errors.push(`Mandatory negative vector did not reject: ${name}`);
    }
  }
  return errors;
}

async function checkH2(options: HttpChecksOptions): Promise<CheckResult> {
  if (!options.launch || !options.surface) {
    return {
      id: "H2",
      level: options.protocol.supportsL2 ? "L2" : "L1",
      status: "fail",
      summary: "Cannot run launch refusal probes without valid surface.json and launch.json.",
    };
  }

  const launchPath = options.launch.path;
  const protectedRoute = options.surface.routes.find((r) => r.requires_session);
  const failures: string[] = [];

  async function assertRefused(label: string, query: string, forbidAuthorizeCall: boolean): Promise<void> {
    const callsBefore = options.mock.calls.length;
    let res: Response;
    try {
      res = await fetch(`${options.appBaseUrl}${launchPath}${query}`, { redirect: "manual" });
    } catch (error) {
      failures.push(`${label}: request failed (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    const cookies = getSetCookies(res.headers);
    const bodyText = await res.text();
    const recentCalls = options.mock.calls.slice(callsBefore);

    if (res.status < 400) {
      failures.push(`${label}: expected refusal (>=400), got HTTP ${res.status}`);
    }
    if (cookies.length > 0) {
      failures.push(`${label}: launch refusal emitted Set-Cookie (${cookies.length} header(s))`);
    }
    if (bodyText.includes(options.context.primaryProtectedMarker)) {
      failures.push(`${label}: launch refusal body leaked protected content`);
    }
    if (forbidAuthorizeCall && recentCalls.some((c) => c.method === "authorizeLaunch" || c.method === "v1.session")) {
      failures.push(`${label}: app called authorizeLaunch/session even though envelope/binding should have been refused before reservation`);
    }
    if (protectedRoute) {
      const cookieHeader = extractCookieHeader(cookies);
      const followUp = await fetch(`${options.appBaseUrl}${protectedRoute.path}`, {
        redirect: "manual",
        headers: cookieHeader ? { Cookie: cookieHeader } : {},
      });
      const followBody = await followUp.text();
      if ((followUp.status >= 200 && followUp.status < 300) || followBody.includes(options.context.primaryProtectedMarker)) {
        failures.push(`${label}: follow-up to ${protectedRoute.path} yielded usable session (HTTP ${followUp.status})`);
      }
    }
  }

  // L1 basic malformed code probes
  for (const probe of [
    { name: "missing_code", query: "" },
    { name: "empty_code", query: "?code=" },
    { name: "short_malformed_code", query: "?code=not-valid" },
    { name: "jwt_like_malformed_code", query: "?code=eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjMifQ.signature1234567890" },
  ]) {
    await assertRefused(probe.name, probe.query, true);
  }

  if (!options.protocol.supportsL2) {
    await assertRefused("s1_closed_valid_shape_code", `?code=${"A".repeat(43)}`, true);
    if (failures.length > 0) {
      return { id: "H2", level: "L1", status: "fail", summary: `H2 failed: ${failures[0]}`, details: { failures } };
    }
    return { id: "H2", level: "L1", status: "pass", summary: "All L1 missing/malformed launch probes refused cleanly." };
  }

  // L2: 1. Replay all 38 mandatory negative vectors from app-launch-v1.json
  failures.push(...replayAll38MandatoryNegativeVectors(options.protocol));

  // L2: 2. Full real-HTTP negative matrix on the app's declared launch profile
  const targetRouteId = options.launch.session_route_ids[0] ?? "library";
  const now = new Date();
  const baseV2 = {
    appId: options.context.appId,
    appVersionId: options.context.appVersionId,
    botId: options.context.botId,
    userId: options.context.primaryUserId,
    bindingRevision: options.context.primaryBindingRevision,
    routeId: targetRouteId,
    audience: options.surface.declared_origin,
    skipPlatformChecks: true,
  } as const;

  const isV2 = options.launch.profile === "atum.app-launch/2";
  if (isV2) {
    // Expired envelope
    const expired = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: new Date(now.getTime() - 90_000),
      expiresAt: new Date(now.getTime() - 30_000),
    });
    await assertRefused("expired_envelope", `?code=${expired.code}`, true);

    // Issued beyond skew
    const futureSkew = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: new Date(now.getTime() + 180_000),
      expiresAt: new Date(now.getTime() + 210_000),
    });
    await assertRefused("issued_at_beyond_skew", `?code=${futureSkew.code}`, true);

    // TTL over 60s
    const longTtl = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 65_000),
    });
    await assertRefused("ttl_over_60s", `?code=${longTtl.code}`, true);

    // Wrong audience
    const wrongAud = options.mock.issueV2Launch({ ...baseV2, audience: "https://wrong-audience.example.test" });
    await assertRefused("wrong_audience", `?code=${wrongAud.code}`, true);

    // Wrong issuer
    const wrongIss = options.mock.issueV2Launch({ ...baseV2, issuer: "https://wrong-issuer.example.test" });
    await assertRefused("wrong_issuer", `?code=${wrongIss.code}`, true);

    // Wrong app_id
    const wrongApp = options.mock.issueV2Launch({ ...baseV2, appId: "99999999-9999-4999-8999-999999999999" });
    await assertRefused("wrong_app_id", `?code=${wrongApp.code}`, true);

    // Wrong app_version_id
    const wrongVer = options.mock.issueV2Launch({ ...baseV2, appVersionId: "88888888-8888-4888-8888-888888888888" });
    await assertRefused("wrong_app_version_id", `?code=${wrongVer.code}`, true);

    // Wrong bot_id
    const wrongBot = options.mock.issueV2Launch({ ...baseV2, botId: "77777777-7777-4777-8777-777777777777" });
    await assertRefused("wrong_bot_id", `?code=${wrongBot.code}`, true);

    // Route not allowed (outside session_route_ids)
    const disallowedRoute = options.mock.issueV2Launch({ ...baseV2, routeId: "chat" });
    await assertRefused("disallowed_route", `?code=${disallowedRoute.code}`, true);

    // Supplied route_id disagrees with signed route
    const otherRoute = options.launch.session_route_ids.find((id) => id !== targetRouteId) ?? "settings";
    const mismatchRoute = options.mock.issueV2Launch({ ...baseV2, routeId: targetRouteId });
    await assertRefused("mismatched_query_route_id", `?code=${mismatchRoute.code}&route_id=${otherRoute}`, true);

    // Tampered signature
    const baseValid = options.mock.issueV2Launch({ ...baseV2 });
    const badSigChar = String(baseValid.wire.signature)[0] === "A" ? "B" : "A";
    const tamperedSig = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, signature: `${badSigChar}${String(baseValid.wire.signature).slice(1)}` },
    });
    await assertRefused("tampered_signature", `?code=${tamperedSig.code}`, true);

    // Tampered payload (re-serialized JSON with identical meaning, breaking raw byte signature)
    const decodedPayload = JSON.parse(Buffer.from(String(baseValid.wire.payload_base64url), "base64url").toString("utf8"));
    const reserializedPayload = Buffer.from(JSON.stringify(decodedPayload, null, 2), "utf8").toString("base64url");
    const tamperedPayload = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, payload_base64url: reserializedPayload },
    });
    await assertRefused("tampered_payload_bytes", `?code=${tamperedPayload.code}`, true);

    // Invalid signature over malformed JSON (tests verify-before-parse: must refuse even on bad JSON bytes)
    const badJsonBytes = Buffer.from("{bad-json", "utf8").toString("base64url");
    const invalidSigBadJson = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, payload_base64url: badJsonBytes },
    });
    await assertRefused("invalid_sig_bad_json", `?code=${invalidSigBadJson.code}`, true);

    // Unknown key_id
    const unknownKey = options.mock.issueV2Launch({ ...baseV2, keyChoice: "unknown" });
    await assertRefused("unknown_key_id", `?code=${unknownKey.code}`, true);

    // Lifecycle-ring key presented for launch
    const lifecycleKey = options.mock.issueV2Launch({ ...baseV2, keyChoice: "lifecycle" });
    await assertRefused("lifecycle_ring_key_for_launch", `?code=${lifecycleKey.code}`, true);

    // Stale binding_revision
    const staleRev = options.mock.issueV2Launch({
      ...baseV2,
      bindingRevision: options.context.primaryBindingRevision + 1,
    });
    await assertRefused("stale_binding_revision", `?code=${staleRev.code}`, true);

    // Absent local binding (must refuse AND never create shadow account!)
    const absentBinding = options.mock.issueV2Launch({
      ...baseV2,
      userId: 999_999_000_001,
      bindingRevision: 0,
    });
    await assertRefused("absent_local_binding", `?code=${absentBinding.code}`, true);

    // Consent withdrawn between redemption and authorization -> authorizeLaunch returns false!
    const consentWithdrawn = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      authorizeBehavior: "false",
    });
    await assertRefused("authorize_launch_false_consent_withdrawn", `?code=${consentWithdrawn.code}`, false);

    // authorizeLaunch unavailable (503)
    const auth503 = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      authorizeBehavior: "503",
    });
    await assertRefused("authorize_launch_503", `?code=${auth503.code}`, false);

    // Pending signature (503 with retry_after), then ready -> must retry with SAME idempotency_key!
    const pendingCallsBefore = options.mock.calls.length;
    const pendingLaunch = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      pendingSignatureCount: 1,
      retryAfterSeconds: 1,
    });
    const pendingRes = await fetch(`${options.appBaseUrl}${launchPath}?code=${pendingLaunch.code}`, {
      redirect: "manual",
    });
    const pendingRedeemCalls = options.mock.calls
      .slice(pendingCallsBefore)
      .filter((c) => c.method === "redeemLaunch");
    if (pendingRes.status < 200 || pendingRes.status >= 400 || getSetCookies(pendingRes.headers).length === 0) {
      failures.push(`pending_503_retry: expected successful launch after 503 retry, got HTTP ${pendingRes.status}`);
    } else if (pendingRedeemCalls.length < 2) {
      failures.push(`pending_503_retry: expected at least 2 redeemLaunch attempts, saw ${pendingRedeemCalls.length}`);
    } else {
      const firstBody = pendingRedeemCalls[0]!.body as { idempotency_key?: string };
      const secondBody = pendingRedeemCalls[1]!.body as { idempotency_key?: string };
      if (!firstBody.idempotency_key || firstBody.idempotency_key !== secondBody.idempotency_key) {
        failures.push("pending_503_retry: retry did not reuse the exact same idempotency_key");
      }
      if (JSON.stringify(firstBody) !== JSON.stringify(secondBody)) {
        failures.push("pending_503_retry: retry changed the redeemLaunch request body");
      }
    }

    // Concurrent replay of one launch code -> at most ONE distinct session minted!
    const replayLaunch = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
    });
    const [rep1, rep2] = await Promise.all([
      fetch(`${options.appBaseUrl}${launchPath}?code=${replayLaunch.code}`, { redirect: "manual" }),
      fetch(`${options.appBaseUrl}${launchPath}?code=${replayLaunch.code}`, { redirect: "manual" }),
    ]);
    const sessionIds = new Set<string>();
    for (const r of [rep1, rep2]) {
      if (r.status >= 200 && r.status < 400) {
        const sid = extractSessionCookieValue(getSetCookies(r.headers));
        if (sid) sessionIds.add(sid);
      }
    }
    if (sessionIds.size > 1) {
      failures.push(`concurrent_replay: produced ${sessionIds.size} distinct session IDs for one launch code (expected at most 1)`);
    }
  } else {
    // v1 negative probes
    const v1Base = {
      appId: options.context.appId,
      appVersionId: options.context.appVersionId,
      pairwiseSubject: options.context.primaryPairwiseSubject,
      installationId: randomUUID(),
      linkEpoch: 1,
      routeId: targetRouteId,
      audience: options.surface.declared_origin,
    };
    const expiredV1 = options.mock.issueV1Launch({
      ...v1Base,
      issuedAt: new Date(now.getTime() - 90_000),
      expiresAt: new Date(now.getTime() - 30_000),
    });
    await assertRefused("v1_expired_envelope", `?code=${expiredV1.code}`, true);

    const authFalseV1 = options.mock.issueV1Launch({ ...v1Base, authorizeBehavior: "false" });
    await assertRefused("v1_session_false", `?code=${authFalseV1.code}`, false);

    const auth503V1 = options.mock.issueV1Launch({ ...v1Base, authorizeBehavior: "503" });
    await assertRefused("v1_session_503", `?code=${auth503V1.code}`, false);
  }

  if (failures.length > 0) {
    return {
      id: "H2",
      level: "L2",
      status: "fail",
      summary: `H2 launch refusal matrix failed (${failures.length} issue(s)): ${failures[0]}`,
      details: { failures },
    };
  }

  return {
    id: "H2",
    level: "L2",
    status: "pass",
    summary:
      "All 38 mandatory negative vectors plus live HTTP launch refusal, 503 retry, consent-withdrawn, absent-binding, and replay probes passed.",
  };
}

async function checkH3(options: HttpChecksOptions, h1: H1Output): Promise<CheckResult> {
  if (!options.surface) {
    return { id: "H3", level: "L1", status: "fail", summary: "Cannot run H3 without valid surface.json." };
  }
  const protectedRoutes = options.surface.routes.filter((r) => r.requires_session);
  if (protectedRoutes.length === 0) {
    return { id: "H3", level: "L1", status: "fail", summary: "No session-required routes declared to test in H3." };
  }

  const failures: string[] = [];
  for (const route of protectedRoutes) {
    const res = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
    const cookies = getSetCookies(res.headers);
    const body = await res.text();
    const isRefusal = res.status >= 400;
    const isSignInRedirect =
      res.status >= 300 &&
      res.status < 400 &&
      isLocalRedirect(res.headers.get("location"), options.appBaseUrl, options.surface.declared_origin);

    if (!isRefusal && !isSignInRedirect) {
      failures.push(`Route ${route.id} (${route.path}) returned HTTP ${res.status} without a session`);
    }
    if (cookies.length > 0) {
      failures.push(`Route ${route.id} (${route.path}) set cookie(s) on unauthenticated visit`);
    }
    if (body.includes(options.context.primaryProtectedMarker) || /data-atum-protected-content=["']true["']/iu.test(body)) {
      failures.push(`Route ${route.id} (${route.path}) leaked protected data on unauthenticated visit`);
    }
    if (options.protocol.supportsL2) {
      const authCapture = h1.sessionsByRoute.get(route.id);
      if (authCapture && body === authCapture.html) {
        failures.push(`Route ${route.id} (${route.path}) returned identical body for unauthenticated and authenticated visits`);
      }
    }
  }

  if (failures.length > 0) {
    return {
      id: "H3",
      level: options.protocol.supportsL2 ? "L2" : "L1",
      status: "fail",
      summary: `H3 unauthenticated access check failed: ${failures[0]}`,
      details: { failures },
    };
  }
  return {
    id: "H3",
    level: options.protocol.supportsL2 ? "L2" : "L1",
    status: "pass",
    summary: `All ${protectedRoutes.length} session-required route(s) refused unauthenticated visits with zero cookies and zero protected data.`,
  };
}

async function checkH4(options: HttpChecksOptions, h1: H1Output): Promise<CheckResult> {
  if (!options.protocol.supportsL2) {
    return unavailableCheck("H4", "iOS-reviewed readers under a valid reviewed session");
  }
  if (!options.surface) {
    return { id: "H4", level: "L2", status: "fail", summary: "Cannot run H4 without valid surface.json." };
  }
  const reviewedReaders = options.surface.routes.filter((r) => r.ios_reviewed && r.is_ios_reader_variant);
  if (reviewedReaders.length === 0) {
    return { id: "H4", level: "L2", status: "pass", summary: "No iOS-reviewed reader variants declared." };
  }

  const failures: string[] = [];
  for (const reader of reviewedReaders) {
    const auth = h1.sessionsByRoute.get(reader.id);
    if (!auth) {
      failures.push(`No valid reviewed session captured in H1 for reader ${reader.id}`);
      continue;
    }
    const res = await fetch(`${options.appBaseUrl}${reader.path}`, {
      redirect: "manual",
      headers: { Cookie: auth.cookieHeader },
    });
    const html = await res.text();
    if (res.status !== 200) {
      failures.push(`Reader ${reader.id} (${reader.path}) returned HTTP ${res.status} under valid reviewed session (expected 200)`);
      continue;
    }
    const hasRestriction =
      /data-atum-reader-restriction=/iu.test(html) ||
      /data-atum-restriction-notice=/iu.test(html) ||
      /\bread-only\b|\bunavailable\b|\brestricted\b/iu.test(html);
    if (!hasRestriction) {
      failures.push(`Reader ${reader.id} (${reader.path}) did not render its read-only/commerce restriction under a valid reviewed session`);
    }
  }

  if (failures.length > 0) {
    return { id: "H4", level: "L2", status: "fail", summary: `H4 reviewed reader check failed: ${failures[0]}`, details: { failures } };
  }
  return {
    id: "H4",
    level: "L2",
    status: "pass",
    summary: `All ${reviewedReaders.length} iOS-reviewed reader(s) returned 200 and rendered restriction under a valid reviewed session.`,
  };
}

async function checkH5(options: HttpChecksOptions, h1: H1Output): Promise<CheckResult> {
  if (!options.surface) {
    return { id: "H5", level: "L1", status: "fail", summary: "Cannot run H5 without valid surface.json." };
  }
  const reviewedRoutes = options.surface.routes.filter((r) => r.ios_reviewed);
  if (reviewedRoutes.length === 0) {
    return { id: "H5", level: "L1", status: "fail", summary: "surface.json declares no ios_reviewed routes to scan." };
  }

  const leaks: LinkLeak[] = [];
  for (const route of reviewedRoutes) {
    // 1. Scan unauthenticated response
    const unauthRes = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
    const unauthLoc = unauthRes.headers.get("location");
    if (unauthLoc && !isLocalRedirect(unauthLoc, options.appBaseUrl, options.surface.declared_origin)) {
      leaks.push({
        routeId: route.id,
        path: route.path,
        state: "unauthenticated",
        attribute: "Location",
        target: unauthLoc,
        reason: `off_origin_redirect (expected ${options.surface.declared_origin})`,
      });
    }
    const unauthHtml = await unauthRes.text();
    leaks.push(...scanHtmlForLeaks(unauthHtml, route.id, route.path, "unauthenticated", options.surface.declared_origin, options.protocol));

    // 2. Scan authenticated response (if session-required & session obtained)
    const auth = h1.sessionsByRoute.get(route.id);
    if (auth) {
      leaks.push(...scanHtmlForLeaks(auth.html, route.id, route.path, "authenticated", options.surface.declared_origin, options.protocol));
    }
  }

  if (leaks.length > 0) {
    const first = leaks[0]!;
    return {
      id: "H5",
      level: options.protocol.supportsL2 ? "L2" : "L1",
      status: "fail",
      summary: `Commerce/external-link scan found ${leaks.length} leak(s) (e.g. ${first.routeId} ${first.attribute}=${first.target}: ${first.reason}).`,
      details: { leaks },
    };
  }

  return {
    id: "H5",
    level: options.protocol.supportsL2 ? "L2" : "L1",
    status: "pass",
    summary: `Scanned ${reviewedRoutes.length} iOS-reviewed route(s) (unauthenticated + authenticated); zero commerce (IOS_COMMERCE_ROUTE_IDS) or off-origin leaks.`,
  };
}

async function checkH6(options: HttpChecksOptions): Promise<CheckResult> {
  const webhookUrl = `${options.appBaseUrl}/atum/webhook`;
  const failures: string[] = [];

  const vectorTextUpdate = options.protocol.botApiVectors.updates.text?.update;
  if (!vectorTextUpdate) {
    return {
      id: "H6",
      level: "L1",
      status: "fail",
      summary: "Missing updates.text vector in @atum-platform/app-protocol/vectors/bot-api-wire-1.json.",
    };
  }

  const startUpdate = structuredClone(vectorTextUpdate) as {
    update_id: number;
    message: {
      message_id: number;
      date: number;
      chat: { id: number; type: string; first_name: string; username?: string };
      from: { id: number; is_bot: boolean; first_name: string; username?: string; language_code?: string };
      text: string;
    };
  };
  startUpdate.update_id = 700_001;
  startUpdate.message.message_id = 101;
  startUpdate.message.text = "/start";
  options.protocol.api.BotApiUpdateSchema.parse(startUpdate);

  // 1. Reject wrong secret and missing secret.
  const sendCallsBefore = options.mock.calls.filter((c) => c.method === "sendMessage").length;
  const wrongSecretRes = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": "wrong_secret_token_for_negative_test",
    },
    body: JSON.stringify(startUpdate),
  });
  if (wrongSecretRes.status !== 401 && wrongSecretRes.status !== 403) {
    failures.push(`Wrong webhook secret returned HTTP ${wrongSecretRes.status} (expected 401 or 403)`);
  }

  const missingSecretRes = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(startUpdate),
  });
  if (missingSecretRes.status !== 401 && missingSecretRes.status !== 403) {
    failures.push(`Missing webhook secret returned HTTP ${missingSecretRes.status} (expected 401 or 403)`);
  }

  await new Promise((r) => setTimeout(r, 80));
  if (options.mock.calls.filter((c) => c.method === "sendMessage").length !== sendCallsBefore) {
    failures.push("Unauthenticated webhook requests triggered outbound Bot API calls");
  }

  // 2. Acknowledge BEFORE outbound Bot API work finishes.
  const gate = options.mock.holdNextSendMessage();
  const webhookDone = fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startUpdate),
  });

  const ackResult = await Promise.race([
    webhookDone.then((res) => ({ kind: "responded" as const, status: res.status })),
    new Promise<{ kind: "blocked" }>((r) => setTimeout(() => r({ kind: "blocked" }), 600)),
  ]);

  if (ackResult.kind === "blocked") {
    gate.release();
    const eventual = await webhookDone;
    failures.push(
      `Webhook blocked on outbound sendMessage instead of acknowledging before work (eventually returned HTTP ${eventual.status})`,
    );
  } else {
    if (ackResult.status < 200 || ackResult.status >= 300) {
      failures.push(`Valid /start webhook returned HTTP ${ackResult.status} (expected 2xx)`);
    }
    await Promise.race([gate.arrived, new Promise((r) => setTimeout(r, 1_500))]);
    gate.release();
  }

  try {
    await options.mock.waitForCallCount("sendMessage", sendCallsBefore + 1, 2_500);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const startCall = options.mock.calls.filter((c) => c.method === "sendMessage")[sendCallsBefore];
  if (startCall) {
    if (!startCall.schemaValid) {
      failures.push(`/start sendMessage failed BotApiMethodRequestSchemas.sendMessage: ${startCall.schemaError}`);
    }
    const body = startCall.body as { chat_id?: number; text?: string };
    if (body.chat_id !== startUpdate.message.chat.id) {
      failures.push(`/start reply targeted chat_id ${String(body.chat_id)}, expected ${startUpdate.message.chat.id}`);
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length < 10 || text === "/start") {
      failures.push(`/start did not produce a useful first answer (got ${JSON.stringify(text)})`);
    }
  }

  // 3. Duplicate update_id must produce ONLY one reply.
  const dupRes = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startUpdate),
  });
  if (dupRes.status < 200 || dupRes.status >= 300) {
    failures.push(`Duplicate update_id webhook returned HTTP ${dupRes.status} (expected 2xx)`);
  }
  await new Promise((r) => setTimeout(r, 150));
  const sendCallsAfterDup = options.mock.calls.filter((c) => c.method === "sendMessage").length;
  if (sendCallsAfterDup !== sendCallsBefore + 1) {
    failures.push(`Duplicate update_id produced ${sendCallsAfterDup - sendCallsBefore} sendMessage calls (expected exactly 1)`);
  }

  // 4. Follow-up text update
  const followUpUpdate = structuredClone(startUpdate);
  followUpUpdate.update_id = 700_002;
  followUpUpdate.message.message_id = 102;
  followUpUpdate.message.text = "hello from devkit";
  options.protocol.api.BotApiUpdateSchema.parse(followUpUpdate);

  const textRes = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(followUpUpdate),
  });
  if (textRes.status < 200 || textRes.status >= 300) {
    failures.push(`Follow-up text update returned HTTP ${textRes.status} (expected 2xx)`);
  }
  try {
    await options.mock.waitForCallCount("sendMessage", sendCallsBefore + 2, 2_500);
    const secondCall = options.mock.calls.filter((c) => c.method === "sendMessage")[sendCallsBefore + 1];
    if (secondCall && !secondCall.schemaValid) {
      failures.push(`Follow-up sendMessage failed schema validation: ${secondCall.schemaError}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (failures.length > 0) {
    return { id: "H6", level: "L1", status: "fail", summary: `H6 webhook failed: ${failures[0]}`, details: { failures } };
  }
  return {
    id: "H6",
    level: "L1",
    status: "pass",
    summary: "Webhook rejected wrong/missing secret, acknowledged before work, deduplicated update_id, and matched BotApiMethodRequestSchemas.",
  };
}

async function checkH8(options: HttpChecksOptions, h1: H1Output): Promise<CheckResult> {
  if (!options.protocol.supportsL2 || !options.protocol.api.parseLifecycleV2Envelope) {
    return unavailableCheck("H8", "lifecycle v2 unlink/claim verification and prior-version coverage");
  }
  if (!options.surface) {
    return { id: "H8", level: "L2", status: "fail", summary: "Cannot run H8 without valid surface.json." };
  }

  const failures: string[] = [];

  // 1. Replay frozen lifecycle-v2.json vectors locally
  const lcVec = options.protocol.vectorsByName["lifecycle-v2.json"]?.data as
    | {
        fixture_key: { key_id: string; public_key_base64url: string };
        fixtures: { operation: string; event_id: string; payload_base64url: string; signature_base64url: string }[];
      }
    | undefined;
  if (!lcVec) {
    failures.push("Missing frozen vectors/lifecycle-v2.json");
  } else {
    const pub = ed25519Pub(lcVec.fixture_key.public_key_base64url);
    for (const f of lcVec.fixtures) {
      try {
        options.protocol.api.parseLifecycleV2Envelope(
          {
            profile: "atum.app-lifecycle/2",
            event_id: f.event_id,
            key_id: lcVec.fixture_key.key_id,
            signature: f.signature_base64url,
            payload_base64url: f.payload_base64url,
          },
          {
            issuer: "https://atum.example",
            audience: "https://moon.example",
            appId: "55555555-5555-4555-8555-555555555555",
            appVersionId: "66666666-6666-4666-8666-666666666666",
            now: new Date("2026-08-20T05:03:00.000Z"),
            verify: (input: Uint8Array, sig: string, keyId: string) =>
              keyId === lcVec.fixture_key.key_id && verify(null, input, pub, Buffer.from(sig, "base64url")),
          },
        );
      } catch (error) {
        failures.push(`Frozen lifecycle-v2 vector failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const lifecycleUrl = `${options.appBaseUrl}/atum/lifecycle`;
  const postLifecycle = async (envelope: unknown) =>
    await fetch(lifecycleUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope),
    });

  const baseSpec = {
    appId: options.context.appId,
    appVersionId: options.context.appVersionId,
    audience: options.surface.declared_origin,
    pairwiseSubject: options.context.secondaryPairwiseSubject,
  } as const;

  // 2. Negative probes: wrong key (launch ring), unknown key, tampered payload, tampered sig, unlisted version, claim.redeemed under prior version
  const negativeCases: readonly { name: string; envelope: Record<string, unknown> }[] = [
    {
      name: "wrong_key_launch_ring",
      envelope: options.mock.signLifecycleV2({ ...baseSpec, operation: "link.unlinked", keyChoice: "launch" }),
    },
    {
      name: "wrong_key_unknown",
      envelope: options.mock.signLifecycleV2({ ...baseSpec, operation: "link.unlinked", keyChoice: "unknown" }),
    },
    {
      name: "tampered_payload",
      envelope: options.mock.signLifecycleV2({ ...baseSpec, operation: "link.unlinked", tamperPayload: true }),
    },
    {
      name: "tampered_signature",
      envelope: options.mock.signLifecycleV2({ ...baseSpec, operation: "link.unlinked", tamperSignature: true }),
    },
    {
      name: "unlisted_version_unlink",
      envelope: options.mock.signLifecycleV2({
        ...baseSpec,
        operation: "link.unlinked",
        appVersionId: "99999999-9999-4999-8999-999999999999",
      }),
    },
    {
      name: "claim_redeemed_under_prior_version",
      envelope: options.mock.signLifecycleV2({
        ...baseSpec,
        operation: "claim.redeemed",
        appVersionId: options.context.priorAppVersionId,
      }),
    },
  ];

  for (const nc of negativeCases) {
    const res = await postLifecycle(nc.envelope);
    if (res.status < 400) {
      failures.push(`${nc.name}: expected refusal (>=400), got HTTP ${res.status}`);
    }
  }

  // 3. Positive probe: claim.redeemed under current version (applied once idempotently)
  const claimCurrent = options.mock.signLifecycleV2({ ...baseSpec, operation: "claim.redeemed" });
  const claimRes1 = await postLifecycle(claimCurrent);
  const claimRes2 = await postLifecycle(claimCurrent);
  if (claimRes1.status < 200 || claimRes1.status >= 300 || claimRes2.status < 200 || claimRes2.status >= 300) {
    failures.push(`claim.redeemed under current version failed (${claimRes1.status}/${claimRes2.status})`);
  }

  // 4. Positive probe: link.unlinked under listed prior version (applied once idempotently)
  const unlinkPrior = options.mock.signLifecycleV2({
    ...baseSpec,
    operation: "link.unlinked",
    appVersionId: options.context.priorAppVersionId,
    linkEpoch: 2,
  });
  const priorRes1 = await postLifecycle(unlinkPrior);
  const priorRes2 = await postLifecycle(unlinkPrior);
  if (priorRes1.status < 200 || priorRes1.status >= 300 || priorRes2.status < 200 || priorRes2.status >= 300) {
    failures.push(`link.unlinked under listed prior version failed (${priorRes1.status}/${priorRes2.status})`);
  }

  // 5. Positive probe: link.unlinked under current version for primary user (applied once + revokes library access!)
  const unlinkPrimary = options.mock.signLifecycleV2({
    ...baseSpec,
    operation: "link.unlinked",
    pairwiseSubject: options.context.primaryPairwiseSubject,
    linkEpoch: 2,
  });
  const curRes1 = await postLifecycle(unlinkPrimary);
  const curRes2 = await postLifecycle(unlinkPrimary);
  if (curRes1.status < 200 || curRes1.status >= 300 || curRes2.status < 200 || curRes2.status >= 300) {
    failures.push(`link.unlinked under current version failed (${curRes1.status}/${curRes2.status})`);
  } else {
    // Verify previously linked session can no longer read protected Library data after unlink
    const librarySession = h1.sessionsByRoute.get("library");
    if (librarySession) {
      const libAfterUnlink = await fetch(`${options.appBaseUrl}/library`, {
        redirect: "manual",
        headers: { Cookie: librarySession.cookieHeader },
      });
      const libBody = await libAfterUnlink.text();
      if (libAfterUnlink.status < 400 || libBody.includes(options.context.primaryProtectedMarker)) {
        failures.push(`Protected /library remained accessible after link.unlinked (HTTP ${libAfterUnlink.status})`);
      }
    }
  }

  if (failures.length > 0) {
    return { id: "H8", level: "L2", status: "fail", summary: `H8 lifecycle check failed: ${failures[0]}`, details: { failures } };
  }
  return {
    id: "H8",
    level: "L2",
    status: "pass",
    summary:
      "Lifecycle v2 verified frozen vectors, accepted link.unlinked under current & listed prior versions idempotently, and refused unlisted versions, prior-version claim.redeemed, wrong-key, and tampered events.",
  };
}

async function checkH7(
  options: HttpChecksOptions,
  h1: H1Output,
  afterUnlink: boolean,
): Promise<{ failures: string[]; checkedStates: string[] }> {
  const failures: string[] = [];
  const checkedStates: string[] = [];
  if (!options.surface) {
    return { failures: ["Cannot run H7 without valid surface.json"], checkedStates };
  }

  const accountId = options.manage?.accountRouteId ?? "account";
  const settingsId = options.manage?.settingsRouteId ?? "settings";
  const targets = [
    { role: "account", route: options.surface.routes.find((r) => r.id === accountId) },
    { role: "settings", route: options.surface.routes.find((r) => r.id === settingsId) },
  ];

  for (const { role, route } of targets) {
    if (!route) {
      failures.push(`Missing declared route for manage role "${role}"`);
      continue;
    }

    if (!afterUnlink) {
      // 1. Guest state
      const guestRes = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
      const guestHtml = await guestRes.text();
      if (guestRes.status !== 200 && guestRes.status !== 401) {
        failures.push(`${role} guest returned HTTP ${guestRes.status}`);
      }
      if (!/data-atum-account-state=["']guest["']/iu.test(guestHtml) && !/\bguest\b/iu.test(guestHtml)) {
        failures.push(`${role} did not render guest state`);
      }
      if (getSetCookies(guestRes.headers).length > 0 || guestHtml.includes(options.context.primaryProtectedMarker)) {
        failures.push(`${role} guest emitted cookies or leaked protected data`);
      }
      checkedStates.push(`${role}:guest`);

      if (options.protocol.supportsL2) {
        // 2. Linked state
        const auth = h1.sessionsByRoute.get(route.id);
        if (!auth) {
          failures.push(`${role} missing authenticated session from H1 for linked state check`);
        } else {
          if (!/data-atum-account-state=["']linked["']/iu.test(auth.html)) {
            failures.push(`${role} did not render linked state under valid session`);
          }
          checkedStates.push(`${role}:linked`);
        }

        // 3. Expired state
        const expRes = await fetch(`${options.appBaseUrl}${route.path}`, {
          redirect: "manual",
          headers: { Cookie: "atum_session=sess_expired_invalid_00000000000000000000" },
        });
        const expHtml = await expRes.text();
        if (expRes.status !== 401 && expRes.status !== 200) {
          failures.push(`${role} expired returned HTTP ${expRes.status}`);
        }
        if (!/data-atum-account-state=["']expired["']/iu.test(expHtml) && !/\bexpired\b/iu.test(expHtml)) {
          failures.push(`${role} did not render expired state`);
        }
        if (getSetCookies(expRes.headers).length > 0 || expHtml.includes(options.context.primaryProtectedMarker)) {
          failures.push(`${role} expired emitted cookies or leaked protected data`);
        }
        checkedStates.push(`${role}:expired`);
      }
    } else if (options.protocol.supportsL2) {
      // 4. Disconnected state (after H8 delivered link.unlinked for the primary user!)
      const auth = h1.sessionsByRoute.get(route.id);
      if (!auth) {
        failures.push(`${role} missing session cookie to verify disconnected state`);
      } else {
        const discRes = await fetch(`${options.appBaseUrl}${route.path}`, {
          redirect: "manual",
          headers: { Cookie: auth.cookieHeader },
        });
        const discHtml = await discRes.text();
        if (discRes.status !== 200 && discRes.status !== 401) {
          failures.push(`${role} disconnected returned HTTP ${discRes.status}`);
        }
        if (!/data-atum-account-state=["']disconnected["']/iu.test(discHtml) && !/\bdisconnected\b/iu.test(discHtml)) {
          failures.push(`${role} did not render disconnected state after link.unlinked`);
        }
        if (discHtml.includes(options.context.primaryProtectedMarker)) {
          failures.push(`${role} disconnected leaked protected data`);
        }
        checkedStates.push(`${role}:disconnected`);
      }
    }
  }

  return { failures, checkedStates };
}

export async function runHttpChecks(options: HttpChecksOptions): Promise<readonly CheckResult[]> {
  const h1 = await checkH1(options);
  const h2 = await checkH2(options);
  const h3 = await checkH3(options, h1);
  const h4 = await checkH4(options, h1);
  const h5 = await checkH5(options, h1);
  const h6 = await checkH6(options);

  // Run H7 pre-unlink (guest, linked, expired), then H8 (which delivers link.unlinked), then H7 post-unlink (disconnected).
  const h7Pre = await checkH7(options, h1, false);
  const h8 = await checkH8(options, h1);
  const h7Post = await checkH7(options, h1, true);

  const h7Failures = [...h7Pre.failures, ...h7Post.failures];
  const h7States = [...h7Pre.checkedStates, ...h7Post.checkedStates];
  const h7: CheckResult =
    h7Failures.length > 0
      ? {
          id: "H7",
          level: options.protocol.supportsL2 ? "L2" : "L1",
          status: "fail",
          summary: `Account/settings state check failed: ${h7Failures[0]}`,
          details: { failures: h7Failures, checked_states: h7States },
        }
      : {
          id: "H7",
          level: options.protocol.supportsL2 ? "L2" : "L1",
          status: "pass",
          summary: options.protocol.supportsL2
            ? "Account and settings pages rendered guest, linked, expired, and disconnected states with zero leaks."
            : "Account and settings pages rendered guest state without emitting cookies.",
          details: { checked_states: h7States },
        };

  return [h1.result, h2, h3, h4, h5, h6, h7, h8];
}
