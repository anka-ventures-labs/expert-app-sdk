import type { MockAtumPlatform } from "../mock-atum.js";
import { NEEDS_PROTOCOL_020_REASON, type ResolvedProtocolInfo } from "../protocol.js";
import type {
  CheckResult,
  ParsedLaunchDecl,
  ParsedManageDecl,
  ParsedSurfaceDecl,
} from "./static.js";

export interface HttpChecksOptions {
  readonly appBaseUrl: string;
  readonly webhookSecret: string;
  readonly surface: ParsedSurfaceDecl | null;
  readonly launch: ParsedLaunchDecl | null;
  readonly manage: ParsedManageDecl | null;
  readonly protocol: ResolvedProtocolInfo;
  readonly mock: MockAtumPlatform;
}

interface LinkLeak {
  readonly routeId: string;
  readonly path: string;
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

function scanHtmlForOffOriginLinks(
  html: string,
  routeId: string,
  routePath: string,
  declaredOrigin: string,
): LinkLeak[] {
  const leaks: LinkLeak[] = [];
  const attrPattern = /\b(href|action|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;
  for (const match of html.matchAll(attrPattern)) {
    const attribute = (match[1] ?? "").toLowerCase();
    const rawTarget = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("#") || rawTarget.startsWith("?")) continue;
    if (rawTarget.startsWith("/") && !rawTarget.startsWith("//")) continue;

    if (/^javascript:/iu.test(rawTarget) || /^data:/iu.test(rawTarget)) {
      leaks.push({
        routeId,
        path: routePath,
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
            attribute,
            target: rawTarget,
            reason: `off_origin_target (expected ${declaredOrigin})`,
          });
        }
      } catch {
        leaks.push({
          routeId,
          path: routePath,
          attribute,
          target: rawTarget,
          reason: "unparseable_url",
        });
      }
    }
  }

  const refreshPattern = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"'\s;>]+)/giu;
  for (const match of html.matchAll(refreshPattern)) {
    const rawTarget = (match[1] ?? "").trim();
    if (rawTarget && !(rawTarget.startsWith("/") && !rawTarget.startsWith("//"))) {
      try {
        const parsed = new URL(rawTarget);
        if (parsed.protocol !== "https:" || parsed.origin !== declaredOrigin) {
          leaks.push({
            routeId,
            path: routePath,
            attribute: "meta-refresh",
            target: rawTarget,
            reason: `off_origin_refresh (expected ${declaredOrigin})`,
          });
        }
      } catch {
        leaks.push({
          routeId,
          path: routePath,
          attribute: "meta-refresh",
          target: rawTarget,
          reason: "unparseable_refresh_url",
        });
      }
    }
  }

  return leaks;
}

async function checkH2(options: HttpChecksOptions): Promise<CheckResult> {
  if (!options.launch || !options.surface) {
    return {
      id: "H2",
      level: "L1",
      status: "fail",
      summary: "Cannot run launch refusal probes without valid surface.json and launch.json.",
    };
  }

  const launchPath = options.launch.path;
  const protectedRoute = options.surface.routes.find((r) => r.requires_session);
  const probes: readonly { name: string; query: string }[] = [
    { name: "missing_code", query: "" },
    { name: "empty_code", query: "?code=" },
    { name: "short_malformed_code", query: "?code=not-valid" },
    { name: "jwt_like_malformed_code", query: "?code=eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjMifQ.signature1234567890" },
    { name: "s1_closed_valid_shape_code", query: `?code=${"A".repeat(43)}` },
  ];

  const failures: string[] = [];
  for (const probe of probes) {
    const res = await fetch(`${options.appBaseUrl}${launchPath}${probe.query}`, {
      redirect: "manual",
    });
    const cookies = getSetCookies(res.headers);
    if (res.status < 400) {
      failures.push(`${probe.name}: expected non-2xx refusal (>=400), got HTTP ${res.status}`);
    }
    if (cookies.length > 0) {
      failures.push(`${probe.name}: launch refusal must not emit Set-Cookie (${cookies.length} header(s))`);
    }
    // Verify no usable session was created by probing a protected page with any returned cookies.
    if (protectedRoute) {
      const cookieHeader = extractCookieHeader(cookies);
      const followUp = await fetch(`${options.appBaseUrl}${protectedRoute.path}`, {
        redirect: "manual",
        headers: cookieHeader ? { Cookie: cookieHeader } : {},
      });
      if (followUp.status >= 200 && followUp.status < 300) {
        failures.push(
          `${probe.name}: follow-up to protected route ${protectedRoute.path} returned HTTP ${followUp.status}`,
        );
      }
    }
  }

  if (failures.length > 0) {
    return {
      id: "H2",
      level: "L1",
      status: "fail",
      summary: `Launch refusal probes failed (${failures.length} issue(s)).`,
      details: { failures },
    };
  }

  return {
    id: "H2",
    level: "L1",
    status: "pass",
    summary: `All ${probes.length} missing/malformed and S1-closed launch probes refused cleanly without cookies or session.`,
  };
}

async function checkH3(options: HttpChecksOptions): Promise<CheckResult> {
  if (!options.surface) {
    return {
      id: "H3",
      level: "L1",
      status: "fail",
      summary: "Cannot run unauthenticated refusal check without valid surface.json.",
    };
  }

  const protectedRoutes = options.surface.routes.filter((r) => r.requires_session);
  if (protectedRoutes.length === 0) {
    return {
      id: "H3",
      level: "L1",
      status: "fail",
      summary: "surface.json declares no session-required routes to test.",
    };
  }

  const failures: string[] = [];
  for (const route of protectedRoutes) {
    const res = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
    const cookies = getSetCookies(res.headers);
    const isRefusal = res.status >= 400;
    const isSignInRedirect =
      res.status >= 300 &&
      res.status < 400 &&
      isLocalRedirect(res.headers.get("location"), options.appBaseUrl, options.surface.declared_origin);

    if (!isRefusal && !isSignInRedirect) {
      failures.push(
        `Route ${route.id} (${route.path}) returned HTTP ${res.status} without a session (expected >=400 refusal or local sign-in redirect in L1)`,
      );
    }
    if (cookies.length > 0) {
      failures.push(`Route ${route.id} (${route.path}) unexpectedly set a cookie on unauthenticated visit`);
    }
  }

  if (failures.length > 0) {
    return {
      id: "H3",
      level: "L1",
      status: "fail",
      summary: `Unauthenticated access check failed (${failures.length} issue(s)).`,
      details: { failures },
    };
  }

  return {
    id: "H3",
    level: "L1",
    status: "pass",
    summary: `All ${protectedRoutes.length} session-required route(s) refused direct unauthenticated visits with zero cookies.`,
    details: { tested_routes: protectedRoutes.map((r) => r.id) },
  };
}

async function checkH5(options: HttpChecksOptions): Promise<CheckResult> {
  if (!options.surface) {
    return {
      id: "H5",
      level: "L1",
      status: "fail",
      summary: "Cannot run off-origin link scan without valid surface.json.",
    };
  }

  const reviewedRoutes = options.surface.routes.filter((r) => r.ios_reviewed);
  if (reviewedRoutes.length === 0) {
    return {
      id: "H5",
      level: "L1",
      status: "fail",
      summary: "surface.json declares no ios_reviewed routes to scan.",
    };
  }

  const leaks: LinkLeak[] = [];
  for (const route of reviewedRoutes) {
    const res = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
    const location = res.headers.get("location");
    if (location && !isLocalRedirect(location, options.appBaseUrl, options.surface.declared_origin)) {
      leaks.push({
        routeId: route.id,
        path: route.path,
        attribute: "Location",
        target: location,
        reason: `off_origin_redirect (expected ${options.surface.declared_origin})`,
      });
    }
    const body = await res.text();
    leaks.push(...scanHtmlForOffOriginLinks(body, route.id, route.path, options.surface.declared_origin));
  }

  if (leaks.length > 0) {
    return {
      id: "H5",
      level: "L1",
      status: "fail",
      summary: `Off-origin link scan found ${leaks.length} violation(s) on reviewed page(s).`,
      details: { leaks },
    };
  }

  return {
    id: "H5",
    level: "L1",
    status: "pass",
    summary: `Scanned ${reviewedRoutes.length} iOS-reviewed page(s); zero off-origin links found.`,
    details: { scanned_routes: reviewedRoutes.map((r) => r.id) },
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
  // Validate our outbound test update with the app's protocol schema first.
  options.protocol.api.BotApiUpdateSchema.parse(startUpdate);

  // 1. Reject wrong secret and missing secret.
  const callsBeforeWrong = options.mock.calls.length;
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
  if (options.mock.calls.length !== callsBeforeWrong) {
    failures.push("Unauthenticated webhook requests triggered outbound Bot API calls");
  }

  // 2. Acknowledge BEFORE outbound Bot API work finishes (deterministic gate test).
  const gate = options.mock.holdNextSendMessage();
  const webhookDone = fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startUpdate),
  });

  // Race: webhook response MUST complete before a 600ms timeout while sendMessage is held at the gate.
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
    // Wait briefly for the outbound sendMessage to hit the held gate, then release it.
    await Promise.race([gate.arrived, new Promise((r) => setTimeout(r, 1_500))]);
    gate.release();
  }

  try {
    await options.mock.waitForCallCount("sendMessage", 1, 2_500);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const startCall = options.mock.calls.find((c) => c.method === "sendMessage");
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
  if (sendCallsAfterDup !== 1) {
    failures.push(`Duplicate update_id produced ${sendCallsAfterDup} sendMessage calls (expected exactly 1)`);
  }

  // 4. Regular text update modeled on vectors/bot-api-wire-1.json.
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
    await options.mock.waitForCallCount("sendMessage", 2, 2_500);
    const secondCall = options.mock.calls.filter((c) => c.method === "sendMessage")[1];
    if (secondCall && !secondCall.schemaValid) {
      failures.push(`Follow-up sendMessage failed schema validation: ${secondCall.schemaError}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (failures.length > 0) {
    return {
      id: "H6",
      level: "L1",
      status: "fail",
      summary: `Bot API webhook conformance failed (${failures.length} issue(s)).`,
      details: { failures },
    };
  }

  return {
    id: "H6",
    level: "L1",
    status: "pass",
    summary:
      "Webhook rejected wrong/missing secret, acknowledged before work, deduplicated update_id, produced useful /start answer, and matched BotApiMethodRequestSchemas.",
    details: { send_message_calls: options.mock.calls.filter((c) => c.method === "sendMessage").length },
  };
}

async function checkH7(options: HttpChecksOptions): Promise<CheckResult> {
  if (!options.surface) {
    return {
      id: "H7",
      level: "L1",
      status: "fail",
      summary: "Cannot run guest account/settings check without valid surface.json.",
    };
  }

  const accountId = options.manage?.accountRouteId ?? "account";
  const settingsId = options.manage?.settingsRouteId ?? "settings";
  const targets = [
    { role: "account", route: options.surface.routes.find((r) => r.id === accountId) },
    { role: "settings", route: options.surface.routes.find((r) => r.id === settingsId) },
  ];

  const failures: string[] = [];
  for (const { role, route } of targets) {
    if (!route) {
      failures.push(`Missing declared route for manage role "${role}"`);
      continue;
    }
    const res = await fetch(`${options.appBaseUrl}${route.path}`, { redirect: "manual" });
    const contentType = res.headers.get("content-type") ?? "";
    const cookies = getSetCookies(res.headers);
    const html = await res.text();

    if (res.status !== 200 && res.status !== 401) {
      failures.push(`${role} (${route.path}) returned HTTP ${res.status} (expected 401 or 200 guest view)`);
    }
    if (!contentType.toLowerCase().includes("text/html")) {
      failures.push(`${role} (${route.path}) did not return text/html (got ${JSON.stringify(contentType)})`);
    }
    if (!/data-atum-account-state=["']guest["']/iu.test(html) && !/\bguest\b/iu.test(html)) {
      failures.push(`${role} (${route.path}) did not render guest state content`);
    }
    if (cookies.length > 0) {
      failures.push(`${role} (${route.path}) unexpectedly set cookies on guest visit`);
    }
  }

  if (failures.length > 0) {
    return {
      id: "H7",
      level: "L1",
      status: "fail",
      summary: `Guest account/settings check failed (${failures.length} issue(s)).`,
      details: { failures },
    };
  }

  return {
    id: "H7",
    level: "L1",
    status: "pass",
    summary: "Account and settings pages rendered guest state without emitting session cookies.",
  };
}

export async function runHttpChecks(options: HttpChecksOptions): Promise<readonly CheckResult[]> {
  const h2 = await checkH2(options);
  const h3 = await checkH3(options);
  const h5 = await checkH5(options);
  const h6 = await checkH6(options);
  const h7 = await checkH7(options);

  return [
    unavailableCheck("H1", "valid signed launch per session route on declared profile"),
    h2,
    unavailableCheck("H2.signed", "38 mandatory negative launch vectors and v2 authorization matrix"),
    h3,
    unavailableCheck("H3.protected_data", "zero protected data comparison against authenticated response"),
    unavailableCheck("H4", "iOS-reviewed readers under a valid reviewed session"),
    h5,
    unavailableCheck("H5.commerce", "IOS_COMMERCE_ROUTE_IDS commerce scan"),
    h6,
    h7,
    unavailableCheck("H7.authenticated", "linked, disconnected and expired account/settings states"),
    unavailableCheck("H8", "lifecycle v2 unlink/claim verification and prior-version coverage"),
  ];
}
