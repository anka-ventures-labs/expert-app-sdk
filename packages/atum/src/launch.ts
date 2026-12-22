import { createHash, randomUUID } from "node:crypto";
import { createAtumBotClient, type AtumLaunchV2Wire } from "./bot-api.js";
import {
  assertDisjointKeyRings,
  decodeCanonicalBase64url,
  ED25519_SIGNATURE_PATTERN,
  hasExactKeys,
  isCanonicalAtumOrigin,
  isPlainObject,
  isUtcMillisTimestamp,
  isUuid,
  JsonFrameScanner,
  KEY_ID_PATTERN,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  PAIRWISE_SUBJECT_PATTERN,
  parsePreservedJsonFrame,
  ROUTE_ID_PATTERN,
  verifyEd25519Signature,
  type Ed25519KeyRing,
  type Ed25519KeyRingEntry,
  type Ed25519KeySlotsInput,
  type LoadEd25519KeyRingFromEnvOptions,
  type LoadEd25519KeyRingOptions,
} from "./wire-primitives.js";

export {
  assertDisjointKeyRings,
  isCanonicalAtumOrigin,
  JsonFrameScanner,
  loadEd25519KeyRing,
  loadEd25519KeyRingFromEnv,
  parsePreservedJsonFrame,
  verifyEd25519Signature,
  type Ed25519KeyRing,
  type Ed25519KeyRingEntry,
  type Ed25519KeySlotsInput,
  type LoadEd25519KeyRingFromEnvOptions,
  type LoadEd25519KeyRingOptions,
};

export const APP_LAUNCH_V1_PROFILE = "atum.app-launch/1" as const;
export const APP_LAUNCH_V1_REDEEM_PROFILE = "atum.app-launch-redeem/1" as const;
export const APP_LAUNCH_V1_SIGNING_DOMAIN = "atum.app-launch.v1\0" as const;

export const APP_LAUNCH_V2_PROFILE = "atum.app-launch/2" as const;
export const APP_LAUNCH_V2_REDEEM_PROFILE = "atum.app-launch-redeem/2" as const;
export const APP_LAUNCH_V2_SIGNING_DOMAIN = "atum.app-launch.v2\0" as const;

export const APP_LAUNCH_MAX_TTL_MS = 60_000;
export const APP_LAUNCH_ISSUED_AT_SKEW_MS = 120_000;
export const APP_LAUNCH_MAX_PAYLOAD_BYTES = 4_096;

const LAUNCH_CODE_PATTERN = /^[A-Za-z0-9_-]{43,86}$/u;
const MAX_LINK_EPOCH = 2_147_483_647;
const MAX_BOT_USER_ID = 2 ** 52 - 1;

export type LaunchFailureClass =
  | "launch_disabled"
  | "launch_not_configured"
  | "launch_invalid"
  | "launch_replayed"
  | "launch_unsupported"
  | "launch_route_invalid"
  | "not_linked"
  | "unlinked"
  | "launch_not_authorized"
  | "app_credential_invalid"
  | "app_version_incompatible"
  | "temporarily_unavailable";

export const LAUNCH_FAILURE_STATUS: Readonly<Record<LaunchFailureClass, number>> =
  Object.freeze({
    launch_disabled: 404,
    launch_not_configured: 503,
    launch_invalid: 400,
    launch_replayed: 400,
    launch_unsupported: 409,
    launch_route_invalid: 403,
    not_linked: 409,
    unlinked: 409,
    launch_not_authorized: 403,
    app_credential_invalid: 503,
    app_version_incompatible: 503,
    temporarily_unavailable: 503,
  });

export const LAUNCH_REDIRECT_SECURITY_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
  });

export const LAUNCH_FAILURE_SECURITY_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    ...LAUNCH_REDIRECT_SECURITY_HEADERS,
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });

export class LaunchError extends Error {
  readonly failureClass: LaunchFailureClass;
  readonly retryable: boolean;
  readonly status: number;

  constructor(failureClass: LaunchFailureClass, message?: string, retryable = false) {
    super(message ?? failureClass);
    this.name = "LaunchError";
    this.failureClass = failureClass;
    this.retryable = retryable;
    this.status = LAUNCH_FAILURE_STATUS[failureClass];
  }
}

export interface AppLaunchV1Wire {
  readonly profile: typeof APP_LAUNCH_V1_PROFILE;
  readonly launch_id: string;
  readonly key_id: string;
  readonly signature: string;
  readonly payload_base64url: string;
}

export type AppLaunchV1Subject =
  | {
      readonly link_state: "linked";
      readonly pairwise_subject: string;
      readonly installation_id: string;
      readonly link_epoch: number;
    }
  | {
      readonly link_state: "shadow";
      readonly pairwise_subject: string;
      readonly installation_id: string;
    };

export interface AppLaunchV1Payload {
  readonly profile: typeof APP_LAUNCH_V1_PROFILE;
  readonly issuer: string;
  readonly audience: string;
  readonly purpose: "app_launch";
  readonly operation: "session.create";
  readonly app_id: string;
  readonly app_version_id: string;
  readonly protocol_version: 0;
  readonly key_id: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly launch: {
    readonly launch_id: string;
    readonly route_id: string;
  };
  readonly subject: AppLaunchV1Subject;
}

export interface VerifiedAppLaunchV1 {
  readonly wire: AppLaunchV1Wire;
  readonly payload: AppLaunchV1Payload;
  readonly payloadUtf8: string;
  readonly payloadSha256: string;
  readonly keyId: string;
}

export interface PanelLaunchEmbed {
  readonly profile: "atum.panel/1";
  readonly chrome: "host";
}

export interface PanelLaunchSubject {
  readonly kind: "bot_api";
  readonly bot_id: string;
  readonly user_id: number;
  readonly binding_revision: number;
}

export interface PanelLaunchPayload {
  readonly profile: typeof APP_LAUNCH_V2_PROFILE;
  readonly issuer: string;
  readonly audience: string;
  readonly purpose: "app_launch";
  readonly operation: "session.create";
  readonly app_id: string;
  readonly app_version_id: string;
  readonly protocol_version: 0;
  readonly key_id: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly launch: {
    readonly launch_id: string;
    readonly route_id: string;
  };
  readonly surface: "panel";
  readonly embed: PanelLaunchEmbed | null;
  readonly subject: PanelLaunchSubject;
}

export interface VerifiedPanelLaunch {
  readonly wire: AtumLaunchV2Wire;
  readonly payload: PanelLaunchPayload;
  readonly payloadUtf8: string;
  readonly payloadSha256: string;
  readonly keyId: string;
}

export interface AppLaunchV1Expectations {
  readonly issuer: string;
  readonly audience: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly publicKeys: Ed25519KeyRing;
  /** Single expected route_id, or allowed set of declared route IDs. */
  readonly routeId?: string | undefined;
  readonly allowedRoutes?: ReadonlySet<string> | readonly string[] | undefined;
  readonly now?: Date | undefined;
}

export interface PanelLaunchExpectations {
  readonly issuer: string;
  readonly audience: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly botId: string;
  readonly publicKeys: Ed25519KeyRing;
  /** Optional route requested by caller; if supplied, signed route_id must match. */
  readonly requestedRouteId?: string | undefined;
  /** Allowed declared panel route IDs. */
  readonly allowedRoutes?: ReadonlySet<string> | readonly string[] | undefined;
  readonly now?: Date | undefined;
}

export function appLaunchV1SigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = Buffer.from(APP_LAUNCH_V1_SIGNING_DOMAIN, "ascii");
  const payload =
    typeof payloadBytes === "string"
      ? Buffer.from(payloadBytes, "utf8")
      : Buffer.from(payloadBytes);
  return Buffer.concat([domain, payload]);
}

export function appLaunchV2SigningInput(payloadBytes: Uint8Array | string): Uint8Array {
  const domain = Buffer.from(APP_LAUNCH_V2_SIGNING_DOMAIN, "ascii");
  const payload =
    typeof payloadBytes === "string"
      ? Buffer.from(payloadBytes, "utf8")
      : Buffer.from(payloadBytes);
  return Buffer.concat([domain, payload]);
}

/**
 * Guard against prefetches, subresource loads, or cross-origin XHRs spending
 * a one-shot launch code before browser navigation.
 */
export function isTopLevelNavigation(request: Pick<Request, "headers">): boolean {
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  if (mode === null && dest === null) return true;
  return mode === "navigate" && (dest === null || dest === "document" || dest === "iframe");
}

/**
 * Parse `?code=<opaque>` from a launch URL or `URLSearchParams`.
 * When `allowRouteParam` is false (default), rejects any extra query parameters.
 */
export function parseLaunchCode(
  input: URL | URLSearchParams,
  options: { readonly allowRouteParam?: boolean | undefined } = {},
): string | null {
  const params = input instanceof URL ? input.searchParams : input;
  const allowedKeys = options.allowRouteParam
    ? new Set(["code", "route", "route_id"])
    : new Set(["code"]);
  for (const key of params.keys()) {
    if (!allowedKeys.has(key)) return null;
  }
  const codes = params.getAll("code");
  if (codes.length !== 1) return null;
  const code = codes[0]!;
  return LAUNCH_CODE_PATTERN.test(code) ? code : null;
}

/**
 * Compare a local binding revision with a signed `atum.app-launch/2` subject
 * `binding_revision`. When `allowZeroCompat` is true (default), a launch carrying
 * `binding_revision === 0` is compatible with a local binding before its first
 * `reportBinding` increment.
 */
export function bindingRevisionMatches(
  localRevision: number,
  launchRevision: number,
  options: { readonly allowZeroCompat?: boolean | undefined } = {},
): boolean {
  if (
    !Number.isSafeInteger(localRevision) ||
    localRevision < 0 ||
    !Number.isSafeInteger(launchRevision) ||
    launchRevision < 0
  ) {
    return false;
  }
  if (localRevision === launchRevision) return true;
  if ((options.allowZeroCompat ?? true) && launchRevision === 0) {
    return true;
  }
  return false;
}

function normalizeAllowedRoutes(
  single: string | undefined,
  allowed: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | null {
  if (allowed) {
    return allowed instanceof Set ? allowed : new Set(allowed);
  }
  if (single !== undefined) {
    return new Set([single]);
  }
  return null;
}

function verifyCommonWire(
  input: unknown,
  expectedProfile: string,
  signingDomainFn: (bytes: Uint8Array) => Uint8Array,
  publicKeys: Ed25519KeyRing,
  now: Date | undefined,
): {
  readonly wire: {
    readonly profile: string;
    readonly launch_id: string;
    readonly key_id: string;
    readonly signature: string;
    readonly payload_base64url: string;
  };
  readonly payloadBytes: Uint8Array;
  readonly payloadUtf8: string;
  readonly payloadSha256: string;
  readonly rawPayload: Record<string, unknown>;
} {
  if (
    !hasExactKeys(input, [
      "profile",
      "launch_id",
      "key_id",
      "signature",
      "payload_base64url",
    ])
  ) {
    throw new LaunchError("launch_invalid", "Malformed launch wire envelope");
  }
  const profile = input.profile;
  const launchId = input.launch_id;
  const keyId = input.key_id;
  const signature = input.signature;
  const payloadBase64url = input.payload_base64url;

  if (
    profile !== expectedProfile ||
    !isUuid(launchId) ||
    typeof keyId !== "string" ||
    !KEY_ID_PATTERN.test(keyId) ||
    typeof signature !== "string" ||
    !ED25519_SIGNATURE_PATTERN.test(signature) ||
    typeof payloadBase64url !== "string"
  ) {
    throw new LaunchError("launch_invalid", "Invalid launch wire routing fields");
  }

  let payloadBytes: Uint8Array;
  try {
    payloadBytes = decodeCanonicalBase64url(
      payloadBase64url,
      APP_LAUNCH_MAX_PAYLOAD_BYTES,
    );
  } catch {
    throw new LaunchError("launch_invalid", "Invalid launch payload base64url");
  }

  // Invariant LA-2: verify Ed25519 signature BEFORE scanning/parsing payload JSON.
  if (
    !verifyEd25519Signature(
      signingDomainFn(payloadBytes),
      signature,
      keyId,
      publicKeys,
      now,
    )
  ) {
    throw new LaunchError("launch_invalid", "Launch Ed25519 signature verification failed");
  }

  let rawPayload: unknown;
  try {
    rawPayload = parsePreservedJsonFrame(payloadBytes, APP_LAUNCH_MAX_PAYLOAD_BYTES);
  } catch {
    throw new LaunchError("launch_invalid", "Invalid preserved JSON launch payload");
  }

  if (!isPlainObject(rawPayload)) {
    throw new LaunchError("launch_invalid", "Launch payload must be a JSON object");
  }

  const payloadUtf8 = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  const payloadSha256 = createHash("sha256").update(payloadBytes).digest("hex");

  return {
    wire: {
      profile,
      launch_id: launchId,
      key_id: keyId,
      signature,
      payload_base64url: payloadBase64url,
    },
    payloadBytes,
    payloadUtf8,
    payloadSha256,
    rawPayload,
  };
}

function validateLaunchClockAndBindings(
  p: Record<string, unknown>,
  wire: { readonly profile: string; readonly launch_id: string; readonly key_id: string },
  expected: {
    readonly issuer: string;
    readonly audience: string;
    readonly appId: string;
    readonly appVersionId: string;
    readonly now: Date;
  },
): { readonly launch_id: string; readonly route_id: string } {
  if (
    !isCanonicalAtumOrigin(expected.issuer) ||
    !isCanonicalAtumOrigin(expected.audience)
  ) {
    throw new LaunchError("launch_not_configured", "Expected canonical HTTPS origins");
  }
  const nowMs = expected.now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new LaunchError("launch_invalid", "Invalid verification clock");
  }

  if (
    p.profile !== wire.profile ||
    p.key_id !== wire.key_id ||
    p.purpose !== "app_launch" ||
    p.operation !== "session.create" ||
    p.protocol_version !== 0 ||
    !isCanonicalAtumOrigin(p.issuer) ||
    !isCanonicalAtumOrigin(p.audience) ||
    p.issuer !== expected.issuer ||
    p.audience !== expected.audience ||
    p.app_id !== expected.appId ||
    p.app_version_id !== expected.appVersionId ||
    !isUtcMillisTimestamp(p.issued_at) ||
    !isUtcMillisTimestamp(p.expires_at)
  ) {
    throw new LaunchError("launch_invalid", "Launch envelope bindings failed");
  }

  const issuedMs = Date.parse(p.issued_at);
  const expiresMs = Date.parse(p.expires_at);
  if (
    issuedMs > nowMs + APP_LAUNCH_ISSUED_AT_SKEW_MS ||
    expiresMs <= nowMs ||
    expiresMs <= issuedMs ||
    expiresMs - issuedMs > APP_LAUNCH_MAX_TTL_MS
  ) {
    throw new LaunchError("launch_invalid", "Launch envelope clock window invalid");
  }

  const launchObj = p.launch;
  if (
    !hasExactKeys(launchObj, ["launch_id", "route_id"]) ||
    !isUuid(launchObj.launch_id) ||
    launchObj.launch_id !== wire.launch_id ||
    typeof launchObj.route_id !== "string" ||
    !ROUTE_ID_PATTERN.test(launchObj.route_id)
  ) {
    throw new LaunchError("launch_invalid", "Invalid signed launch target");
  }

  return { launch_id: launchObj.launch_id, route_id: launchObj.route_id };
}

/**
 * Verify a signed `atum.app-launch/1` wire envelope (Ed25519 verify before JSON parse).
 */
export function verifyAppLaunchV1Envelope(
  input: unknown,
  expectations: AppLaunchV1Expectations,
): VerifiedAppLaunchV1 {
  const verified = verifyCommonWire(
    input,
    APP_LAUNCH_V1_PROFILE,
    appLaunchV1SigningInput,
    expectations.publicKeys,
    expectations.now,
  );
  const p = verified.rawPayload;

  if (
    !hasExactKeys(p, [
      "profile",
      "issuer",
      "audience",
      "purpose",
      "operation",
      "app_id",
      "app_version_id",
      "protocol_version",
      "key_id",
      "issued_at",
      "expires_at",
      "launch",
      "subject",
    ])
  ) {
    throw new LaunchError("launch_invalid", "Unexpected app-launch/1 payload keys");
  }

  const launchTarget = validateLaunchClockAndBindings(p, verified.wire, {
    issuer: expectations.issuer,
    audience: expectations.audience,
    appId: expectations.appId,
    appVersionId: expectations.appVersionId,
    now: expectations.now ?? new Date(),
  });

  const allowedRoutes = normalizeAllowedRoutes(
    expectations.routeId,
    expectations.allowedRoutes,
  );
  if (
    (expectations.routeId !== undefined &&
      launchTarget.route_id !== expectations.routeId) ||
    (allowedRoutes !== null && !allowedRoutes.has(launchTarget.route_id))
  ) {
    throw new LaunchError("launch_route_invalid", "Launch route is not allowed");
  }

  const rawSubject = p.subject;
  if (!isPlainObject(rawSubject)) {
    throw new LaunchError("launch_invalid", "Missing app-launch/1 subject");
  }

  let subject: AppLaunchV1Subject;
  if (rawSubject.link_state === "linked") {
    if (
      !hasExactKeys(rawSubject, [
        "link_state",
        "pairwise_subject",
        "installation_id",
        "link_epoch",
      ]) ||
      typeof rawSubject.pairwise_subject !== "string" ||
      !PAIRWISE_SUBJECT_PATTERN.test(rawSubject.pairwise_subject) ||
      !isUuid(rawSubject.installation_id) ||
      typeof rawSubject.link_epoch !== "number" ||
      !Number.isInteger(rawSubject.link_epoch) ||
      rawSubject.link_epoch < 1 ||
      rawSubject.link_epoch > MAX_LINK_EPOCH
    ) {
      throw new LaunchError("launch_invalid", "Invalid linked app-launch/1 subject");
    }
    subject = {
      link_state: "linked",
      pairwise_subject: rawSubject.pairwise_subject,
      installation_id: rawSubject.installation_id,
      link_epoch: rawSubject.link_epoch,
    };
  } else if (rawSubject.link_state === "shadow") {
    if (
      !hasExactKeys(rawSubject, [
        "link_state",
        "pairwise_subject",
        "installation_id",
      ]) ||
      typeof rawSubject.pairwise_subject !== "string" ||
      !PAIRWISE_SUBJECT_PATTERN.test(rawSubject.pairwise_subject) ||
      !isUuid(rawSubject.installation_id)
    ) {
      throw new LaunchError("launch_invalid", "Invalid shadow app-launch/1 subject");
    }
    subject = {
      link_state: "shadow",
      pairwise_subject: rawSubject.pairwise_subject,
      installation_id: rawSubject.installation_id,
    };
  } else {
    throw new LaunchError("launch_invalid", "Unknown app-launch/1 link_state");
  }

  const payload: AppLaunchV1Payload = {
    profile: APP_LAUNCH_V1_PROFILE,
    issuer: p.issuer as string,
    audience: p.audience as string,
    purpose: "app_launch",
    operation: "session.create",
    app_id: p.app_id as string,
    app_version_id: p.app_version_id as string,
    protocol_version: 0,
    key_id: p.key_id as string,
    issued_at: p.issued_at as string,
    expires_at: p.expires_at as string,
    launch: launchTarget,
    subject,
  };

  return {
    wire: verified.wire as AppLaunchV1Wire,
    payload,
    payloadUtf8: verified.payloadUtf8,
    payloadSha256: verified.payloadSha256,
    keyId: verified.wire.key_id,
  };
}

/**
 * Verify a signed `atum.app-launch/2` Panel Launch envelope (Ed25519 verify before JSON parse).
 */
export function verifyPanelLaunchEnvelope(
  input: unknown,
  expectations: PanelLaunchExpectations,
): VerifiedPanelLaunch {
  const verified = verifyCommonWire(
    input,
    APP_LAUNCH_V2_PROFILE,
    appLaunchV2SigningInput,
    expectations.publicKeys,
    expectations.now,
  );
  const p = verified.rawPayload;

  if (
    !hasExactKeys(p, [
      "profile",
      "issuer",
      "audience",
      "purpose",
      "operation",
      "app_id",
      "app_version_id",
      "protocol_version",
      "key_id",
      "issued_at",
      "expires_at",
      "launch",
      "subject",
      "surface",
      "embed",
    ])
  ) {
    throw new LaunchError("launch_invalid", "Unexpected app-launch/2 payload keys");
  }

  const launchTarget = validateLaunchClockAndBindings(p, verified.wire, {
    issuer: expectations.issuer,
    audience: expectations.audience,
    appId: expectations.appId,
    appVersionId: expectations.appVersionId,
    now: expectations.now ?? new Date(),
  });

  if (p.surface !== "panel") {
    throw new LaunchError("launch_invalid", "Expected panel surface");
  }

  let embed: PanelLaunchEmbed | null = null;
  if (p.embed !== null) {
    if (
      !hasExactKeys(p.embed, ["profile", "chrome"]) ||
      p.embed.profile !== "atum.panel/1" ||
      p.embed.chrome !== "host"
    ) {
      throw new LaunchError("launch_invalid", "Invalid panel embed descriptor");
    }
    embed = { profile: "atum.panel/1", chrome: "host" };
  }

  const rawSubject = p.subject;
  if (
    !hasExactKeys(rawSubject, ["kind", "bot_id", "user_id", "binding_revision"]) ||
    rawSubject.kind !== "bot_api" ||
    !isUuid(rawSubject.bot_id) ||
    rawSubject.bot_id !== expectations.botId ||
    typeof rawSubject.user_id !== "number" ||
    !Number.isSafeInteger(rawSubject.user_id) ||
    rawSubject.user_id <= 0 ||
    rawSubject.user_id > MAX_BOT_USER_ID ||
    typeof rawSubject.binding_revision !== "number" ||
    !Number.isSafeInteger(rawSubject.binding_revision) ||
    rawSubject.binding_revision < 0
  ) {
    throw new LaunchError("launch_invalid", "Invalid bot_api panel launch subject");
  }

  const allowedRoutes = normalizeAllowedRoutes(undefined, expectations.allowedRoutes);
  if (
    (expectations.requestedRouteId !== undefined &&
      launchTarget.route_id !== expectations.requestedRouteId) ||
    (allowedRoutes !== null && !allowedRoutes.has(launchTarget.route_id))
  ) {
    throw new LaunchError("launch_route_invalid", "Panel launch route is not allowed");
  }

  const payload: PanelLaunchPayload = {
    profile: APP_LAUNCH_V2_PROFILE,
    issuer: p.issuer as string,
    audience: p.audience as string,
    purpose: "app_launch",
    operation: "session.create",
    app_id: p.app_id as string,
    app_version_id: p.app_version_id as string,
    protocol_version: 0,
    key_id: p.key_id as string,
    issued_at: p.issued_at as string,
    expires_at: p.expires_at as string,
    launch: launchTarget,
    surface: "panel",
    embed,
    subject: {
      kind: "bot_api",
      bot_id: rawSubject.bot_id,
      user_id: rawSubject.user_id,
      binding_revision: rawSubject.binding_revision,
    },
  };

  return {
    wire: verified.wire as AtumLaunchV2Wire,
    payload,
    payloadUtf8: verified.payloadUtf8,
    payloadSha256: verified.payloadSha256,
    keyId: verified.wire.key_id,
  };
}

export type PanelBindingResolution<TAccount = unknown> =
  | {
      readonly ok: true;
      readonly accountId: string;
      readonly bindingRevision: number;
      readonly account?: TAccount | undefined;
    }
  | {
      readonly ok: false;
      readonly failureClass: "not_linked" | "unlinked";
    };

export type PanelSessionReservation<TSession = unknown> =
  | {
      readonly outcome: "reserved";
      readonly sessionId: string;
      readonly session?: TSession | undefined;
    }
  | {
      readonly outcome: "replayed";
    };

export interface PanelLaunchBotClient {
  redeemLaunch: ReturnType<typeof createAtumBotClient>["redeemLaunch"];
  authorizeLaunch: ReturnType<typeof createAtumBotClient>["authorizeLaunch"];
}

export interface RedeemAndAuthorizePanelLaunchOptions<TAccount = unknown, TSession = unknown> {
  readonly code: string;
  readonly issuer: string;
  readonly audience: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly botId: string;
  readonly publicKeys: Ed25519KeyRing;
  /** Either provide an existing `createAtumBotClient` instance or `botToken` (+ optional `apiBase`). */
  readonly botClient?: PanelLaunchBotClient | undefined;
  readonly botToken?: string | undefined;
  /** Canonical HTTPS Bot API origin. Defaults to https://api.atumplatform.com. */
  readonly apiBase?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly requestedRouteId?: string | undefined;
  readonly allowedRoutes?: ReadonlySet<string> | readonly string[] | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly maxAttempts?: number | undefined;
  readonly deadlineMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /**
   * Look up and validate the local bot binding for `subject.user_id` and
   * `subject.binding_revision` (note: `bindingRevision === 0` is compatible with
   * initial pre-report bindings; use `bindingRevisionMatches`).
   */
  readonly resolveBinding: (context: {
    readonly userId: number;
    readonly bindingRevision: number;
    readonly botId: string;
    readonly launchId: string;
    readonly routeId: string;
    readonly payload: PanelLaunchPayload;
  }) => Promise<PanelBindingResolution<TAccount>>;
  /**
   * Atomically record replay protection for `launchId` / `code` and reserve a
   * non-usable provisional session BEFORE calling `authorizeLaunch`.
   */
  readonly reserveSession: (context: {
    readonly launchId: string;
    readonly code: string;
    readonly accountId: string;
    readonly bindingRevision: number;
    readonly routeId: string;
    readonly verified: VerifiedPanelLaunch;
    readonly account?: TAccount | undefined;
  }) => Promise<PanelSessionReservation<TSession>>;
  /**
   * Activate the provisional session AFTER `authorizeLaunch` returns `true`.
   * Must return `false` if the binding or session was revoked concurrently.
   */
  readonly activateSession: (context: {
    readonly launchId: string;
    readonly sessionId: string;
    readonly accountId: string;
    readonly bindingRevision: number;
    readonly verified: VerifiedPanelLaunch;
    readonly session?: TSession | undefined;
  }) => Promise<boolean>;
  /**
   * Revoke the provisional session whenever `authorizeLaunch` returns `false`,
   * fails, or `activateSession` refuses activation.
   */
  readonly revokeSession: (context: {
    readonly launchId: string;
    readonly sessionId: string;
    readonly accountId: string;
    readonly reason: "authorize_refused" | "authorize_failed" | "activate_failed";
  }) => Promise<void>;
}

export type RedeemAndAuthorizePanelLaunchResult<TAccount = unknown, TSession = unknown> =
  | {
      readonly ok: true;
      readonly verified: VerifiedPanelLaunch;
      readonly routeId: string;
      readonly accountId: string;
      readonly bindingRevision: number;
      readonly sessionId: string;
      readonly account?: TAccount | undefined;
      readonly session?: TSession | undefined;
    }
  | {
      readonly ok: false;
      readonly failureClass: LaunchFailureClass;
      readonly status: number;
      readonly retryable: boolean;
      readonly detail?: string | undefined;
    };

/**
 * Full 6-step Panel Launch v2 orchestration:
 *   1. `POST /bot<token>/redeemLaunch` (with bounded 503 pending retries)
 *   2. `verifyPanelLaunchEnvelope` (Ed25519 verify before JSON parse)
 *   3. Local binding resolution (`binding_revision === 0` compatible)
 *   4. Provisional session reservation + replay guard
 *   5. `POST /bot<token>/authorizeLaunch`
 *   6. Activate on `true`, or revoke provisional session on `false` / error
 */
export async function redeemAndAuthorizePanelLaunch<TAccount = unknown, TSession = unknown>(
  options: RedeemAndAuthorizePanelLaunchOptions<TAccount, TSession>,
): Promise<RedeemAndAuthorizePanelLaunchResult<TAccount, TSession>> {
  if (!LAUNCH_CODE_PATTERN.test(options.code)) {
    return {
      ok: false,
      failureClass: "launch_invalid",
      status: LAUNCH_FAILURE_STATUS.launch_invalid,
      retryable: false,
      detail: "Malformed launch code",
    };
  }
  if (
    !isCanonicalAtumOrigin(options.issuer) ||
    !isCanonicalAtumOrigin(options.audience) ||
    !isUuid(options.appId) ||
    !isUuid(options.appVersionId) ||
    !isUuid(options.botId) ||
    options.publicKeys.size === 0
  ) {
    return {
      ok: false,
      failureClass: "launch_not_configured",
      status: LAUNCH_FAILURE_STATUS.launch_not_configured,
      retryable: false,
      detail: "Incomplete panel launch configuration",
    };
  }

  let client: PanelLaunchBotClient;
  if (options.botClient) {
    client = options.botClient;
  } else if (options.botToken) {
    if (options.apiBase !== undefined && !isCanonicalAtumOrigin(options.apiBase)) {
      return {
        ok: false,
        failureClass: "launch_not_configured",
        status: LAUNCH_FAILURE_STATUS.launch_not_configured,
        retryable: false,
        detail: "Invalid Bot API origin",
      };
    }
    client = createAtumBotClient({
      token: options.botToken,
      ...(options.apiBase ? { apiBase: options.apiBase } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } else {
    return {
      ok: false,
      failureClass: "launch_not_configured",
      status: LAUNCH_FAILURE_STATUS.launch_not_configured,
      retryable: false,
      detail: "Missing botClient or botToken",
    };
  }

  const nowFn = options.now ?? (() => new Date());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = Math.max(1, Math.min(6, options.maxAttempts ?? 4));
  const deadline = nowFn().getTime() + (options.deadlineMs ?? 10_000);
  const idempotencyKey = options.idempotencyKey ?? randomUUID();

  let wire: AtumLaunchV2Wire | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remaining = deadline - nowFn().getTime();
    if (remaining <= 0) break;

    let redeemed: Awaited<ReturnType<PanelLaunchBotClient["redeemLaunch"]>>;
    try {
      redeemed = await client.redeemLaunch(
        {
          code: options.code,
          idempotency_key: idempotencyKey,
          app_version_id: options.appVersionId,
          audience: options.audience,
          ...(options.requestedRouteId !== undefined
            ? { route_id: options.requestedRouteId }
            : {}),
        },
        { timeoutMs: Math.min(5_000, remaining) },
      );
    } catch {
      return {
        ok: false,
        failureClass: "temporarily_unavailable",
        status: LAUNCH_FAILURE_STATUS.temporarily_unavailable,
        retryable: true,
      };
    }

    if (redeemed.status === "accepted") {
      if (redeemed.value.outcome === "invalid") {
        return {
          ok: false,
          failureClass: "launch_invalid",
          status: LAUNCH_FAILURE_STATUS.launch_invalid,
          retryable: false,
        };
      }
      wire = redeemed.value.wire;
      break;
    }

    if (redeemed.status === "pending" && redeemed.code === 503) {
      if (attempt < maxAttempts) {
        const waitMs = Math.min(
          Math.max(100, (redeemed.retryAfterSeconds ?? 1) * 1_000),
          Math.max(0, deadline - nowFn().getTime()),
        );
        if (waitMs > 0) {
          await sleep(waitMs);
          continue;
        }
      }
      return {
        ok: false,
        failureClass: "temporarily_unavailable",
        status: LAUNCH_FAILURE_STATUS.temporarily_unavailable,
        retryable: true,
      };
    }

    if (redeemed.status === "rejected" && redeemed.code === 401) {
      return {
        ok: false,
        failureClass: "app_credential_invalid",
        status: LAUNCH_FAILURE_STATUS.app_credential_invalid,
        retryable: true,
      };
    }

    return {
      ok: false,
      failureClass: "temporarily_unavailable",
      status: LAUNCH_FAILURE_STATUS.temporarily_unavailable,
      retryable: true,
    };
  }

  if (!wire) {
    return {
      ok: false,
      failureClass: "temporarily_unavailable",
      status: LAUNCH_FAILURE_STATUS.temporarily_unavailable,
      retryable: true,
    };
  }

  let verified: VerifiedPanelLaunch;
  try {
    verified = verifyPanelLaunchEnvelope(wire, {
      issuer: options.issuer,
      audience: options.audience,
      appId: options.appId,
      appVersionId: options.appVersionId,
      botId: options.botId,
      publicKeys: options.publicKeys,
      requestedRouteId: options.requestedRouteId,
      allowedRoutes: options.allowedRoutes,
      now: nowFn(),
    });
  } catch (error) {
    const failureClass =
      error instanceof LaunchError ? error.failureClass : "launch_invalid";
    return {
      ok: false,
      failureClass,
      status: LAUNCH_FAILURE_STATUS[failureClass],
      retryable: false,
      detail: error instanceof Error ? error.message : undefined,
    };
  }

  const { launch, subject } = verified.payload;

  const binding = await options.resolveBinding({
    userId: subject.user_id,
    bindingRevision: subject.binding_revision,
    botId: subject.bot_id,
    launchId: launch.launch_id,
    routeId: launch.route_id,
    payload: verified.payload,
  });

  if (!binding.ok) {
    return {
      ok: false,
      failureClass: binding.failureClass,
      status: LAUNCH_FAILURE_STATUS[binding.failureClass],
      retryable: false,
    };
  }

  if (!bindingRevisionMatches(binding.bindingRevision, subject.binding_revision)) {
    return {
      ok: false,
      failureClass: "unlinked",
      status: LAUNCH_FAILURE_STATUS.unlinked,
      retryable: false,
    };
  }

  const reservation = await options.reserveSession({
    launchId: launch.launch_id,
    code: options.code,
    accountId: binding.accountId,
    bindingRevision: binding.bindingRevision,
    routeId: launch.route_id,
    verified,
    ...(binding.account !== undefined ? { account: binding.account } : {}),
  });

  if (reservation.outcome === "replayed") {
    return {
      ok: false,
      failureClass: "launch_replayed",
      status: LAUNCH_FAILURE_STATUS.launch_replayed,
      retryable: false,
    };
  }

  let authorized = false;
  let authorizeFailed = false;
  try {
    const authRes = await client.authorizeLaunch(launch.launch_id);
    authorized = authRes.status === "accepted" && authRes.value === true;
    authorizeFailed = authRes.status !== "accepted";
  } catch {
    authorized = false;
    authorizeFailed = true;
  }

  if (!authorized) {
    await options.revokeSession({
      launchId: launch.launch_id,
      sessionId: reservation.sessionId,
      accountId: binding.accountId,
      reason: authorizeFailed ? "authorize_failed" : "authorize_refused",
    });
    const failureClass: LaunchFailureClass = authorizeFailed
      ? "temporarily_unavailable"
      : "launch_not_authorized";
    return {
      ok: false,
      failureClass,
      status: LAUNCH_FAILURE_STATUS[failureClass],
      retryable: authorizeFailed,
    };
  }

  let activated = false;
  try {
    activated = await options.activateSession({
      launchId: launch.launch_id,
      sessionId: reservation.sessionId,
      accountId: binding.accountId,
      bindingRevision: binding.bindingRevision,
      verified,
      ...(reservation.session !== undefined ? { session: reservation.session } : {}),
    });
  } catch {
    activated = false;
  }

  if (!activated) {
    await options.revokeSession({
      launchId: launch.launch_id,
      sessionId: reservation.sessionId,
      accountId: binding.accountId,
      reason: "activate_failed",
    });
    return {
      ok: false,
      failureClass: "unlinked",
      status: LAUNCH_FAILURE_STATUS.unlinked,
      retryable: false,
    };
  }

  return {
    ok: true,
    verified,
    routeId: launch.route_id,
    accountId: binding.accountId,
    bindingRevision: binding.bindingRevision,
    sessionId: reservation.sessionId,
    ...(binding.account !== undefined ? { account: binding.account } : {}),
    ...(reservation.session !== undefined ? { session: reservation.session } : {}),
  };
}

function escapeLaunchHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );
}

const DEFAULT_FAILURE_COPY: Readonly<
  Record<LaunchFailureClass, { readonly title: string; readonly body: string }>
> = Object.freeze({
  launch_disabled: {
    title: "Launch unavailable",
    body: "Direct launch from Atum is currently disabled. Please return to Atum and try again later.",
  },
  launch_not_configured: {
    title: "Service not configured",
    body: "The Atum launch connection is not configured yet. Please try again later.",
  },
  launch_invalid: {
    title: "Invalid or expired launch link",
    body: "This launch link is invalid or has expired. Return to Atum and open the app again.",
  },
  launch_replayed: {
    title: "Launch link already used",
    body: "Each launch link can only be used once. Return to Atum to start a new session.",
  },
  launch_unsupported: {
    title: "Account linking required",
    body: "Link your account inside Atum before opening this surface.",
  },
  launch_route_invalid: {
    title: "Unsupported destination",
    body: "The requested destination is not available for this launch.",
  },
  not_linked: {
    title: "Account not linked",
    body: "Your Atum account is not linked yet. Connect your account in Atum and reopen this page.",
  },
  unlinked: {
    title: "Account link changed",
    body: "Your account link was updated or disconnected. Reconnect in Atum to continue.",
  },
  launch_not_authorized: {
    title: "Session could not be authorized",
    body: "Atum did not confirm this launch session. Return to Atum and open the app again.",
  },
  app_credential_invalid: {
    title: "Connection interrupted",
    body: "The app could not verify its platform credential right now. Please try again shortly.",
  },
  app_version_incompatible: {
    title: "App update in progress",
    body: "This app version is being updated. Please return to Atum and try again shortly.",
  },
  temporarily_unavailable: {
    title: "Temporarily unavailable",
    body: "The service is temporarily unavailable. Return to Atum and try again shortly.",
  },
});

export interface BuildLaunchFailureHtmlOptions {
  readonly appName?: string | undefined;
  readonly lang?: string | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
}

/**
 * Build a generic chromeless HTML refusal page carrying `atum-launch-error: <class>`
 * and `data-atum-launch-error="<class>"`. Never redirects to `/login`.
 */
export function buildLaunchFailureHtml(
  failureClass: LaunchFailureClass,
  options: BuildLaunchFailureHtmlOptions = {},
): {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly html: string;
} {
  const defaults = DEFAULT_FAILURE_COPY[failureClass];
  const appName = options.appName ?? "App";
  const lang = options.lang ?? "en";
  const title = options.title ?? defaults.title;
  const body = options.body ?? defaults.body;

  const html = `<!doctype html>
<html lang="${escapeLaunchHtml(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeLaunchHtml(appName)}</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f7f5f0;color:#1b1a17;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  main{max-width:520px;margin:24px;padding:32px;border:1px solid rgba(27,26,23,.12);border-radius:16px;background:#fff}
  h1{margin:0 0 12px;font-size:20px;font-weight:600}
  p{margin:0;font-size:15px;line-height:1.6;color:#57534e}
</style></head>
<body><main data-atum-launch-error="${escapeLaunchHtml(failureClass)}"><h1>${escapeLaunchHtml(title)}</h1><p>${escapeLaunchHtml(body)}</p></main></body></html>`;

  return {
    status: LAUNCH_FAILURE_STATUS[failureClass],
    headers: {
      ...LAUNCH_FAILURE_SECURITY_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "atum-launch-error": failureClass,
    },
    html,
  };
}

export function buildLaunchFailureResponse(
  failureClass: LaunchFailureClass,
  options: BuildLaunchFailureHtmlOptions = {},
): Response {
  const rendered = buildLaunchFailureHtml(failureClass, options);
  return new Response(rendered.html, {
    status: rendered.status,
    headers: rendered.headers,
  });
}
