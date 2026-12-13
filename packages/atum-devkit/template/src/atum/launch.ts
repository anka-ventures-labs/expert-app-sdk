import { createPublicKey, randomUUID, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createAtumBotClient } from "@anka-ventures/expert-atum/bot-api";
import {
  APP_LAUNCH_PROFILE,
  APP_LAUNCH_V2_PROFILE,
  AppLaunchCodeSchema,
  AppLaunchEnvelopeWireSchema,
  AppLaunchV2WireSchema,
  AppRouteIdSchema,
  appLaunchSigningInput,
  appLaunchV2SigningInput,
  decodeAppLaunchPayloadBytes,
  parseAppLaunchEnvelope,
  parseAppLaunchV2Envelope,
  parsePreservedJsonFrame,
} from "@atum-platform/app-protocol";
import type { AppConfig } from "./config.ts";
import { SESSION_COOKIE_NAME, type ActiveSession, type AppStore } from "./store.ts";

const BOT_API_PRODUCTION_ORIGIN = "https://api.atumplatform.com";
const DEFAULT_REDEEM_BUDGET_MS = 10_000;
const PER_REQUEST_TIMEOUT_MS = 5_000;

export type LaunchExecutionStep =
  | "redeem"
  | "verify_bytes"
  | "parse_payload"
  | "check_binding"
  | "reserve_provisional"
  | "authorize"
  | "activate_cookie"
  | "revoke_provisional";

export interface LaunchObserver {
  onStep(step: LaunchExecutionStep): void;
}

export interface LaunchRuntimeOptions {
  readonly fetch?: typeof fetch | undefined;
  readonly observer?: LaunchObserver | undefined;
  readonly now?: (() => Date) | undefined;
  readonly retryDelayMs?: ((retryAfterSeconds: number) => number) | undefined;
  readonly redeemBudgetMs?: number | undefined;
}

export interface LaunchOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string | undefined;
  readonly redirectTo?: string | undefined;
  readonly session?: ActiveSession | undefined;
}

export interface LaunchRuntime {
  executeLaunch(params: { code: string; routeId?: string | undefined }): Promise<LaunchOutcome>;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

function createTransportFetch(
  loopbackOrigin: string | undefined,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  if (!loopbackOrigin) return baseFetch;
  const target = new URL(loopbackOrigin);
  return (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin === BOT_API_PRODUCTION_ORIGIN) {
      parsed.protocol = target.protocol;
      parsed.host = target.host;
    }
    return baseFetch(parsed, init);
  };
}

function buildKeyRing(rawMap: ReadonlyMap<string, string>): ReadonlyMap<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const [keyId, pubBase64Url] of rawMap.entries()) {
    keys.set(
      keyId,
      createPublicKey({
        key: Buffer.concat([
          Buffer.from("302a300506032b6570032100", "hex"),
          Buffer.from(pubBase64Url, "base64url"),
        ]),
        format: "der",
        type: "spki",
      }),
    );
  }
  return keys;
}

function parseRetryAfterSeconds(raw: string | null): number {
  const trimmed = raw?.trim();
  if (!trimmed) return 1;
  if (/^[0-9]+$/u.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 86_400) {
      return parsed;
    }
  }
  if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,|[a-z]*,|\s)/iu.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return Math.min(86_400, Math.max(0, Math.ceil((parsedMs - Date.now()) / 1_000)));
    }
  }
  return 1;
}

function shouldEmitSecureCookie(config: AppConfig, req: IncomingMessage): boolean {
  const forwardedProtoRaw = req.headers["x-forwarded-proto"];
  const forwardedProto = (Array.isArray(forwardedProtoRaw) ? forwardedProtoRaw[0] : forwardedProtoRaw)
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === "https") return true;

  if (!config.allowInsecureLoopbackCookie) {
    // Production default: Atum apps run on canonical HTTPS origins and MUST emit Secure cookies.
    return config.appOrigin.startsWith("https://");
  }

  const hostRaw = req.headers.host;
  const host = (Array.isArray(hostRaw) ? hostRaw[0] : hostRaw)?.trim().toLowerCase() ?? "";
  const isLoopbackHost =
    host === "127.0.0.1" ||
    host.startsWith("127.0.0.1:") ||
    host === "localhost" ||
    host.startsWith("localhost:") ||
    host === "[::1]" ||
    host.startsWith("[::1]:");
  return !isLoopbackHost;
}

function writeJsonRefusal(res: ServerResponse, status: number, error: string, message: string): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify({ ok: false, error, message }));
}

export function createLaunchRuntime(
  config: AppConfig,
  store: AppStore,
  options: LaunchRuntimeOptions = {},
): LaunchRuntime {
  const launchKeyRing = buildKeyRing(config.launchKeys);
  const transportFetch = createTransportFetch(config.botApiTransportUrl, options.fetch ?? fetch);
  const botClient = createAtumBotClient({
    token: config.botToken,
    fetch: transportFetch,
  });
  const inFlightByLaunchId = new Map<string, Promise<LaunchOutcome>>();
  const allowedSessionRoutes = new Set(config.sessionRouteIds);

  const observe = (step: LaunchExecutionStep): void => {
    options.observer?.onStep(step);
  };

  const verifyLaunchSignature = (signingInput: Uint8Array, signature: string, keyId: string): boolean => {
    const publicKey = launchKeyRing.get(keyId);
    if (!publicKey) return false;
    try {
      return verify(null, signingInput, publicKey, Buffer.from(signature, "base64url"));
    } catch {
      return false;
    }
  };

  const redeemBudgetMs = options.redeemBudgetMs ?? DEFAULT_REDEEM_BUDGET_MS;

  async function redeemV2(code: string, routeId?: string): Promise<unknown | null> {
    const idempotencyKey = randomUUID();
    const maxAttempts = 4;
    const deadlineMs = Date.now() + redeemBudgetMs;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingBeforeAttempt = deadlineMs - Date.now();
      if (remainingBeforeAttempt <= 0) {
        return null;
      }
      observe("redeem");
      const attemptTimeoutMs = Math.min(PER_REQUEST_TIMEOUT_MS, remainingBeforeAttempt);
      const result = await botClient.redeemLaunch(
        {
          code,
          idempotency_key: idempotencyKey,
          app_version_id: config.appVersionId,
          audience: config.appOrigin,
          ...(routeId !== undefined ? { route_id: routeId } : {}),
        },
        { timeoutMs: attemptTimeoutMs },
      );
      if (Date.now() > deadlineMs) {
        return null;
      }
      if (result.status === "pending" && result.code === 503) {
        if (attempt === maxAttempts) return null;
        const retryAfterSeconds = result.retryAfterSeconds ?? 1;
        const delayMs = options.retryDelayMs
          ? options.retryDelayMs(retryAfterSeconds)
          : retryAfterSeconds * 1_000;
        const remainingBeforeSleep = deadlineMs - Date.now();
        if (delayMs >= remainingBeforeSleep || remainingBeforeSleep <= 0) {
          return null;
        }
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (deadlineMs - Date.now() <= 0) {
          return null;
        }
        continue;
      }
      if (result.status === "accepted" && result.value.outcome === "redeemed") {
        return result.value.wire;
      }
      return null;
    }
    return null;
  }

  async function redeemV1(code: string): Promise<unknown | null> {
    if (!config.launchV1TransportUrl || !config.launchV1BearerToken) return null;
    const idempotencyKey = randomUUID();
    const baseFetch = options.fetch ?? fetch;
    const url = `${config.launchV1TransportUrl.replace(/\/+$/u, "")}/api/platform/apps/launch/redeem`;
    const maxAttempts = 4;
    const deadlineMs = Date.now() + redeemBudgetMs;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingBeforeAttempt = deadlineMs - Date.now();
      if (remainingBeforeAttempt <= 0) {
        return null;
      }
      observe("redeem");
      const attemptTimeoutMs = Math.min(PER_REQUEST_TIMEOUT_MS, remainingBeforeAttempt);
      let response: Response;
      try {
        response = await baseFetch(url, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(attemptTimeoutMs),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.launchV1BearerToken}`,
          },
          body: JSON.stringify({
            profile: "atum.app-launch-redeem/1",
            code,
            idempotency_key: idempotencyKey,
          }),
        });
      } catch {
        return null;
      }
      if (Date.now() > deadlineMs) {
        return null;
      }
      if (response.status === 503) {
        if (attempt === maxAttempts) return null;
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
        const delayMs = options.retryDelayMs
          ? options.retryDelayMs(retryAfterSeconds)
          : retryAfterSeconds * 1_000;
        const remainingBeforeSleep = deadlineMs - Date.now();
        if (delayMs >= remainingBeforeSleep || remainingBeforeSleep <= 0) {
          return null;
        }
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (deadlineMs - Date.now() <= 0) {
          return null;
        }
        continue;
      }
      if (response.status !== 200) return null;
      try {
        const parsed = await response.json();
        return Date.now() > deadlineMs ? null : parsed;
      } catch {
        return null;
      }
    }
    return null;
  }

  async function authorizeV1(launchId: string): Promise<boolean> {
    if (!config.launchV1TransportUrl || !config.launchV1BearerToken) return false;
    const baseFetch = options.fetch ?? fetch;
    const url = `${config.launchV1TransportUrl.replace(/\/+$/u, "")}/api/platform/apps/launch/session`;
    try {
      const response = await baseFetch(url, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.launchV1BearerToken}`,
        },
        body: JSON.stringify({
          profile: "atum.app-launch-session/1",
          launch_id: launchId,
        }),
      });
      if (response.status !== 200) return false;
      const body = (await response.json()) as { profile?: unknown; authorized?: unknown };
      return body.profile === "atum.app-launch-session/1" && body.authorized === true;
    } catch {
      return false;
    }
  }

  async function executeLaunch(params: {
    code: string;
    routeId?: string | undefined;
  }): Promise<LaunchOutcome> {
    if (!AppLaunchCodeSchema.safeParse(params.code).success) {
      return { ok: false, status: 400, error: "invalid_launch_code" };
    }
    if (params.routeId !== undefined && !AppRouteIdSchema.safeParse(params.routeId).success) {
      return { ok: false, status: 400, error: "invalid_route_id" };
    }

    // Step 1: Redeem launch code through the declared profile's real transport.
    const wire =
      config.launchProfile === APP_LAUNCH_V2_PROFILE
        ? await redeemV2(params.code, params.routeId)
        : await redeemV1(params.code);
    if (!wire) {
      return { ok: false, status: 401, error: "launch_redeem_failed" };
    }

    // Step 2: Verify original signed bytes BEFORE any JSON parsing of the payload.
    let verifiedLaunchId: string;
    let verifiedRouteId: string;
    let bindingKey: string;
    let verifiedBindingRevision: number | null = null;
    let verifiedLinkEpoch: number | null = null;
    const now = options.now ? options.now() : new Date();

    if (config.launchProfile === APP_LAUNCH_V2_PROFILE) {
      const wireCheck = AppLaunchV2WireSchema.safeParse(wire);
      if (!wireCheck.success) {
        return { ok: false, status: 401, error: "invalid_launch_wire" };
      }
      let rawBytes: Uint8Array;
      try {
        rawBytes = decodeAppLaunchPayloadBytes(wireCheck.data.payload_base64url);
      } catch {
        return { ok: false, status: 401, error: "invalid_launch_payload_encoding" };
      }
      observe("verify_bytes");
      if (!verifyLaunchSignature(appLaunchV2SigningInput(rawBytes), wireCheck.data.signature, wireCheck.data.key_id)) {
        return { ok: false, status: 401, error: "launch_signature_invalid" };
      }

      observe("parse_payload");
      let candidateRouteId: string;
      try {
        const frame = parsePreservedJsonFrame(rawBytes) as { launch?: { route_id?: unknown } };
        candidateRouteId = AppRouteIdSchema.parse(frame?.launch?.route_id);
      } catch {
        return { ok: false, status: 401, error: "invalid_launch_payload" };
      }
      if (!allowedSessionRoutes.has(candidateRouteId)) {
        return { ok: false, status: 403, error: "launch_route_not_allowed" };
      }
      if (params.routeId !== undefined && candidateRouteId !== params.routeId) {
        return { ok: false, status: 403, error: "launch_route_mismatch" };
      }

      try {
        const parsed = parseAppLaunchV2Envelope(wireCheck.data, {
          issuer: config.issuer,
          audience: config.appOrigin,
          appId: config.appId,
          appVersionId: config.appVersionId,
          botId: config.botId,
          routeId: candidateRouteId,
          now,
          verify: verifyLaunchSignature,
        });
        verifiedLaunchId = parsed.launch_id;
        verifiedRouteId = parsed.payload.launch.route_id;
        observe("check_binding");
        const localBinding = store.getBotBinding(parsed.payload.subject.bot_id, parsed.payload.subject.user_id);
        if (!localBinding) {
          return { ok: false, status: 403, error: "local_binding_absent" };
        }
        verifiedBindingRevision = parsed.payload.subject.binding_revision;
        if (localBinding.bindingRevision !== verifiedBindingRevision) {
          return { ok: false, status: 403, error: "binding_revision_stale" };
        }
        if (localBinding.state !== "linked") {
          return { ok: false, status: 403, error: "local_binding_disconnected" };
        }
        bindingKey = localBinding.key;
      } catch {
        return { ok: false, status: 401, error: "launch_envelope_invalid" };
      }
    } else {
      const wireCheck = AppLaunchEnvelopeWireSchema.safeParse(wire);
      if (!wireCheck.success) {
        return { ok: false, status: 401, error: "invalid_launch_wire" };
      }
      let rawBytes: Uint8Array;
      try {
        rawBytes = decodeAppLaunchPayloadBytes(wireCheck.data.payload_base64url);
      } catch {
        return { ok: false, status: 401, error: "invalid_launch_payload_encoding" };
      }
      observe("verify_bytes");
      if (!verifyLaunchSignature(appLaunchSigningInput(rawBytes), wireCheck.data.signature, wireCheck.data.key_id)) {
        return { ok: false, status: 401, error: "launch_signature_invalid" };
      }

      observe("parse_payload");
      let candidateRouteId: string;
      try {
        const frame = parsePreservedJsonFrame(rawBytes) as { launch?: { route_id?: unknown } };
        candidateRouteId = AppRouteIdSchema.parse(frame?.launch?.route_id);
      } catch {
        return { ok: false, status: 401, error: "invalid_launch_payload" };
      }
      if (!allowedSessionRoutes.has(candidateRouteId)) {
        return { ok: false, status: 403, error: "launch_route_not_allowed" };
      }
      if (params.routeId !== undefined && candidateRouteId !== params.routeId) {
        return { ok: false, status: 403, error: "launch_route_mismatch" };
      }

      try {
        const parsed = parseAppLaunchEnvelope(wireCheck.data, {
          issuer: config.issuer,
          audience: config.appOrigin,
          appId: config.appId,
          appVersionId: config.appVersionId,
          routeId: candidateRouteId,
          now,
          verify: verifyLaunchSignature,
        });
        verifiedLaunchId = parsed.launch_id;
        verifiedRouteId = parsed.payload.launch.route_id;
        observe("check_binding");
        const localBinding = store.getPairwiseBinding(parsed.payload.issuer, parsed.payload.subject.pairwise_subject);
        if (!localBinding) {
          return { ok: false, status: 403, error: "local_binding_absent" };
        }
        if (parsed.payload.subject.link_state === "linked") {
          verifiedLinkEpoch = parsed.payload.subject.link_epoch;
          if (verifiedLinkEpoch < localBinding.linkEpoch) {
            return { ok: false, status: 403, error: "link_epoch_stale" };
          }
        }
        if (localBinding.state !== "linked") {
          return { ok: false, status: 403, error: "local_binding_disconnected" };
        }
        bindingKey = localBinding.key;
      } catch {
        return { ok: false, status: 401, error: "launch_envelope_invalid" };
      }
    }

    const redirectTo = config.routePaths.get(verifiedRouteId);
    if (!redirectTo) {
      return { ok: false, status: 403, error: "launch_route_unknown" };
    }

    // Coalesce concurrent replays for the same launch_id so at most one session is ever created.
    const inFlight = inFlightByLaunchId.get(verifiedLaunchId);
    if (inFlight) {
      return await inFlight;
    }

    const finalizePromise = (async (): Promise<LaunchOutcome> => {
      // Step 4: Reserve provisional session BEFORE calling authorizeLaunch.
      observe("reserve_provisional");
      store.reserveProvisionalSession({
        launchId: verifiedLaunchId,
        bindingKey,
        routeId: verifiedRouteId,
        ttlMs: config.sessionTtlMs,
      });

      // Step 5: Call authorizeLaunch (v2) or /api/platform/apps/launch/session (v1).
      observe("authorize");
      let authorized = false;
      if (config.launchProfile === APP_LAUNCH_V2_PROFILE) {
        const authRes = await botClient.authorizeLaunch(verifiedLaunchId);
        authorized = authRes.status === "accepted" && authRes.value === true;
      } else {
        authorized = await authorizeV1(verifiedLaunchId);
      }

      // Step 6: Activate cookie ONLY on true; on false or error, revoke provisional session and discard cookies.
      if (!authorized) {
        observe("revoke_provisional");
        store.revokeProvisionalSession(verifiedLaunchId);
        return { ok: false, status: 403, error: "launch_not_authorized" };
      }

      observe("activate_cookie");
      const active = store.activateProvisionalSession(verifiedLaunchId);
      if (!active) {
        return { ok: false, status: 403, error: "binding_epoch_changed" };
      }
      return {
        ok: true,
        status: 302,
        redirectTo,
        session: active,
      };
    })();

    inFlightByLaunchId.set(verifiedLaunchId, finalizePromise);
    try {
      return await finalizePromise;
    } finally {
      inFlightByLaunchId.delete(verifiedLaunchId);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJsonRefusal(res, 405, "method_not_allowed", "Launch endpoint accepts GET or POST.");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const code = url.searchParams.get("code") ?? "";
    const routeId = url.searchParams.get("route_id") ?? undefined;

    const outcome = await executeLaunch({ code, routeId });
    if (!outcome.ok || !outcome.session || !outcome.redirectTo) {
      writeJsonRefusal(
        res,
        outcome.status,
        outcome.error ?? "launch_refused",
        "Launch verification failed.",
      );
      return;
    }

    const secureAttr = shouldEmitSecureCookie(config, req) ? "; Secure" : "";
    res.writeHead(302, {
      Location: outcome.redirectTo,
      "Set-Cookie": `${SESSION_COOKIE_NAME}=${outcome.session.sessionId}; Path=/; HttpOnly; SameSite=Lax${secureAttr}`,
      "Cache-Control": "no-store",
    });
    res.end();
  }

  return { executeLaunch, handle };
}
