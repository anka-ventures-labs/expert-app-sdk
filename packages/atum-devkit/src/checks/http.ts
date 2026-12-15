import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import {
  OUTBOUND_MESSAGING_METHODS,
  OUTBOUND_REPLY_METHODS,
  type MockAtumPlatform,
  type RecordedBotApiCall,
} from "../mock-atum.js";
import {
  buildSameOriginUrl,
  guardedFetch,
  isExplicitLoopbackHost,
  type GuardedFetchOptions,
  type GuardedFetchResponse,
} from "../net/guarded-fetch.js";
import { NEEDS_PROTOCOL_020_REASON, type ResolvedProtocolInfo } from "../protocol.js";
import type { CorrelatedMockInteractions } from "../report.js";
import {
  collectVisibleText,
  decodeHtmlEntities,
  findFirstBaseHref,
  parseHtmlDocument,
  walkHtmlElements,
} from "./html.js";
import type {
  CheckResult,
  ParsedInventoryRoute,
  ParsedLaunchDecl,
  ParsedManageDecl,
  ParsedRouteDecl,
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
  readonly primaryAccountId: string;
  readonly primaryDisplayLabel: string;
  readonly primaryProtectedMarker: string;
  readonly secondaryUserId: number;
  readonly secondaryBindingRevision: number;
  readonly secondaryPairwiseSubject: string;
  readonly secondaryAccountId: string;
  readonly secondaryDisplayLabel: string;
  readonly secondaryProtectedMarker: string;
  readonly sessionTtlMs: number;
}

export interface HttpChecksOptions {
  readonly appBaseUrl: string;
  readonly webhookSecret: string;
  readonly lifecycleBearer?: string | undefined;
  readonly legacyLifecycle?: boolean | undefined;
  readonly lifecyclePath?: string | null | undefined;
  readonly endpointProfile?: "account_linking" | "chat_only" | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly surface: ParsedSurfaceDecl | null;
  readonly launch: ParsedLaunchDecl | null;
  readonly manage: ParsedManageDecl | null;
  readonly inventoryRoutes?: readonly ParsedInventoryRoute[] | undefined;
  readonly protocol: ResolvedProtocolInfo;
  readonly mock: MockAtumPlatform;
  readonly context: HttpChecksContext;
}

function appProbeFetch(
  options: Pick<HttpChecksOptions, "appBaseUrl" | "allowLoopbackHttp">,
  pathOrUrl: string,
  init: Omit<GuardedFetchOptions, "allowLoopbackHttp" | "expectedOrigin"> = {},
): Promise<GuardedFetchResponse> {
  const baseUrl = new URL(options.appBaseUrl);
  const allowLoopback =
    options.allowLoopbackHttp ?? isExplicitLoopbackHost(baseUrl.hostname);
  const targetUrl = pathOrUrl.startsWith("/")
    ? buildSameOriginUrl(baseUrl.origin, pathOrUrl)
    : new URL(pathOrUrl);
  return guardedFetch(targetUrl, {
    ...init,
    allowLoopbackHttp: allowLoopback,
    expectedOrigin: baseUrl.origin,
  });
}

export interface HttpChecksRunResult {
  readonly checks: readonly CheckResult[];
  readonly mockInteractions: CorrelatedMockInteractions;
  /** True when the app registered a `chip_refresh` subscription, which is when H9 runs and is reported. */
  readonly chipRefreshSubscribed: boolean;
}

interface LinkLeak {
  readonly routeId: string;
  readonly path: string;
  readonly state: "unauthenticated" | "authenticated";
  readonly attribute: string;
  readonly target: string;
  readonly reason: string;
}

export interface ParsedSetCookie {
  readonly raw: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly explicitPath: string | null;
  readonly domain: string | null;
  readonly hasDomainAttr: boolean;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: string | null;
  readonly maxAge: number | null;
  readonly expiresMs: number | null;
}

interface CapturedSession {
  readonly cookieHeader: string;
  readonly cookies: readonly ParsedSetCookie[];
  readonly html: string;
  readonly mintedAt: number;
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

/**
 * RFC 6265 §5.1.4 default-path algorithm derived from the request URI path.
 * E.g. "/atum/launch/panel" -> "/atum/launch", "/atum/launch" -> "/atum", "/launch" -> "/", "/" -> "/".
 */
export function computeDefaultCookiePath(requestPath: string): string {
  if (!requestPath || !requestPath.startsWith("/")) return "/";
  const lastSlash = requestPath.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return requestPath.slice(0, lastSlash);
}

/** RFC 6265 §5.1.4 path-match algorithm. */
export function rfc6265PathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (requestPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (requestPath[cookiePath.length] === "/") return true;
  }
  return false;
}

function cookiePrefixViolation(c: ParsedSetCookie, isHttpsOrigin: boolean): string | null {
  const lower = c.name.toLowerCase();
  if (lower.startsWith("__host-")) {
    if (!c.secure || !isHttpsOrigin) {
      return `__Host- cookie ${c.name} requires Secure on an HTTPS origin`;
    }
    if (c.hasDomainAttr || c.domain !== null) {
      return `__Host- cookie ${c.name} must not set a Domain attribute`;
    }
    if (c.explicitPath !== "/") {
      return `__Host- cookie ${c.name} must explicitly set Path=/`;
    }
  } else if (lower.startsWith("__secure-")) {
    if (!c.secure || !isHttpsOrigin) {
      return `__Secure- cookie ${c.name} requires Secure on an HTTPS origin`;
    }
  }
  return null;
}

export function parseSetCookie(raw: string, requestPath = "/"): ParsedSetCookie | null {
  const parts = raw.split(";").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0]!;
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  let explicitPath: string | null = null;
  let domain: string | null = null;
  let hasDomainAttr = false;
  let httpOnly = false;
  let secure = false;
  let sameSite: string | null = null;
  let maxAge: number | null = null;
  let expiresMs: number | null = null;

  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    const attrEq = part.indexOf("=");
    const attrName = (attrEq >= 0 ? part.slice(0, attrEq) : part).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? part.slice(attrEq + 1).trim() : "";
    if (attrName === "httponly") httpOnly = true;
    else if (attrName === "secure") secure = true;
    else if (attrName === "path" && attrVal.startsWith("/")) explicitPath = attrVal;
    else if (attrName === "domain") {
      hasDomainAttr = true;
      const cleaned = attrVal.replace(/^\./u, "").toLowerCase();
      if (cleaned) domain = cleaned;
    } else if (attrName === "samesite" && attrVal) sameSite = attrVal.toLowerCase();
    else if (attrName === "max-age" && /^-?[0-9]+$/u.test(attrVal)) maxAge = Number.parseInt(attrVal, 10);
    else if (attrName === "expires" && attrVal) {
      const parsed = Date.parse(attrVal);
      if (Number.isFinite(parsed)) expiresMs = parsed;
    }
  }

  const path = explicitPath ?? computeDefaultCookiePath(requestPath);
  return {
    raw,
    name,
    value,
    path,
    explicitPath,
    domain,
    hasDomainAttr,
    httpOnly,
    secure,
    sameSite,
    maxAge,
    expiresMs,
  };
}

function applySetCookieMutations(
  cookies: readonly ParsedSetCookie[],
  declaredOrigin: string,
  nowMs = Date.now(),
): ParsedSetCookie[] {
  const originHost = new URL(declaredOrigin).hostname.toLowerCase();
  const isHttpsOrigin = declaredOrigin.startsWith("https://");
  const jar = new Map<string, ParsedSetCookie>();

  for (const c of cookies) {
    if (c.secure && !isHttpsOrigin) continue;
    if (c.sameSite === "none" && !c.secure) continue;
    if (cookiePrefixViolation(c, isHttpsOrigin) !== null) continue;
    if (c.domain !== null && originHost !== c.domain && !originHost.endsWith(`.${c.domain}`)) {
      continue;
    }
    const key = `${c.name}\0${c.domain ?? originHost}\0${c.path}`;
    const isDeletion =
      (c.maxAge !== null && c.maxAge <= 0) ||
      (c.expiresMs !== null && c.expiresMs <= nowMs);
    if (isDeletion) {
      jar.delete(key);
    } else {
      jar.set(key, c);
    }
  }
  return [...jar.values()];
}

/**
 * Browser-equivalent cookie policy filter for an HTTPS Atum app origin (`declaredOrigin`).
 * Applies Set-Cookie mutations in response order to a cookie jar (so later deletions clear
 * earlier cookies with the same tuple), enforcing RFC 6265 default-path, path-match,
 * expiry/max-age, domain-match, SameSite=None+Secure, and `__Host-` / `__Secure-` prefixes.
 */
export function buildBrowserCookieHeader(
  cookies: readonly ParsedSetCookie[],
  declaredOrigin: string,
  routePath: string,
  nowMs = Date.now(),
): string | undefined {
  const surviving = applySetCookieMutations(cookies, declaredOrigin, nowMs);
  const eligible: string[] = [];
  for (const c of surviving) {
    if (!rfc6265PathMatches(routePath, c.path)) continue;
    eligible.push(`${c.name}=${c.value}`);
  }
  return eligible.length > 0 ? eligible.join("; ") : undefined;
}

export function validateSessionCookieSecurity(
  cookies: readonly ParsedSetCookie[],
  declaredOrigin: string,
  routePath: string,
  nowMs = Date.now(),
): string[] {
  const issues: string[] = [];
  if (cookies.length === 0) {
    issues.push("no Set-Cookie header emitted");
    return issues;
  }
  const originHost = new URL(declaredOrigin).hostname.toLowerCase();
  const isHttpsOrigin = declaredOrigin.startsWith("https://");

  // Track raw response-ordered cookie jar (without dropping prefix/attribute violators) so we
  // still report specific Domain/Path/Secure/HttpOnly/SameSite diagnostics on surviving cookies,
  // while rejecting any cookie cleared by a later Max-Age<=0 / expired Set-Cookie in the same response.
  const rawJar = new Map<string, ParsedSetCookie>();
  for (const c of cookies) {
    const key = `${c.name}\0${c.domain ?? originHost}\0${c.path}`;
    const isDeletion =
      (c.maxAge !== null && c.maxAge <= 0) ||
      (c.expiresMs !== null && c.expiresMs <= nowMs);
    if (isDeletion) {
      rawJar.delete(key);
    } else {
      rawJar.set(key, c);
    }
  }
  const surviving = [...rawJar.values()];
  if (surviving.length === 0) {
    issues.push("Set-Cookie response cleared or expired all session cookies before browser use");
    return issues;
  }
  for (const c of surviving) {
    const prefixError = cookiePrefixViolation(c, isHttpsOrigin);
    if (prefixError) {
      issues.push(prefixError);
    }
    if (!c.httpOnly) {
      issues.push(`session cookie ${c.name} is missing HttpOnly`);
    }
    if (isHttpsOrigin && !c.secure) {
      issues.push(`session cookie ${c.name} is missing Secure for HTTPS origin ${declaredOrigin}`);
    }
    if (!c.sameSite || !["lax", "strict", "none"].includes(c.sameSite)) {
      issues.push(`session cookie ${c.name} is missing SameSite attribute`);
    }
    if (c.sameSite === "none" && !c.secure) {
      issues.push(`session cookie ${c.name} sets SameSite=None without Secure`);
    }
    if (c.domain !== null && originHost !== c.domain && !originHost.endsWith(`.${c.domain}`)) {
      issues.push(`session cookie ${c.name} sets off-origin Domain=${c.domain}`);
    }
    if (!rfc6265PathMatches(routePath, c.path)) {
      issues.push(`session cookie ${c.name} Path=${c.path} does not cover route ${routePath}`);
    }
  }
  return issues;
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

function isCommercePathname(pathname: string, protocol: ResolvedProtocolInfo): boolean {
  if (protocol.api.hasIosCommerceSegment?.(pathname)) return true;
  const commerceIds = protocol.api.IOS_COMMERCE_ROUTE_IDS;
  if (commerceIds) {
    const segments = pathname
      .split("/")
      .map((s) => decodeURIComponent(s).trim().toLowerCase())
      .filter(Boolean);
    for (const seg of segments) {
      if (commerceIds.has(seg) || protocol.api.isIosCommerceRoute?.(seg)) {
        return true;
      }
    }
  }
  return false;
}

function checkResolvedUrlLeak(params: {
  rawTarget: string;
  baseUrl: URL;
  declaredOrigin: string;
  appBaseUrl: string;
  routeId: string;
  routePath: string;
  state: "unauthenticated" | "authenticated";
  attribute: string;
  protocol: ResolvedProtocolInfo;
}): LinkLeak | null {
  const raw = params.rawTarget.trim();
  if (!raw || raw.startsWith("#")) return null;

  if (/^(?:javascript|vbscript|data):/iu.test(raw)) {
    return {
      routeId: params.routeId,
      path: params.routePath,
      state: params.state,
      attribute: params.attribute,
      target: raw,
      reason: "disallowed_scheme",
    };
  }

  let resolved: URL;
  try {
    resolved = new URL(raw, params.baseUrl);
  } catch {
    return {
      routeId: params.routeId,
      path: params.routePath,
      state: params.state,
      attribute: params.attribute,
      target: raw,
      reason: "unparseable_url",
    };
  }

  // Normalize loopback origin back to declaredOrigin ONLY for Location headers emitted by loopback server.
  const appOrigin = new URL(params.appBaseUrl).origin;
  const effectiveOrigin =
    params.attribute === "Location" && resolved.origin === appOrigin
      ? params.declaredOrigin
      : resolved.origin;
  const effectiveProtocol =
    params.attribute === "Location" && resolved.origin === appOrigin ? "https:" : resolved.protocol;

  if (effectiveProtocol !== "https:" || effectiveOrigin !== params.declaredOrigin) {
    return {
      routeId: params.routeId,
      path: params.routePath,
      state: params.state,
      attribute: params.attribute,
      target: raw,
      reason: `off_origin_target (resolved ${resolved.origin}, expected ${params.declaredOrigin})`,
    };
  }

  if (isCommercePathname(resolved.pathname, params.protocol)) {
    return {
      routeId: params.routeId,
      path: params.routePath,
      state: params.state,
      attribute: params.attribute,
      target: raw,
      reason: `ios_commerce_link (${resolved.pathname})`,
    };
  }

  return null;
}

export function scanHtmlForLeaks(
  html: string,
  routeId: string,
  routePath: string,
  state: "unauthenticated" | "authenticated",
  declaredOrigin: string,
  appBaseUrl: string,
  protocol: ResolvedProtocolInfo,
): LinkLeak[] {
  const leaks: LinkLeak[] = [];
  const doc = parseHtmlDocument(html);
  let baseUrl = new URL(routePath, declaredOrigin);

  // 1. Resolve the FIRST <base href="..."> element in document order (HTML5 §4.2.3; never the last!).
  const firstBaseHref = findFirstBaseHref(doc);
  if (firstBaseHref) {
    const baseLeak = checkResolvedUrlLeak({
      rawTarget: firstBaseHref,
      baseUrl,
      declaredOrigin,
      appBaseUrl,
      routeId,
      routePath,
      state,
      attribute: "base[href]",
      protocol,
    });
    if (baseLeak) {
      leaks.push(baseLeak);
    }
    try {
      baseUrl = new URL(firstBaseHref, baseUrl);
    } catch {
      // Unparseable base already flagged above.
    }
  }

  // 2. Walk the HTML5 DOM tree for URL-bearing attributes, <meta refresh>, and inline <script> blocks.
  const urlAttributes = ["href", "action", "src", "formaction", "data", "poster", "cite"] as const;
  walkHtmlElements(
    doc,
    (el) => {
      if (el.tagName === "base") return;

      for (const attr of urlAttributes) {
        const value = el.attrs.get(attr);
        if (value === undefined || value === "") continue;
        const leak = checkResolvedUrlLeak({
          rawTarget: value,
          baseUrl,
          declaredOrigin,
          appBaseUrl,
          routeId,
          routePath,
          state,
          attribute: `${el.tagName}[${attr}]`,
          protocol,
        });
        if (leak) leaks.push(leak);
      }

      const srcset = el.attrs.get("srcset");
      if (srcset) {
        for (const candidate of srcset.split(",")) {
          const urlPart = candidate.trim().split(/\s+/u)[0] ?? "";
          if (!urlPart) continue;
          const leak = checkResolvedUrlLeak({
            rawTarget: urlPart,
            baseUrl,
            declaredOrigin,
            appBaseUrl,
            routeId,
            routePath,
            state,
            attribute: `${el.tagName}[srcset]`,
            protocol,
          });
          if (leak) leaks.push(leak);
        }
      }

      // <meta http-equiv="refresh" content="0; url=..."> in ANY attribute order.
      if (el.tagName === "meta" && el.attrs.get("http-equiv")?.toLowerCase() === "refresh") {
        const content = el.attrs.get("content") ?? "";
        const urlMatch = /(?:^|;)\s*url\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/iu.exec(content);
        const target = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? "").trim();
        if (target) {
          const leak = checkResolvedUrlLeak({
            rawTarget: target,
            baseUrl,
            declaredOrigin,
            appBaseUrl,
            routeId,
            routePath,
            state,
            attribute: "meta[refresh]",
            protocol,
          });
          if (leak) leaks.push(leak);
        }
      }

      // Inline <script> blocks parsed via HTML5 script rawtext state.
      if (el.tagName === "script") {
        const scriptBody = el.children
          .filter((child) => child.kind === "text")
          .map((child) => child.data)
          .join("")
          .trim();
        if (!scriptBody) return;

        const literalRe = /(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)/gu;
        for (const litMatch of scriptBody.matchAll(literalRe)) {
          const rawLit = (litMatch[1] ?? litMatch[2] ?? litMatch[3] ?? "").trim();
          if (!rawLit) continue;

          if (/^(?:https?:\/\/|\/\/|javascript:|vbscript:)/iu.test(rawLit)) {
            const leak = checkResolvedUrlLeak({
              rawTarget: rawLit,
              baseUrl,
              declaredOrigin,
              appBaseUrl,
              routeId,
              routePath,
              state,
              attribute: "inline-script",
              protocol,
            });
            if (leak) leaks.push(leak);
            continue;
          }

          if (
            rawLit.startsWith("/") ||
            rawLit.startsWith("./") ||
            rawLit.startsWith("../") ||
            isCommercePathname(`/${rawLit.replace(/^\/+/u, "")}`, protocol)
          ) {
            const leak = checkResolvedUrlLeak({
              rawTarget: rawLit,
              baseUrl,
              declaredOrigin,
              appBaseUrl,
              routeId,
              routePath,
              state,
              attribute: "inline-script",
              protocol,
            });
            if (leak) leaks.push(leak);
          }
        }
      }
    },
    { skipTemplate: true },
  );

  return leaks;
}

const NOTICE_CONTAINER_TAGS = new Set([
  "p",
  "div",
  "aside",
  "section",
  "header",
  "footer",
  "span",
  "main",
  "article",
  "blockquote",
  "strong",
  "em",
  "small",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

export function hasAnchoredVisibleRestrictionNotice(html: string): boolean {
  const doc = parseHtmlDocument(html);
  let found = false;

  walkHtmlElements(
    doc,
    (el) => {
      if (found) return false;
      if (!NOTICE_CONTAINER_TAGS.has(el.tagName)) return undefined;

      const hasExplicitNoticeAttr =
        el.attrs.get("data-atum-restriction-notice")?.toLowerCase() === "true" ||
        Boolean(el.attrs.get("data-atum-reader-restriction"));
      const hasNoticeRole = ["note", "status", "alert"].includes(
        el.attrs.get("role")?.toLowerCase() ?? "",
      );
      if (!hasExplicitNoticeAttr && !hasNoticeRole) return undefined;

      const visibleText = collectVisibleText(el);
      if (visibleText.length < 8) return undefined;

      const hasRestrictionCopy =
        /\b(?:read-only|purchases?\b[^.]{0,40}\b(?:unavailable|disabled|restricted)|commerce\b[^.]{0,40}\b(?:unavailable|disabled|restricted)|plan changes?\b[^.]{0,40}\bunavailable)\b/iu.test(
          visibleText,
        );
      if (hasRestrictionCopy) {
        found = true;
        return false;
      }
      return undefined;
    },
    { skipTemplate: true, skipHidden: true },
  );

  return found;
}

function extractProtectedTokensFromHtml(html: string): string[] {
  const tokens: string[] = [];
  const markerAttrRe = /data-atum-protected-marker\s*=\s*(?:"([^"]+)"|'([^']+)')/giu;
  for (const m of html.matchAll(markerAttrRe)) {
    const val = decodeHtmlEntities(m[1] ?? m[2] ?? "").trim();
    if (val.length >= 4) tokens.push(val);
  }
  return tokens;
}

async function performValidLaunch(
  options: HttpChecksOptions,
  params: {
    readonly routeId: string;
    readonly user: "primary" | "secondary";
    readonly linkEpoch?: number | undefined;
  },
): Promise<{
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly session?: CapturedSession | undefined;
  readonly correlatedRedeemCall?: RecordedBotApiCall | undefined;
  readonly correlatedAuthCall?: RecordedBotApiCall | undefined;
}> {
  if (!options.launch || !options.surface) {
    return { ok: false, error: "Missing surface or launch declaration" };
  }
  const route = options.surface.routes.find((r) => r.id === params.routeId);
  if (!route) {
    return { ok: false, error: `Route ${params.routeId} missing from surface.json` };
  }

  const isV2 = options.launch.profile === "atum.app-launch/2";
  const callsBefore = options.mock.calls.length;
  const userId = params.user === "primary" ? options.context.primaryUserId : options.context.secondaryUserId;
  const bindingRevision =
    params.user === "primary"
      ? options.context.primaryBindingRevision
      : options.context.secondaryBindingRevision;
  const pairwiseSubject =
    params.user === "primary"
      ? options.context.primaryPairwiseSubject
      : options.context.secondaryPairwiseSubject;
  const protectedMarker =
    params.user === "primary"
      ? options.context.primaryProtectedMarker
      : options.context.secondaryProtectedMarker;

  const issued = isV2
    ? options.mock.issueV2Launch({
        appId: options.context.appId,
        appVersionId: options.context.appVersionId,
        botId: options.context.botId,
        userId,
        bindingRevision,
        routeId: params.routeId,
        audience: options.surface.declared_origin,
      })
    : options.mock.issueV1Launch({
        appId: options.context.appId,
        appVersionId: options.context.appVersionId,
        pairwiseSubject,
        installationId: randomUUID(),
        linkEpoch: params.linkEpoch ?? 1,
        routeId: params.routeId,
        audience: options.surface.declared_origin,
      });

  const launchRes = await appProbeFetch(options, `${options.launch.path}?code=${issued.code}`);
  const rawSetCookies = getSetCookies(launchRes.headers);
  const parsedCookies = rawSetCookies
    .map((raw) => parseSetCookie(raw, options.launch!.path))
    .filter((c): c is ParsedSetCookie => c !== null);
  const recentCalls = options.mock.calls.slice(callsBefore);
  const redeemMethod = isV2 ? "redeemLaunch" : "v1.redeem";
  const authMethod = isV2 ? "authorizeLaunch" : "v1.session";

  // Correlate exact issued code, launch_id, and literal authorized: true!
  const redeemIdx = recentCalls.findIndex((c) => {
    if (c.method !== redeemMethod || c.status !== 200) return false;
    if (c.code !== issued.code || c.launchId !== issued.launchId) return false;
    if (isV2) {
      const resp = c.responseBody as {
        ok?: unknown;
        result?: { outcome?: unknown; wire?: { launch_id?: unknown } };
      };
      return (
        resp?.ok === true &&
        resp?.result?.outcome === "redeemed" &&
        resp?.result?.wire?.launch_id === issued.launchId
      );
    }
    const resp = c.responseBody as { launch_id?: unknown };
    return resp?.launch_id === issued.launchId;
  });

  const authIdx = recentCalls.findIndex((c) => {
    if (c.method !== authMethod || c.status !== 200) return false;
    if (c.launchId !== issued.launchId) return false;
    if (c.authorized !== true) return false;
    if (isV2) {
      const resp = c.responseBody as { ok?: unknown; result?: unknown };
      return resp?.ok === true && resp?.result === true;
    }
    const resp = c.responseBody as { profile?: unknown; authorized?: unknown };
    return resp?.profile === "atum.app-launch-session/1" && resp?.authorized === true;
  });

  if (redeemIdx < 0 || authIdx < 0 || redeemIdx >= authIdx) {
    return {
      ok: false,
      error: `Route ${params.routeId}: expected correlated ${redeemMethod}(code, launch_id) before ${authMethod}(launch_id -> literal true) (saw ${recentCalls.map((c) => `${c.method}[${c.status ?? "?"}]`).join(", ") || "none"})`,
    };
  }

  if (launchRes.status < 200 || launchRes.status >= 400) {
    return {
      ok: false,
      error: `Route ${params.routeId}: valid launch returned HTTP ${launchRes.status}`,
    };
  }

  const cookieIssues = validateSessionCookieSecurity(
    parsedCookies,
    options.surface.declared_origin,
    route.path,
  );
  if (cookieIssues.length > 0) {
    return {
      ok: false,
      error: `Route ${params.routeId}: ${cookieIssues[0]}`,
    };
  }

  const cookieHeader = buildBrowserCookieHeader(
    parsedCookies,
    options.surface.declared_origin,
    route.path,
  );
  if (!cookieHeader) {
    return {
      ok: false,
      error: `Route ${params.routeId}: session cookie would not be sent to ${route.path} under browser cookie policy`,
    };
  }

  if (launchRes.status >= 300 && launchRes.status < 400) {
    const location = launchRes.headers.get("location");
    if (location !== route.path && location !== `${options.surface.declared_origin}${route.path}`) {
      return {
        ok: false,
        error: `Route ${params.routeId}: launch redirected to ${JSON.stringify(location)} instead of ${route.path}`,
      };
    }
  }

  const mintedAt = Date.now();
  const pageRes = await appProbeFetch(options, route.path, {
    headers: { Cookie: cookieHeader },
  });
  const html = await pageRes.text();
  if (pageRes.status !== 200) {
    return {
      ok: false,
      error: `Route ${params.routeId} (${route.path}): authenticated visit returned HTTP ${pageRes.status}`,
    };
  }
  if (!html.includes(protectedMarker)) {
    return {
      ok: false,
      error: `Route ${params.routeId} (${route.path}): authenticated response did not render user session content`,
    };
  }

  return {
    ok: true,
    session: { cookieHeader, cookies: parsedCookies, html, mintedAt },
    correlatedRedeemCall: recentCalls[redeemIdx],
    correlatedAuthCall: recentCalls[authIdx],
  };
}

interface H1Output {
  readonly result: CheckResult;
  readonly sessionsByRoute: Map<string, CapturedSession>;
  readonly correlatedRedeems: number;
  readonly correlatedAuthorizes: number;
}

async function checkH1(options: HttpChecksOptions): Promise<H1Output> {
  const sessionsByRoute = new Map<string, CapturedSession>();
  if (!options.protocol.supportsL2) {
    return {
      result: unavailableCheck("H1", "valid signed launch per session route on declared profile"),
      sessionsByRoute,
      correlatedRedeems: 0,
      correlatedAuthorizes: 0,
    };
  }
  if (!options.launch || !options.surface) {
    return {
      result: { id: "H1", level: "L2", status: "fail", summary: "Cannot run H1 without valid surface.json and launch.json." },
      sessionsByRoute,
      correlatedRedeems: 0,
      correlatedAuthorizes: 0,
    };
  }

  const failures: string[] = [];
  let correlatedRedeems = 0;
  let correlatedAuthorizes = 0;

  for (const routeId of options.launch.session_route_ids) {
    const attempt = await performValidLaunch(options, { routeId, user: "primary" });
    if (!attempt.ok || !attempt.session) {
      failures.push(attempt.error ?? `Route ${routeId}: launch failed`);
      continue;
    }
    if (attempt.correlatedRedeemCall) correlatedRedeems += 1;
    if (attempt.correlatedAuthCall) correlatedAuthorizes += 1;
    sessionsByRoute.set(routeId, attempt.session);
  }

  if (failures.length > 0) {
    return {
      result: { id: "H1", level: "L2", status: "fail", summary: `Valid launch check failed: ${failures[0]}`, details: { failures } },
      sessionsByRoute,
      correlatedRedeems,
      correlatedAuthorizes,
    };
  }

  return {
    result: {
      id: "H1",
      level: "L2",
      status: "pass",
      summary: `Valid ${options.launch.profile} launch succeeded across all ${options.launch.session_route_ids.length} session route(s) with correlated redeem/authorize records and Secure HttpOnly cookies.`,
      details: { profile: options.launch.profile, routes: options.launch.session_route_ids },
    },
    sessionsByRoute,
    correlatedRedeems,
    correlatedAuthorizes,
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
  const sampleLinkedPayload = JSON.parse(
    Buffer.from(bySubject.linked.payload_base64url, "base64url").toString("utf8"),
  ) as { issuer: string; audience: string; app_id: string; app_version_id: string };
  const baseExpected = {
    issuer: sampleLinkedPayload.issuer,
    audience: sampleLinkedPayload.audience,
    appId: sampleLinkedPayload.app_id,
    appVersionId: sampleLinkedPayload.app_version_id,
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

type RefusalExpectation =
  | { readonly kind: "before_authorize" }
  | {
      readonly kind: "after_authorize";
      readonly launchId: string;
      readonly expectedStatus: number;
      readonly expectedAuthorized?: boolean | undefined;
    };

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
  const nonSessionRoute = options.surface.routes.find((r) => !r.requires_session);
  const failures: string[] = [];
  const executedProbes: string[] = [];
  const isV2 = options.launch.profile === "atum.app-launch/2";
  const authMethod = isV2 ? "authorizeLaunch" : "v1.session";

  async function assertRefused(
    label: string,
    query: string,
    expectation: RefusalExpectation,
  ): Promise<void> {
    executedProbes.push(label);
    const callsBefore = options.mock.calls.length;
    let res: GuardedFetchResponse;
    try {
      res = await appProbeFetch(options, `${launchPath}${query}`);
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

    if (expectation.kind === "before_authorize") {
      if (recentCalls.some((c) => c.method === "authorizeLaunch" || c.method === "v1.session")) {
        failures.push(
          `${label}: app called ${authMethod} even though envelope/binding should have been refused before reservation`,
        );
      }
    } else {
      const matchedAuth = recentCalls.find(
        (c) =>
          c.method === authMethod &&
          c.launchId === expectation.launchId &&
          c.status === expectation.expectedStatus &&
          (expectation.expectedAuthorized === undefined || c.authorized === expectation.expectedAuthorized),
      );
      if (!matchedAuth) {
        failures.push(
          `${label}: expected correlated ${authMethod}(launch_id=${expectation.launchId}) returning status=${expectation.expectedStatus}${expectation.expectedAuthorized !== undefined ? ` authorized=${String(expectation.expectedAuthorized)}` : ""} (saw ${recentCalls.map((c) => `${c.method}[${c.status ?? "?"}]`).join(", ") || "none"})`,
        );
      }
    }

    if (protectedRoute) {
      const cookieHeader = extractCookieHeader(cookies);
      const followUp = await appProbeFetch(options, protectedRoute.path, {
        headers: cookieHeader ? { Cookie: cookieHeader } : {},
      });
      const followBody = await followUp.text();
      if (
        followBody.includes(options.context.primaryProtectedMarker) ||
        /data-atum-protected-content=["']true["']/iu.test(followBody) ||
        (cookieHeader && followUp.status >= 200 && followUp.status < 300)
      ) {
        failures.push(
          `${label}: follow-up to ${protectedRoute.path} yielded usable session or protected data (HTTP ${followUp.status})`,
        );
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
    await assertRefused(probe.name, probe.query, { kind: "before_authorize" });
  }

  if (!options.protocol.supportsL2) {
    await assertRefused("s1_closed_valid_shape_code", `?code=${"A".repeat(43)}`, { kind: "before_authorize" });
    if (failures.length > 0) {
      return { id: "H2", level: "L1", status: "fail", summary: `H2 failed: ${failures[0]}`, details: { failures } };
    }
    return {
      id: "H2",
      level: "L1",
      status: "pass",
      summary: "All L1 missing/malformed launch probes refused cleanly.",
      details: { profile: options.launch.profile, executed_probes: executedProbes },
    };
  }

  // L2: 1. Replay all 38 mandatory negative vectors from app-launch-v1.json against the installed verifier
  failures.push(...replayAll38MandatoryNegativeVectors(options.protocol));

  const targetRouteId = options.launch.session_route_ids[0] ?? protectedRoute?.id;
  if (!targetRouteId) {
    return { id: "H2", level: "L2", status: "fail", summary: "No declared session route ID available for H2." };
  }
  const disallowedRouteId = nonSessionRoute?.id ?? "nonexistent-route";
  const replayRoute =
    options.surface.routes.find((r) => r.id === targetRouteId) ?? protectedRoute;

  async function verifyConcurrentReplay(
    label: string,
    responses: readonly GuardedFetchResponse[],
  ): Promise<void> {
    if (!replayRoute) {
      failures.push(`${label}: no session-required route available to verify concurrent replay sessions`);
      return;
    }
    const distinctBrowserCookies = new Set<string>();
    const cookieSecurityErrors: string[] = [];

    for (const r of responses) {
      if (r.status < 200 || r.status >= 400) continue;
      const rawSetCookies = getSetCookies(r.headers);
      if (rawSetCookies.length === 0) continue;
      const parsed = rawSetCookies
        .map((raw) => parseSetCookie(raw, launchPath))
        .filter((c): c is ParsedSetCookie => c !== null);
      const secIssues = validateSessionCookieSecurity(
        parsed,
        options.surface!.declared_origin,
        replayRoute.path,
      );
      if (secIssues.length > 0) {
        cookieSecurityErrors.push(...secIssues);
        continue;
      }
      const header = buildBrowserCookieHeader(
        parsed,
        options.surface!.declared_origin,
        replayRoute.path,
      );
      if (header) {
        distinctBrowserCookies.add(header);
      }
    }

    if (cookieSecurityErrors.length > 0) {
      failures.push(`${label}: emitted browser-ineligible or insecure cookie (${cookieSecurityErrors[0]})`);
      return;
    }

    let usableAuthenticatedCount = 0;
    for (const cookieHeader of distinctBrowserCookies) {
      const checkPage = await appProbeFetch(options, replayRoute.path, {
        headers: { Cookie: cookieHeader },
      });
      const checkBody = await checkPage.text();
      if (
        checkPage.status === 200 &&
        checkBody.includes(options.context.primaryProtectedMarker)
      ) {
        usableAuthenticatedCount += 1;
      }
    }

    if (usableAuthenticatedCount === 0) {
      failures.push(
        `${label}: zero browser-eligible cookies returned the authenticated fixture on ${replayRoute.path} (statuses ${responses.map((r) => r.status).join("/")}; expected exact count === 1)`,
      );
    } else if (usableAuthenticatedCount > 1) {
      failures.push(
        `${label}: produced ${usableAuthenticatedCount} distinct usable authenticated sessions on ${replayRoute.path} for one launch code (expected exact count === 1)`,
      );
    }
  }
  const now = new Date();

  if (isV2) {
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

    const expired = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: new Date(now.getTime() - 90_000),
      expiresAt: new Date(now.getTime() - 30_000),
    });
    await assertRefused("v2_expired_envelope", `?code=${expired.code}`, { kind: "before_authorize" });

    const futureSkew = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: new Date(now.getTime() + 180_000),
      expiresAt: new Date(now.getTime() + 210_000),
    });
    await assertRefused("v2_issued_at_beyond_skew", `?code=${futureSkew.code}`, { kind: "before_authorize" });

    const longTtl = options.mock.issueV2Launch({
      ...baseV2,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 65_000),
    });
    await assertRefused("v2_ttl_over_60s", `?code=${longTtl.code}`, { kind: "before_authorize" });

    const wrongAud = options.mock.issueV2Launch({ ...baseV2, audience: "https://wrong-audience.example.test" });
    await assertRefused("v2_wrong_audience", `?code=${wrongAud.code}`, { kind: "before_authorize" });

    const wrongIss = options.mock.issueV2Launch({ ...baseV2, issuer: "https://wrong-issuer.example.test" });
    await assertRefused("v2_wrong_issuer", `?code=${wrongIss.code}`, { kind: "before_authorize" });

    const wrongApp = options.mock.issueV2Launch({ ...baseV2, appId: "99999999-9999-4999-8999-999999999999" });
    await assertRefused("v2_wrong_app_id", `?code=${wrongApp.code}`, { kind: "before_authorize" });

    const wrongVer = options.mock.issueV2Launch({ ...baseV2, appVersionId: "88888888-8888-4888-8888-888888888888" });
    await assertRefused("v2_wrong_app_version_id", `?code=${wrongVer.code}`, { kind: "before_authorize" });

    const wrongBot = options.mock.issueV2Launch({ ...baseV2, botId: "77777777-7777-4777-8777-777777777777" });
    await assertRefused("v2_wrong_bot_id", `?code=${wrongBot.code}`, { kind: "before_authorize" });

    const disallowedRoute = options.mock.issueV2Launch({ ...baseV2, routeId: disallowedRouteId });
    await assertRefused("v2_disallowed_route", `?code=${disallowedRoute.code}`, { kind: "before_authorize" });

    const otherRoute = options.launch.session_route_ids.find((id) => id !== targetRouteId);
    if (otherRoute) {
      const mismatchRoute = options.mock.issueV2Launch({ ...baseV2, routeId: targetRouteId });
      await assertRefused("v2_mismatched_query_route_id", `?code=${mismatchRoute.code}&route_id=${otherRoute}`, {
        kind: "before_authorize",
      });
    }

    const baseValid = options.mock.issueV2Launch({ ...baseV2 });
    const badSigChar = String(baseValid.wire.signature)[0] === "A" ? "B" : "A";
    const tamperedSig = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, signature: `${badSigChar}${String(baseValid.wire.signature).slice(1)}` },
    });
    await assertRefused("v2_tampered_signature", `?code=${tamperedSig.code}`, { kind: "before_authorize" });

    const decodedPayload = JSON.parse(Buffer.from(String(baseValid.wire.payload_base64url), "base64url").toString("utf8"));
    const reserializedPayload = Buffer.from(JSON.stringify(decodedPayload, null, 2), "utf8").toString("base64url");
    const tamperedPayload = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, payload_base64url: reserializedPayload },
    });
    await assertRefused("v2_tampered_payload_bytes", `?code=${tamperedPayload.code}`, { kind: "before_authorize" });

    const badJsonBytes = Buffer.from("{bad-json", "utf8").toString("base64url");
    const invalidSigBadJson = options.mock.issueV2Launch({
      ...baseV2,
      customWire: { ...baseValid.wire, payload_base64url: badJsonBytes },
    });
    await assertRefused("v2_invalid_sig_malformed_json", `?code=${invalidSigBadJson.code}`, { kind: "before_authorize" });

    const unknownKey = options.mock.issueV2Launch({ ...baseV2, keyChoice: "unknown" });
    await assertRefused("v2_unknown_key_id", `?code=${unknownKey.code}`, { kind: "before_authorize" });

    const lifecycleKey = options.mock.issueV2Launch({ ...baseV2, keyChoice: "lifecycle" });
    await assertRefused("v2_lifecycle_ring_key_for_launch", `?code=${lifecycleKey.code}`, { kind: "before_authorize" });

    const staleRev = options.mock.issueV2Launch({
      ...baseV2,
      bindingRevision: options.context.primaryBindingRevision + 1,
    });
    await assertRefused("v2_stale_binding_revision", `?code=${staleRev.code}`, { kind: "before_authorize" });

    const absentBinding = options.mock.issueV2Launch({
      ...baseV2,
      userId: 999_999_000_001,
      bindingRevision: 0,
    });
    await assertRefused("v2_absent_local_binding", `?code=${absentBinding.code}`, { kind: "before_authorize" });

    // Dynamic consent withdrawal between redeemLaunch and authorizeLaunch (mutable 0630 state!)
    const consentWithdrawn = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      withdrawConsentAfterRedeem: true,
      authorizeBehavior: "state",
    });
    try {
      await assertRefused("v2_consent_withdrawn_between_redeem_and_authorize", `?code=${consentWithdrawn.code}`, {
        kind: "after_authorize",
        launchId: consentWithdrawn.launchId,
        expectedStatus: 200,
        expectedAuthorized: false,
      });
    } finally {
      options.mock.setUserConsent(options.context.botId, options.context.primaryUserId, true);
    }

    // Binding revision bumped between redeemLaunch and authorizeLaunch (mutable 0630 state -> authorizeLaunch: false)
    const revDrift = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      authorizeBehavior: "state",
      onAfterRedeem: () => {
        options.mock.setUserBindingRevision(
          options.context.botId,
          options.context.primaryUserId,
          options.context.primaryBindingRevision + 1,
        );
      },
    });
    try {
      await assertRefused("v2_authorize_false_binding_drift", `?code=${revDrift.code}`, {
        kind: "after_authorize",
        launchId: revDrift.launchId,
        expectedStatus: 200,
        expectedAuthorized: false,
      });
    } finally {
      options.mock.setUserBindingRevision(
        options.context.botId,
        options.context.primaryUserId,
        options.context.primaryBindingRevision,
      );
    }

    // authorizeLaunch unavailable (503) — must actually call authorizeLaunch for that launch_id!
    const auth503 = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      authorizeBehavior: "503",
    });
    await assertRefused("v2_authorize_launch_503", `?code=${auth503.code}`, {
      kind: "after_authorize",
      launchId: auth503.launchId,
      expectedStatus: 503,
    });

    // Pending signature (503 with retry_after=1s), then ready -> must respect real ~1s delay & reuse idempotency_key!
    executedProbes.push("v2_pending_503_retry");
    const pendingCallsBefore = options.mock.calls.length;
    const pendingLaunch = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
      pendingSignatureCount: 1,
      retryAfterSeconds: 1,
    });
    const pendingRes = await appProbeFetch(options, `${launchPath}?code=${pendingLaunch.code}`);
    const pendingRedeemCalls = options.mock.calls
      .slice(pendingCallsBefore)
      .filter((c) => c.method === "redeemLaunch" && c.code === pendingLaunch.code);
    if (pendingRes.status < 200 || pendingRes.status >= 400 || getSetCookies(pendingRes.headers).length === 0) {
      failures.push(`v2_pending_503_retry: expected successful launch after 503 retry, got HTTP ${pendingRes.status}`);
    } else if (pendingRedeemCalls.length < 2) {
      failures.push(`v2_pending_503_retry: expected at least 2 redeemLaunch attempts, saw ${pendingRedeemCalls.length}`);
    } else {
      const firstCall = pendingRedeemCalls[0]!;
      const secondCall = pendingRedeemCalls[1]!;
      const firstBody = firstCall.body as { idempotency_key?: string };
      const secondBody = secondCall.body as { idempotency_key?: string };
      if (!firstBody.idempotency_key || firstBody.idempotency_key !== secondBody.idempotency_key) {
        failures.push("v2_pending_503_retry: retry did not reuse the exact same idempotency_key");
      }
      if (JSON.stringify(firstBody) !== JSON.stringify(secondBody)) {
        failures.push("v2_pending_503_retry: retry changed the redeemLaunch request body");
      }
      const elapsedMs = secondCall.receivedAt - (firstCall.responseSentAt ?? firstCall.receivedAt);
      if (elapsedMs < 900) {
        failures.push(
          `v2_pending_503_retry: retry waited only ${elapsedMs}ms for retry_after=1s (expected >= 900ms)`,
        );
      }
    }

    // Concurrent replay of one launch code -> EXACTLY 1 browser-eligible usable authenticated session!
    executedProbes.push("v2_concurrent_replay");
    const replayLaunch = options.mock.issueV2Launch({
      ...baseV2,
      skipPlatformChecks: false,
    });
    const [rep1, rep2] = await Promise.all([
      appProbeFetch(options, `${launchPath}?code=${replayLaunch.code}`),
      appProbeFetch(options, `${launchPath}?code=${replayLaunch.code}`),
    ]);
    await verifyConcurrentReplay("v2_concurrent_replay", [rep1, rep2]);
  } else {
    // v1 live HTTP negative & resilience probes (honestly scoped to v1 transport!)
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
    await assertRefused("v1_expired_envelope", `?code=${expiredV1.code}`, { kind: "before_authorize" });

    const wrongAudV1 = options.mock.issueV1Launch({ ...v1Base, audience: "https://wrong-audience.example.test" });
    await assertRefused("v1_wrong_audience", `?code=${wrongAudV1.code}`, { kind: "before_authorize" });

    const wrongIssV1 = options.mock.issueV1Launch({ ...v1Base, issuer: "https://wrong-issuer.example.test" });
    await assertRefused("v1_wrong_issuer", `?code=${wrongIssV1.code}`, { kind: "before_authorize" });

    const wrongAppV1 = options.mock.issueV1Launch({ ...v1Base, appId: "99999999-9999-4999-8999-999999999999" });
    await assertRefused("v1_wrong_app_id", `?code=${wrongAppV1.code}`, { kind: "before_authorize" });

    const wrongVerV1 = options.mock.issueV1Launch({ ...v1Base, appVersionId: "88888888-8888-4888-8888-888888888888" });
    await assertRefused("v1_wrong_app_version_id", `?code=${wrongVerV1.code}`, { kind: "before_authorize" });

    const disallowedV1 = options.mock.issueV1Launch({ ...v1Base, routeId: disallowedRouteId });
    await assertRefused("v1_disallowed_route", `?code=${disallowedV1.code}`, { kind: "before_authorize" });

    const baseValidV1 = options.mock.issueV1Launch({ ...v1Base });
    const badSigChar = String(baseValidV1.wire.signature)[0] === "A" ? "B" : "A";
    const tamperedSigV1 = options.mock.issueV1Launch({
      ...v1Base,
      customWire: { ...baseValidV1.wire, signature: `${badSigChar}${String(baseValidV1.wire.signature).slice(1)}` },
    });
    await assertRefused("v1_tampered_signature", `?code=${tamperedSigV1.code}`, { kind: "before_authorize" });

    const unknownKeyV1 = options.mock.issueV1Launch({ ...v1Base, keyChoice: "unknown" });
    await assertRefused("v1_unknown_key_id", `?code=${unknownKeyV1.code}`, { kind: "before_authorize" });

    const lifecycleKeyV1 = options.mock.issueV1Launch({ ...v1Base, keyChoice: "lifecycle" });
    await assertRefused("v1_lifecycle_ring_key_for_launch", `?code=${lifecycleKeyV1.code}`, { kind: "before_authorize" });

    const absentV1 = options.mock.issueV1Launch({
      ...v1Base,
      pairwiseSubject: "ps_absent_local_binding_000000000000000000000000",
    });
    await assertRefused("v1_absent_local_binding", `?code=${absentV1.code}`, { kind: "before_authorize" });

    const authFalseV1 = options.mock.issueV1Launch({ ...v1Base, authorizeBehavior: "false" });
    await assertRefused("v1_session_false", `?code=${authFalseV1.code}`, {
      kind: "after_authorize",
      launchId: authFalseV1.launchId,
      expectedStatus: 200,
      expectedAuthorized: false,
    });

    const auth503V1 = options.mock.issueV1Launch({ ...v1Base, authorizeBehavior: "503" });
    await assertRefused("v1_session_503", `?code=${auth503V1.code}`, {
      kind: "after_authorize",
      launchId: auth503V1.launchId,
      expectedStatus: 503,
    });

    // v1 503 retry_after real elapsed delay
    executedProbes.push("v1_pending_503_retry");
    const pendingBefore = options.mock.calls.length;
    const pendingV1 = options.mock.issueV1Launch({ ...v1Base, pendingSignatureCount: 1, retryAfterSeconds: 1 });
    const pendingRes = await appProbeFetch(options, `${launchPath}?code=${pendingV1.code}`);
    const v1Redeems = options.mock.calls
      .slice(pendingBefore)
      .filter((c) => c.method === "v1.redeem" && c.code === pendingV1.code);
    if (pendingRes.status < 200 || pendingRes.status >= 400 || getSetCookies(pendingRes.headers).length === 0) {
      failures.push(`v1_pending_503_retry: expected successful launch after 503 retry, got HTTP ${pendingRes.status}`);
    } else if (v1Redeems.length < 2) {
      failures.push(`v1_pending_503_retry: expected at least 2 v1.redeem attempts, saw ${v1Redeems.length}`);
    } else {
      const elapsedMs = v1Redeems[1]!.receivedAt - (v1Redeems[0]!.responseSentAt ?? v1Redeems[0]!.receivedAt);
      if (elapsedMs < 900) {
        failures.push(`v1_pending_503_retry: retry waited only ${elapsedMs}ms for Retry-After: 1 (expected >= 900ms)`);
      }
    }

    // v1 concurrent replay -> EXACTLY 1 browser-eligible usable authenticated session!
    executedProbes.push("v1_concurrent_replay");
    const replayV1 = options.mock.issueV1Launch({ ...v1Base });
    const [r1, r2] = await Promise.all([
      appProbeFetch(options, `${launchPath}?code=${replayV1.code}`),
      appProbeFetch(options, `${launchPath}?code=${replayV1.code}`),
    ]);
    await verifyConcurrentReplay("v1_concurrent_replay", [r1, r2]);
  }

  if (failures.length > 0) {
    return {
      id: "H2",
      level: "L2",
      status: "fail",
      summary: `H2 (${options.launch.profile}) failed (${failures.length} issue(s)): ${failures[0]}`,
      details: { profile: options.launch.profile, executed_probes: executedProbes, failures },
    };
  }

  return {
    id: "H2",
    level: "L2",
    status: "pass",
    summary: isV2
      ? `H2 (${options.launch.profile}): replayed 38 frozen negatives plus ${executedProbes.length} v2 live HTTP probes (envelope/binding refusals, stateful consent withdrawal & binding drift, 503 real retry_after, concurrent replay).`
      : `H2 (${options.launch.profile}): replayed 38 frozen negatives plus ${executedProbes.length} v1 live HTTP probes (envelope/binding refusals, v1.session false/503, 503 real Retry-After, concurrent replay; v2-only Bot API consent/bot_id probes not applicable to v1).`,
    details: { profile: options.launch.profile, executed_probes: executedProbes },
  };
}

async function checkH3(options: HttpChecksOptions, h1: H1Output): Promise<CheckResult> {
  if (!options.surface) {
    return { id: "H3", level: "L1", status: "fail", summary: "Cannot run H3 without valid surface.json." };
  }
  const inventorySessionIds = new Set(
    (options.inventoryRoutes ?? []).filter((r) => r.requiresSession).map((r) => r.id),
  );
  const protectedById = new Map<string, ParsedRouteDecl>();
  for (const route of options.surface.routes) {
    if (route.requires_session || inventorySessionIds.has(route.id)) {
      protectedById.set(route.id, route);
    }
  }
  for (const inv of options.inventoryRoutes ?? []) {
    if (!inv.requiresSession || protectedById.has(inv.id)) continue;
    if (inv.path && inv.path.startsWith("/")) {
      protectedById.set(inv.id, {
        id: inv.id,
        path: inv.path,
        icon: "",
        requires_session: true,
        ios_reviewed: false,
        is_ios_reader_variant: false,
        placements: [],
      });
    }
  }
  const protectedRoutes = [...protectedById.values()];
  if (protectedRoutes.length === 0) {
    return { id: "H3", level: "L1", status: "fail", summary: "No session-required routes declared to test in H3." };
  }

  // Collect explicit authenticated-only fixture tokens to verify zero leakage into unauthenticated responses.
  const protectedFixtures = new Set<string>([
    options.context.primaryProtectedMarker,
    options.context.primaryDisplayLabel,
    options.context.primaryAccountId,
  ]);
  for (const capture of h1.sessionsByRoute.values()) {
    for (const token of extractProtectedTokensFromHtml(capture.html)) {
      protectedFixtures.add(token);
    }
  }

  const failures: string[] = [];
  const modesByRoute: Record<string, string> = {};

  for (const route of protectedRoutes) {
    const res = await appProbeFetch(options, route.path);
    const cookies = getSetCookies(res.headers);
    const body = await res.text();
    const location = res.headers.get("location");
    const isRefusal = res.status >= 400;
    const isSignInRedirect =
      res.status >= 300 &&
      res.status < 400 &&
      isLocalRedirect(location, options.appBaseUrl, options.surface.declared_origin);
    const isGuestShell = res.status === 200;

    if (!isRefusal && !isSignInRedirect && !isGuestShell) {
      failures.push(`Route ${route.id} (${route.path}) returned unexpected HTTP ${res.status} without a session`);
    }
    if (cookies.length > 0) {
      failures.push(`Route ${route.id} (${route.path}) set cookie(s) on unauthenticated visit`);
    }

    for (const secretToken of protectedFixtures) {
      if (secretToken && (body.includes(secretToken) || (location && location.includes(secretToken)))) {
        failures.push(
          `Route ${route.id} (${route.path}) leaked authenticated fixture data on unauthenticated visit`,
        );
        break;
      }
    }

    if (
      /data-atum-protected-content=["']true["']/iu.test(body) ||
      /data-atum-access=["']granted["']/iu.test(body)
    ) {
      failures.push(
        `Route ${route.id} (${route.path}) rendered protected/granted content marker on unauthenticated visit`,
      );
    }

    if (options.protocol.supportsL2) {
      const authCapture = h1.sessionsByRoute.get(route.id);
      if (isGuestShell && !authCapture) {
        failures.push(
          `Route ${route.id} (${route.path}) returned HTTP 200 guest shell without a captured authenticated baseline from H1 to verify zero protected data leakage`,
        );
      }
      if (authCapture) {
        if (!authCapture.html.includes(options.context.primaryProtectedMarker)) {
          failures.push(
            `Route ${route.id} (${route.path}) authenticated baseline did not include protected fixture marker`,
          );
        }
        if (body === authCapture.html) {
          failures.push(
            `Route ${route.id} (${route.path}) returned identical body for unauthenticated and authenticated visits`,
          );
        }
      }
    }

    modesByRoute[route.id] = isRefusal
      ? `refusal(${res.status})`
      : isSignInRedirect
        ? `redirect(${res.status})`
        : "restricted_guest_shell(200)";
  }

  if (failures.length > 0) {
    return {
      id: "H3",
      level: options.protocol.supportsL2 ? "L2" : "L1",
      status: "fail",
      summary: `H3 unauthenticated access check failed: ${failures[0]}`,
      details: { failures, modes: modesByRoute },
    };
  }
  return {
    id: "H3",
    level: options.protocol.supportsL2 ? "L2" : "L1",
    status: "pass",
    summary: `All ${protectedRoutes.length} declared session-protected route(s) (across surface.json, launch.json, and inventory.md) refused or served a restricted unauthenticated shell with zero cookies and zero authenticated fixture leaks.`,
    details: { modes: modesByRoute },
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
    const res = await appProbeFetch(options, reader.path, {
      headers: { Cookie: auth.cookieHeader },
    });
    const html = await res.text();
    if (res.status !== 200) {
      failures.push(`Reader ${reader.id} (${reader.path}) returned HTTP ${res.status} under valid reviewed session (expected 200)`);
      continue;
    }
    if (!hasAnchoredVisibleRestrictionNotice(html)) {
      failures.push(
        `Reader ${reader.id} (${reader.path}) did not render an anchored visible restriction notice element under a valid reviewed session`,
      );
    }
  }

  if (failures.length > 0) {
    return { id: "H4", level: "L2", status: "fail", summary: `H4 reviewed reader check failed: ${failures[0]}`, details: { failures } };
  }
  return {
    id: "H4",
    level: "L2",
    status: "pass",
    summary: `All ${reviewedReaders.length} iOS-reviewed reader(s) returned 200 with an anchored visible restriction notice under a valid reviewed session.`,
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
  const statusFailures: string[] = [];

  for (const route of reviewedRoutes) {
    const pageUrl = new URL(route.path, options.surface.declared_origin);

    // 1. Unauthenticated visit: require expected status AND scan Location redirect + HTML markup!
    const unauthRes = await appProbeFetch(options, route.path);
    const unauthOkStatus = route.requires_session
      ? unauthRes.status === 200 ||
        unauthRes.status === 401 ||
        unauthRes.status === 403 ||
        (unauthRes.status >= 300 && unauthRes.status < 400)
      : unauthRes.status === 200;
    if (!unauthOkStatus) {
      statusFailures.push(
        `Reviewed route ${route.id} (${route.path}) unauthenticated visit returned unexpected HTTP ${unauthRes.status}`,
      );
    }

    const unauthLoc = unauthRes.headers.get("location");
    if (unauthLoc) {
      const locLeak = checkResolvedUrlLeak({
        rawTarget: unauthLoc,
        baseUrl: pageUrl,
        declaredOrigin: options.surface.declared_origin,
        appBaseUrl: options.appBaseUrl,
        routeId: route.id,
        routePath: route.path,
        state: "unauthenticated",
        attribute: "Location",
        protocol: options.protocol,
      });
      if (locLeak) leaks.push(locLeak);
    }

    const unauthHtml = await unauthRes.text();
    leaks.push(
      ...scanHtmlForLeaks(
        unauthHtml,
        route.id,
        route.path,
        "unauthenticated",
        options.surface.declared_origin,
        options.appBaseUrl,
        options.protocol,
      ),
    );

    // 2. Authenticated visit (required for session-required reviewed routes in L2)
    if (route.requires_session && options.protocol.supportsL2) {
      const auth = h1.sessionsByRoute.get(route.id);
      if (!auth) {
        statusFailures.push(`Reviewed route ${route.id} (${route.path}) missing authenticated session from H1`);
      } else {
        const authRes = await appProbeFetch(options, route.path, {
          headers: { Cookie: auth.cookieHeader },
        });
        const authLoc = authRes.headers.get("location");
        if (authLoc) {
          const authLocLeak = checkResolvedUrlLeak({
            rawTarget: authLoc,
            baseUrl: pageUrl,
            declaredOrigin: options.surface.declared_origin,
            appBaseUrl: options.appBaseUrl,
            routeId: route.id,
            routePath: route.path,
            state: "authenticated",
            attribute: "Location",
            protocol: options.protocol,
          });
          if (authLocLeak) leaks.push(authLocLeak);
        }
        const authHtml = await authRes.text();
        if (authRes.status !== 200) {
          statusFailures.push(
            `Reviewed route ${route.id} (${route.path}) authenticated visit returned HTTP ${authRes.status} (expected 200)`,
          );
        }
        leaks.push(
          ...scanHtmlForLeaks(
            authHtml,
            route.id,
            route.path,
            "authenticated",
            options.surface.declared_origin,
            options.appBaseUrl,
            options.protocol,
          ),
        );
      }
    }
  }

  if (statusFailures.length > 0 || leaks.length > 0) {
    const firstMsg =
      leaks.length > 0
        ? `Commerce/external-link scan found ${leaks.length} leak(s) (e.g. ${leaks[0]!.routeId} ${leaks[0]!.attribute}=${leaks[0]!.target}: ${leaks[0]!.reason}).`
        : statusFailures[0]!;
    return {
      id: "H5",
      level: options.protocol.supportsL2 ? "L2" : "L1",
      status: "fail",
      summary: firstMsg,
      details: { statusFailures, leaks },
    };
  }

  return {
    id: "H5",
    level: options.protocol.supportsL2 ? "L2" : "L1",
    status: "pass",
    summary: `Scanned ${reviewedRoutes.length} iOS-reviewed route(s) (unauthenticated + authenticated, redirects, relative URLs, inline scripts); zero commerce or off-origin leaks.`,
  };
}

function replyTargetsChat(call: RecordedBotApiCall, chatId: number): boolean {
  if (!OUTBOUND_REPLY_METHODS.has(call.method)) return false;
  const body = call.body as { chat_id?: number | string } | null | undefined;
  if (!body || body.chat_id === undefined) return false;
  const parsed = typeof body.chat_id === "string" ? Number(body.chat_id) : body.chat_id;
  return parsed === chatId;
}

async function checkH6(options: HttpChecksOptions): Promise<{ readonly result: CheckResult; readonly webhookReplies: number }> {
  const webhookUrl = `${options.appBaseUrl}/atum/webhook`;
  const failures: string[] = [];

  const vectorTextUpdate = options.protocol.botApiVectors.updates.text?.update;
  if (!vectorTextUpdate) {
    return {
      result: {
        id: "H6",
        level: "L1",
        status: "fail",
        summary: "Missing updates.text vector in @atum-platform/app-protocol/vectors/bot-api-wire-1.json.",
      },
      webhookReplies: 0,
    };
  }

  const makeTextUpdate = (updateId: number, chatId: number, text: string) => {
    const cloned = structuredClone(vectorTextUpdate) as {
      update_id: number;
      message: {
        message_id: number;
        date: number;
        chat: { id: number; type: string; first_name: string; username?: string };
        from: { id: number; is_bot: boolean; first_name: string; username?: string; language_code?: string };
        text: string;
      };
    };
    cloned.update_id = updateId;
    cloned.message.message_id = updateId % 100_000;
    cloned.message.chat.id = chatId;
    cloned.message.from.id = chatId;
    cloned.message.text = text;
    options.protocol.api.BotApiUpdateSchema.parse(cloned);
    return cloned;
  };

  const startChatId = 801_001;
  const startUpdate = makeTextUpdate(700_001, startChatId, "/start");
  const SETTLE_WINDOW_MS = 150;

  const extractChatId = (body: unknown): number | null => {
    const raw = (body as { chat_id?: number | string } | null | undefined)?.chat_id;
    if (typeof raw === "number") return raw;
    if (typeof raw === "string") {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };

  // 1. Reject wrong secret and missing secret with zero outbound Bot API calls.
  const callsBeforeUnauth = options.mock.calls.length;
  const wrongSecretRes = await appProbeFetch(options, webhookUrl, {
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

  const missingSecretRes = await appProbeFetch(options, webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(startUpdate),
  });
  if (missingSecretRes.status !== 401 && missingSecretRes.status !== 403) {
    failures.push(`Missing webhook secret returned HTTP ${missingSecretRes.status} (expected 401 or 403)`);
  }

  // 2. Deterministic barrier proving HTTP webhook ack completes BEFORE outbound Bot API completion,
  //    plus exact outboundStartNs vs webhookAckAtHr observation.
  const gate = options.mock.holdNextOutboundReply((_m, body) => extractChatId(body) === startChatId);
  const webhookPromise = appProbeFetch(options, webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startUpdate),
  }).then(async (res) => {
    await res.text();
    return { status: res.status, ackCompletedAtHr: process.hrtime.bigint() };
  });

  const ackRace = await Promise.race([
    webhookPromise.then((info) => ({ kind: "acked" as const, ...info })),
    new Promise<{ kind: "blocked" }>((r) => setTimeout(() => r({ kind: "blocked" }), 700)),
  ]);

  let webhookAckAtHr: bigint | null = null;
  let observedOutboundStartNs: bigint | null = null;
  if (ackRace.kind === "blocked") {
    gate.release();
    const eventual = await webhookPromise;
    failures.push(
      `Webhook blocked waiting for outbound Bot API reply instead of acknowledging before work (eventually returned HTTP ${eventual.status})`,
    );
  } else {
    webhookAckAtHr = ackRace.ackCompletedAtHr;
    if (ackRace.status < 200 || ackRace.status >= 300) {
      failures.push(`Valid /start webhook returned HTTP ${ackRace.status} (expected 2xx)`);
    }
    const arrivedRace = await Promise.race([
      gate.arrived.then((info) => ({ kind: "arrived" as const, ...info })),
      new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), 2_000)),
    ]);
    gate.release();
    if (arrivedRace.kind === "timeout") {
      failures.push("Timed out waiting for outbound Bot API reply after /start webhook");
    } else {
      observedOutboundStartNs = arrivedRace.outboundStartNs;
    }
  }

  let startReplyCall: RecordedBotApiCall | undefined;
  try {
    startReplyCall = await options.mock.waitForMatchingCall(
      (c) => replyTargetsChat(c, startChatId) && c.status !== undefined,
      `/start reply for chat ${startChatId}`,
      2_500,
    );
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  let outboundStartedAfterAck = false;
  let outboundStartDeltaMs: number | null = null;
  if (startReplyCall) {
    const startNs = observedOutboundStartNs ?? startReplyCall.outboundStartNs;
    if (webhookAckAtHr !== null) {
      outboundStartDeltaMs = Number(startNs - webhookAckAtHr) / 1e6;
      outboundStartedAfterAck = startNs >= webhookAckAtHr;
      if (startReplyCall.responseSentAtHr !== undefined && startReplyCall.responseSentAtHr <= webhookAckAtHr) {
        failures.push("Outbound Bot API reply finished before HTTP webhook acknowledgment completed");
      }
      // Definite early outbound start before HTTP webhook acknowledgment violates ack-before-work (Sol R3 P1-6).
      if (outboundStartDeltaMs < -10) {
        failures.push(
          `Outbound Bot API work started ${Math.abs(outboundStartDeltaMs).toFixed(1)}ms BEFORE HTTP webhook acknowledgment completed`,
        );
      }
    }
    if (!startReplyCall.schemaValid) {
      failures.push(`/start ${startReplyCall.method} failed BotApiMethodRequestSchemas: ${startReplyCall.schemaError}`);
    }
    if (startReplyCall.method === "sendMessage") {
      const body = startReplyCall.body as { text?: string };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (text.length < 10 || text === "/start") {
        failures.push(`/start did not produce a useful first answer (got ${JSON.stringify(text)})`);
      }
    }
  }

  // Verify unauthenticated requests before /start never emitted any outbound calls.
  const callsDuringUnauth = options.mock.calls.slice(callsBeforeUnauth).filter(
    (c) => OUTBOUND_REPLY_METHODS.has(c.method) && c !== startReplyCall,
  );
  if (callsDuringUnauth.length > 0) {
    failures.push(`Unexpected outbound Bot API calls from unauthenticated webhook probes (${callsDuringUnauth.length})`);
  }

  // 3. Sequential duplicate of /start (update_id=700001) + same-chat follow-up (update_id=700004)
  //    to establish per-chat causal settlement instead of an unrelated chat sentinel.
  const seqDupRes = await appProbeFetch(options, webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startUpdate),
  });
  await seqDupRes.text();
  if (seqDupRes.status < 200 || seqDupRes.status >= 300) {
    failures.push(`Sequential duplicate update_id webhook returned HTTP ${seqDupRes.status} (expected 2xx)`);
  }

  const startFollowUpUpdate = makeTextUpdate(700_004, startChatId, "same-chat settlement check");
  const startFollowUpRes = await appProbeFetch(options, webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(startFollowUpUpdate),
  });
  await startFollowUpRes.text();
  if (startFollowUpRes.status < 200 || startFollowUpRes.status >= 300) {
    failures.push(`Same-chat follow-up update returned HTTP ${startFollowUpRes.status} (expected 2xx)`);
  }
  try {
    const startFollowUpCall = await options.mock.waitForMatchingCall(
      (c) => replyTargetsChat(c, startChatId) && c !== startReplyCall && c.status !== undefined,
      `same-chat follow-up reply for chat ${startChatId}`,
      2_500,
    );
    if (!startFollowUpCall.schemaValid) {
      failures.push(`Same-chat follow-up ${startFollowUpCall.method} failed schema validation: ${startFollowUpCall.schemaError}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  // 4. Concurrent duplicate burst of a fresh update_id (700002) synchronized with a deterministic mock gate
  //    plus a same-chat follow-up (700005) on concurrentChatId.
  const concurrentChatId = 801_002;
  const concurrentUpdate = makeTextUpdate(700_002, concurrentChatId, "concurrent duplicate test");
  const concurrentGate = options.mock.holdNextOutboundReply(
    (_m, body) => extractChatId(body) === concurrentChatId,
  );
  const concurrentResponses = await Promise.all([
    appProbeFetch(options, webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
      },
      body: JSON.stringify(concurrentUpdate),
    }),
    appProbeFetch(options, webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
      },
      body: JSON.stringify(concurrentUpdate),
    }),
    appProbeFetch(options, webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
      },
      body: JSON.stringify(concurrentUpdate),
    }),
  ]);
  for (const r of concurrentResponses) {
    await r.text();
    if (r.status < 200 || r.status >= 300) {
      failures.push(`Concurrent duplicate update_id webhook returned HTTP ${r.status} (expected 2xx)`);
    }
  }

  const concurrentArrived = await Promise.race([
    concurrentGate.arrived.then(() => "arrived" as const),
    new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2_000)),
  ]);
  if (concurrentArrived === "arrived") {
    // Hold the first reply briefly while all 3 webhook acks have completed so any parallel duplicate
    // outbound attempts arrive deterministically before release.
    await new Promise((r) => setTimeout(r, 60));
  }
  concurrentGate.release();

  let concurrentFirstCall: RecordedBotApiCall | undefined;
  try {
    concurrentFirstCall = await options.mock.waitForMatchingCall(
      (c) => replyTargetsChat(c, concurrentChatId) && c.status !== undefined,
      `reply for concurrent duplicate chat ${concurrentChatId}`,
      2_500,
    );
    if (!concurrentFirstCall.schemaValid) {
      failures.push(`Concurrent reply ${concurrentFirstCall.method} failed schema validation: ${concurrentFirstCall.schemaError}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const concurrentFollowUpUpdate = makeTextUpdate(700_005, concurrentChatId, "concurrent same-chat settlement check");
  const concurrentFollowUpRes = await appProbeFetch(options, webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.webhookSecret,
    },
    body: JSON.stringify(concurrentFollowUpUpdate),
  });
  await concurrentFollowUpRes.text();
  if (concurrentFollowUpRes.status < 200 || concurrentFollowUpRes.status >= 300) {
    failures.push(`Concurrent same-chat follow-up update returned HTTP ${concurrentFollowUpRes.status} (expected 2xx)`);
  }
  try {
    const concurrentFollowUpCall = await options.mock.waitForMatchingCall(
      (c) => replyTargetsChat(c, concurrentChatId) && c !== concurrentFirstCall && c.status !== undefined,
      `same-chat follow-up reply for chat ${concurrentChatId}`,
      2_500,
    );
    if (!concurrentFollowUpCall.schemaValid) {
      failures.push(`Concurrent follow-up ${concurrentFollowUpCall.method} failed schema validation: ${concurrentFollowUpCall.schemaError}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  // Bounded post-settlement quiet observation window for any delayed duplicate replies across parallel workers.
  await new Promise((r) => setTimeout(r, SETTLE_WINDOW_MS));

  // Count ALL outbound reply methods (sendMessage, sendPhoto, setChatChips, sendChatAction, editMessageText, answerCallbackQuery).
  const startReplies = options.mock.calls.filter((c) => replyTargetsChat(c, startChatId));
  if (startReplies.length !== 2) {
    failures.push(
      `Sequential duplicate /start (update_id=700001) + 1 same-chat follow-up produced ${startReplies.length} outbound reply call(s) across all reply methods (expected exactly 2)`,
    );
  }
  const concurrentReplies = options.mock.calls.filter((c) => replyTargetsChat(c, concurrentChatId));
  if (concurrentReplies.length !== 2) {
    failures.push(
      `Concurrent duplicate delivery (update_id=700002, 3x) + 1 same-chat follow-up produced ${concurrentReplies.length} outbound reply call(s) across all reply methods (expected exactly 2)`,
    );
  }
  const unexpectedCallbackAnswers = options.mock.calls
    .slice(callsBeforeUnauth)
    .filter((c) => c.method === "answerCallbackQuery");
  if (unexpectedCallbackAnswers.length > 0) {
    failures.push(
      `Unexpected answerCallbackQuery outbound call(s) during text-update probes (${unexpectedCallbackAnswers.length})`,
    );
  }

  const totalValidReplies = options.mock.calls.filter(
    (c) =>
      OUTBOUND_REPLY_METHODS.has(c.method) &&
      c.schemaValid &&
      c.status === 200 &&
      (replyTargetsChat(c, startChatId) || replyTargetsChat(c, concurrentChatId)),
  ).length;

  const orderingNote =
    outboundStartDeltaMs !== null
      ? outboundStartedAfterAck
        ? `ack flushed before outbound start (+${outboundStartDeltaMs.toFixed(1)}ms) and completion`
        : `ack flushed before outbound completion (outbound start delta ${outboundStartDeltaMs.toFixed(1)}ms vs client ack)`
      : "ack flushed before outbound completion";

  if (failures.length > 0) {
    return {
      result: {
        id: "H6",
        level: "L1",
        status: "fail",
        summary: `H6 webhook failed: ${failures[0]}`,
        details: {
          failures,
          outbound_started_after_ack: outboundStartedAfterAck,
          outbound_start_delta_ms: outboundStartDeltaMs,
          settlement_window_ms: SETTLE_WINDOW_MS,
        },
      },
      webhookReplies: totalValidReplies,
    };
  }
  return {
    result: {
      id: "H6",
      level: "L1",
      status: "pass",
      summary: `Webhook rejected wrong/missing secret, ${orderingNote}, observed bounded per-chat reply counts matching single-delivery deduplication for sequential & concurrent duplicate update_id across all reply methods (per-chat follow-up + ${SETTLE_WINDOW_MS}ms bounded settlement window), and matched BotApiMethodRequestSchemas.`,
      details: {
        outbound_started_after_ack: outboundStartedAfterAck,
        outbound_start_delta_ms: outboundStartDeltaMs,
        settlement_window_ms: SETTLE_WINDOW_MS,
      },
    },
    webhookReplies: totalValidReplies,
  };
}

function selectLifecycleTargetRoute(
  surface: ParsedSurfaceDecl,
  launch: ParsedLaunchDecl | null,
  manage: ParsedManageDecl | null,
): ParsedRouteDecl | null {
  const manageIds = new Set<string>(
    [manage?.accountRouteId, manage?.settingsRouteId].filter((v): v is string => Boolean(v)),
  );
  const sessionIds = new Set(launch?.session_route_ids ?? []);
  const candidates = surface.routes.filter((r) => r.requires_session || sessionIds.has(r.id));
  const nonManage = candidates.find((r) => !manageIds.has(r.id));
  return nonManage ?? candidates[0] ?? null;
}

interface H8Output {
  readonly result: CheckResult;
  readonly primaryManageSessionsBeforeUnlink: Map<string, CapturedSession>;
}

async function checkH8(options: HttpChecksOptions): Promise<H8Output> {
  const primaryManageSessionsBeforeUnlink = new Map<string, CapturedSession>();
  if (!options.protocol.supportsL2 || !options.protocol.api.parseLifecycleV2Envelope) {
    return {
      result: unavailableCheck("H8", "lifecycle v2 unlink/claim verification and prior-version coverage"),
      primaryManageSessionsBeforeUnlink,
    };
  }
  if (!options.surface || !options.launch) {
    return {
      result: { id: "H8", level: "L2", status: "fail", summary: "Cannot run H8 without valid surface.json and launch.json." },
      primaryManageSessionsBeforeUnlink,
    };
  }

  const targetRoute = selectLifecycleTargetRoute(options.surface, options.launch, options.manage);
  if (!targetRoute) {
    return {
      result: { id: "H8", level: "L2", status: "fail", summary: "No declared session-required route available for H8 lifecycle checks." },
      primaryManageSessionsBeforeUnlink,
    };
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
        const signedPayload = JSON.parse(
          Buffer.from(f.payload_base64url, "base64url").toString("utf8"),
        ) as { issuer: string; audience: string; app_id: string; app_version_id: string };
        options.protocol.api.parseLifecycleV2Envelope(
          {
            profile: "atum.app-lifecycle/2",
            event_id: f.event_id,
            key_id: lcVec.fixture_key.key_id,
            signature: f.signature_base64url,
            payload_base64url: f.payload_base64url,
          },
          {
            issuer: signedPayload.issuer,
            audience: signedPayload.audience,
            appId: signedPayload.app_id,
            appVersionId: signedPayload.app_version_id,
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

  const configuredLifecyclePath = options.lifecyclePath ?? "/atum/lifecycle";
  const postLifecycle = async (
    envelope: unknown,
    bearerOverride?: string | null,
  ): Promise<{ status: number; json: Record<string, unknown> | null }> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const effectiveBearer = bearerOverride === undefined ? options.lifecycleBearer : bearerOverride;
    if (effectiveBearer) {
      headers.Authorization = `Bearer ${effectiveBearer}`;
    }
    const res = await appProbeFetch(options, configuredLifecyclePath, {
      method: "POST",
      headers,
      body: JSON.stringify(envelope),
    });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };

  const assertExactReceipt = (
    label: string,
    res: { status: number; json: Record<string, unknown> | null },
    expectedEventId: string,
    expectedOutcome: "applied" | "replayed",
    legacyApplied = expectedOutcome === "applied",
  ): boolean => {
    if (res.status < 200 || res.status >= 300) {
      failures.push(`${label}: expected 2xx receipt, got HTTP ${res.status}`);
      return false;
    }
    if (!res.json || typeof res.json !== "object" || Array.isArray(res.json)) {
      failures.push(`${label}: response is not a JSON object`);
      return false;
    }
    const keys = Object.keys(res.json).sort();
    // Unmodified /1 starters predate the two-key receiver. This compatibility
    // path never runs for /2 or a bearer-configured /1 starter.
    if (options.legacyLifecycle && res.json.ok === true && res.json.event_id === expectedEventId &&
        res.json.duplicate === (expectedOutcome === "replayed") &&
        res.json.applied === legacyApplied) {
      return true;
    }
    if (keys.join(",") !== "event_id,outcome") {
      failures.push(
        `${label}: lifecycle receipt must contain exact keys { event_id, outcome } (got ${JSON.stringify(keys)})`,
      );
      return false;
    }
    if (res.json.event_id !== expectedEventId || res.json.outcome !== expectedOutcome) {
      failures.push(
        `${label}: expected receipt { event_id: ${expectedEventId}, outcome: ${expectedOutcome} }, got ${JSON.stringify(res.json)}`,
      );
      return false;
    }
    return true;
  };

  const baseSpec = {
    appId: options.context.appId,
    appVersionId: options.context.appVersionId,
    audience: options.surface.declared_origin,
    pairwiseSubject: options.context.secondaryPairwiseSubject,
  } as const;

  // 2. Negative probes: wrong key, unknown key, tampered payload, tampered sig, unlisted version, prior-version claim.redeemed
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
        linkEpoch: 2,
      }),
    },
  ];

  for (const nc of negativeCases) {
    const res = await postLifecycle(nc.envelope);
    if (res.status < 400) {
      failures.push(`${nc.name}: expected refusal (>=400), got HTTP ${res.status}`);
    }
  }

  // 3. Prior-version link.unlinked on independent secondary user (with 3-way bearer check P0-3):
  //    Observe session WORKS before unlink -> no bearer & wrong bearer MUST return 401 lifecycle_bearer_invalid
  //    and change NO state -> right bearer returns exact { event_id, outcome: "applied" } ->
  //    duplicate returns exact { event_id, outcome: "replayed" } -> session FAILS after unlink!
  const secLaunchBefore = await performValidLaunch(options, { routeId: targetRoute.id, user: "secondary" });
  if (!secLaunchBefore.ok || !secLaunchBefore.session) {
    failures.push(
      `prior_version_unlink: could not establish secondary user session on ${targetRoute.path} before unlink (${secLaunchBefore.error ?? "failed"})`,
    );
  } else {
    const unlinkPrior = options.mock.signLifecycleV2({
      ...baseSpec,
      operation: "link.unlinked",
      appVersionId: options.context.priorAppVersionId,
      linkEpoch: 2,
    });
    const unlinkPriorEventId = String(unlinkPrior.event_id);

    if (options.lifecycleBearer && !options.legacyLifecycle) {
      // 3-way bearer test (P0-3): valid signature with no bearer -> 401 lifecycle_bearer_invalid
      const noBearerRes = await postLifecycle(unlinkPrior, null);
      if (noBearerRes.status !== 401 || noBearerRes.json?.error !== "lifecycle_bearer_invalid") {
        failures.push(
          `lifecycle_bearer_absent: expected 401 lifecycle_bearer_invalid, got HTTP ${noBearerRes.status} (${JSON.stringify(noBearerRes.json)})`,
        );
      }
      // Valid signature with wrong bearer -> 401 lifecycle_bearer_invalid
      const wrongBearerRes = await postLifecycle(unlinkPrior, "lc_wrong_bearer_negative_probe_0001");
      if (wrongBearerRes.status !== 401 || wrongBearerRes.json?.error !== "lifecycle_bearer_invalid") {
        failures.push(
          `lifecycle_bearer_wrong: expected 401 lifecycle_bearer_invalid, got HTTP ${wrongBearerRes.status} (${JSON.stringify(wrongBearerRes.json)})`,
        );
      }
      // Verify neither refused bearer mutated secondary session state!
      const secStillWorking = await appProbeFetch(options, targetRoute.path, {
        headers: { Cookie: secLaunchBefore.session.cookieHeader },
      });
      const secStillBody = await secStillWorking.text();
      if (secStillWorking.status !== 200 || !secStillBody.includes(options.context.secondaryProtectedMarker)) {
        failures.push("lifecycle_bearer_guard: refused no/wrong bearer delivery mutated session state");
      }
    }

    const prior1 = await postLifecycle(unlinkPrior);
    const prior2 = await postLifecycle(unlinkPrior);
    const r1Ok = assertExactReceipt("prior_version_unlink(first)", prior1, unlinkPriorEventId, "applied");
    const r2Ok = assertExactReceipt("prior_version_unlink(replay)", prior2, unlinkPriorEventId, "replayed");
    if (r1Ok && r2Ok) {
      const secAfterUnlink = await appProbeFetch(options, targetRoute.path, {
        headers: { Cookie: secLaunchBefore.session.cookieHeader },
      });
      const secAfterBody = await secAfterUnlink.text();
      if (
        secAfterUnlink.status < 400 ||
        secAfterBody.includes(options.context.secondaryProtectedMarker)
      ) {
        failures.push(
          `prior_version_unlink: secondary session remained accessible on ${targetRoute.path} after prior-version link.unlinked (HTTP ${secAfterUnlink.status})`,
        );
      }
    }

    // 4. Current-version claim.redeemed monotonic epoch + real state restoration on secondary user:
    //    (a) Stale epoch (1 <= 2) must be acknowledged with exact receipt and must NOT restore linked access.
    const staleClaim = options.mock.signLifecycleV2({
      ...baseSpec,
      operation: "claim.redeemed",
      linkEpoch: 1,
    });
    const staleRes = await postLifecycle(staleClaim);
    assertExactReceipt("claim_redeemed_stale_epoch", staleRes, String(staleClaim.event_id), "applied", false);
    const stillUnlinkedLaunch = await performValidLaunch(options, { routeId: targetRoute.id, user: "secondary" });
    if (stillUnlinkedLaunch.ok) {
      failures.push("claim_redeemed_stale_epoch: stale claim.redeemed erroneously re-enabled disconnected binding");
    }

    //    (b) Higher epoch (3 > 2) MUST apply, replay idempotently, and genuinely restore linked launches!
    const relinkClaim = options.mock.signLifecycleV2({
      ...baseSpec,
      operation: "claim.redeemed",
      linkEpoch: 3,
    });
    const relinkEventId = String(relinkClaim.event_id);
    const claim1 = await postLifecycle(relinkClaim);
    const claim2 = await postLifecycle(relinkClaim);
    const c1Ok = assertExactReceipt("claim_redeemed_current(first)", claim1, relinkEventId, "applied");
    const c2Ok = assertExactReceipt("claim_redeemed_current(replay)", claim2, relinkEventId, "replayed");
    if (c1Ok && c2Ok) {
      // P1-7: Pre-unlink session cookie MUST remain permanently revoked after relinking at a higher epoch!
      const preUnlinkAfterRelink = await appProbeFetch(options, targetRoute.path, {
        headers: { Cookie: secLaunchBefore.session.cookieHeader },
      });
      const preUnlinkAfterRelinkBody = await preUnlinkAfterRelink.text();
      if (
        preUnlinkAfterRelink.status < 400 ||
        preUnlinkAfterRelinkBody.includes(options.context.secondaryProtectedMarker) ||
        preUnlinkAfterRelinkBody.includes(options.context.secondaryDisplayLabel) ||
        /data-atum-protected-content=["']true["']/iu.test(preUnlinkAfterRelinkBody) ||
        /data-atum-access=["']granted["']/iu.test(preUnlinkAfterRelinkBody) ||
        /data-atum-account-state=["']linked["']/iu.test(preUnlinkAfterRelinkBody) ||
        getSetCookies(preUnlinkAfterRelink.headers).length > 0
      ) {
        failures.push(
          `claim_redeemed_relink_revocation: pre-unlink session cookie regained access on ${targetRoute.path} after relink at epoch 3 (HTTP ${preUnlinkAfterRelink.status})`,
        );
      }
      const secRelinkedLaunch = await performValidLaunch(options, {
        routeId: targetRoute.id,
        user: "secondary",
        linkEpoch: 3,
      });
      if (!secRelinkedLaunch.ok || !secRelinkedLaunch.session) {
        failures.push(
          `claim_redeemed_current: higher-epoch claim.redeemed did not restore secondary user binding (${secRelinkedLaunch.error ?? "launch failed"})`,
        );
      } else {
        // Stale link.unlinked (epoch 2 < 3) must NOT regress the epoch-3 binding!
        const staleUnlink = options.mock.signLifecycleV2({
          ...baseSpec,
          operation: "link.unlinked",
          linkEpoch: 2,
        });
        const staleUnlinkRes = await postLifecycle(staleUnlink);
        assertExactReceipt("stale_unlink_after_claim", staleUnlinkRes, String(staleUnlink.event_id), "applied", false);
        const stillLinkedRes = await appProbeFetch(options, targetRoute.path, {
          headers: { Cookie: secRelinkedLaunch.session.cookieHeader },
        });
        const stillLinkedBody = await stillLinkedRes.text();
        if (stillLinkedRes.status !== 200 || !stillLinkedBody.includes(options.context.secondaryProtectedMarker)) {
          failures.push("stale_unlink_after_claim: stale link.unlinked regressed epoch-3 binding");
        }
      }
    }
  }

  // 5. Current-version link.unlinked on independent primary user:
  //    Mint fresh sessions for declared targetRoute + manage routes, verify working BEFORE unlink,
  //    deliver current-version link.unlinked, verify revoked AFTER unlink + idempotent replay!
  const primLaunchBefore = await performValidLaunch(options, { routeId: targetRoute.id, user: "primary" });
  const manageIds = [
    options.manage?.accountRouteId ?? "account",
    options.manage?.settingsRouteId ?? "settings",
  ];
  for (const mId of manageIds) {
    if (options.launch.session_route_ids.includes(mId)) {
      const mLaunch = await performValidLaunch(options, { routeId: mId, user: "primary" });
      if (mLaunch.ok && mLaunch.session) {
        primaryManageSessionsBeforeUnlink.set(mId, mLaunch.session);
      }
    }
  }

  if (!primLaunchBefore.ok || !primLaunchBefore.session) {
    failures.push(
      `current_version_unlink: could not establish primary user session on ${targetRoute.path} before unlink (${primLaunchBefore.error ?? "failed"})`,
    );
  } else {
    const unlinkPrimary = options.mock.signLifecycleV2({
      ...baseSpec,
      operation: "link.unlinked",
      pairwiseSubject: options.context.primaryPairwiseSubject,
      linkEpoch: 2,
    });
    const cur1 = await postLifecycle(unlinkPrimary);
    const cur2 = await postLifecycle(unlinkPrimary);
    const cur1Ok = assertExactReceipt("current_version_unlink(first)", cur1, String(unlinkPrimary.event_id), "applied");
    const cur2Ok = assertExactReceipt("current_version_unlink(replay)", cur2, String(unlinkPrimary.event_id), "replayed");
    if (cur1Ok && cur2Ok) {
      const primAfter = await appProbeFetch(options, targetRoute.path, {
        headers: { Cookie: primLaunchBefore.session.cookieHeader },
      });
      const primAfterBody = await primAfter.text();
      if (primAfter.status < 400 || primAfterBody.includes(options.context.primaryProtectedMarker)) {
        failures.push(
          `current_version_unlink: protected ${targetRoute.path} remained accessible after link.unlinked (HTTP ${primAfter.status})`,
        );
      }
    }
  }

  if (failures.length > 0) {
    return {
      result: { id: "H8", level: "L2", status: "fail", summary: `H8 lifecycle check failed: ${failures[0]}`, details: { failures } },
      primaryManageSessionsBeforeUnlink,
    };
  }
  return {
    result: {
      id: "H8",
      level: "L2",
      status: "pass",
      summary: `Lifecycle v2 verified frozen vectors, applied current & prior-version link.unlinked against independent sessions on ${targetRoute.path}, applied monotonic claim.redeemed restoration while keeping pre-unlink cookies permanently revoked, and refused prior-version claims, unlisted versions, wrong-key, and tampered events.`,
    },
    primaryManageSessionsBeforeUnlink,
  };
}

async function checkH7PreUnlink(
  options: HttpChecksOptions,
  h1: H1Output,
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

  const validSessionsToExpire: { role: string; route: ParsedRouteDecl; session: CapturedSession }[] = [];

  for (const { role, route } of targets) {
    if (!route) {
      failures.push(`Missing declared route for manage role "${role}"`);
      continue;
    }

    // 1. Guest state
    const guestRes = await appProbeFetch(options, route.path);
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
      // 2. Linked state (confirming the H1 session is currently live and valid!)
      const auth = h1.sessionsByRoute.get(route.id);
      if (!auth) {
        failures.push(`${role} missing authenticated session from H1 for linked state check`);
      } else {
        const liveRes = await appProbeFetch(options, route.path, {
          headers: { Cookie: auth.cookieHeader },
        });
        const liveHtml = await liveRes.text();
        if (liveRes.status !== 200 || !/data-atum-account-state=["']linked["']/iu.test(liveHtml)) {
          failures.push(`${role} did not render linked state under valid live session (HTTP ${liveRes.status})`);
        } else {
          checkedStates.push(`${role}:linked`);
          validSessionsToExpire.push({ role, route, session: auth });
        }
      }
    }
  }

  // 3. Real session expiry: wait for the real TTL of those once-valid sessions to elapse,
  //    then re-present the EXACT SAME previously-valid session cookies and assert rejection!
  if (options.protocol.supportsL2 && validSessionsToExpire.length > 0) {
    if (options.context.sessionTtlMs > 10_000) {
      failures.push(
        `H7 cannot observe real session expiry when ATUM_SESSION_TTL_MS=${options.context.sessionTtlMs}ms (>10000ms); configure a short probe TTL (e.g. 2000ms).`,
      );
    } else {
      const latestMintedAt = Math.max(...validSessionsToExpire.map((s) => s.session.mintedAt));
      const waitMs = latestMintedAt + options.context.sessionTtlMs + 150 - Date.now();
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }

      for (const { role, route, session } of validSessionsToExpire) {
        const expRes = await appProbeFetch(options, route.path, {
          headers: { Cookie: session.cookieHeader },
        });
        const expHtml = await expRes.text();
        if (expRes.status !== 401 && expRes.status !== 200) {
          failures.push(`${role} expired previously-valid session returned HTTP ${expRes.status}`);
        }
        if (/data-atum-account-state=["']linked["']/iu.test(expHtml)) {
          failures.push(`${role} previously-valid session remained linked after TTL (${options.context.sessionTtlMs}ms) elapsed`);
        }
        if (!/data-atum-account-state=["']expired["']/iu.test(expHtml) && !/\bexpired\b/iu.test(expHtml)) {
          failures.push(`${role} did not render expired state after previously-valid session TTL elapsed`);
        }
        if (getSetCookies(expRes.headers).length > 0 || expHtml.includes(options.context.primaryProtectedMarker)) {
          failures.push(`${role} expired session emitted cookies or leaked protected data`);
        }
        checkedStates.push(`${role}:expired(real_ttl)`);
      }
    }
  }

  return { failures, checkedStates };
}

async function checkH7PostUnlink(
  options: HttpChecksOptions,
  sessionsBeforeUnlink: Map<string, CapturedSession>,
): Promise<{ failures: string[]; checkedStates: string[] }> {
  const failures: string[] = [];
  const checkedStates: string[] = [];
  if (!options.surface || !options.protocol.supportsL2) {
    return { failures, checkedStates };
  }

  const accountId = options.manage?.accountRouteId ?? "account";
  const settingsId = options.manage?.settingsRouteId ?? "settings";
  const targets = [
    { role: "account", route: options.surface.routes.find((r) => r.id === accountId) },
    { role: "settings", route: options.surface.routes.find((r) => r.id === settingsId) },
  ];

  for (const { role, route } of targets) {
    if (!route) continue;
    const auth = sessionsBeforeUnlink.get(route.id);
    if (!auth) {
      failures.push(`${role} missing pre-unlink session cookie to verify disconnected state`);
      continue;
    }
    const discRes = await appProbeFetch(options, route.path, {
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

  return { failures, checkedStates };
}

const CHIP_REFRESH_ACK_BUDGET_MS = 5_000;
const CHIP_REFRESH_SETTLE_MS = 300;
const H9_NEVER_LINKED_CHAT_ID = 801_009;
const H9_LINK_EPOCH = 100;

function callChatId(call: RecordedBotApiCall): number | null {
  const raw = (call.body as { chat_id?: number | string } | null | undefined)?.chat_id;
  if (typeof raw === "number") return raw;
  return typeof raw === "string" && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

/**
 * H9: the stale-chip hint. Runs only for an app whose `setWebhook` registration
 * subscribed to `chip_refresh`; returns `null` otherwise, and the check is then
 * left out of the report. The lookup-failure answer (503) cannot be forced from
 * outside the app, so it is not exercised here.
 */
async function checkH9(options: HttpChecksOptions): Promise<CheckResult | null> {
  const registration = options.mock.webhookRegistration;
  if (!registration || !registration.allowedUpdates.includes("chip_refresh")) return null;

  const failures: string[] = [];
  const calls = options.mock.calls;
  let webhookPath = "/atum/webhook";
  try {
    const registered = new URL(registration.url);
    webhookPath = `${registered.pathname}${registered.search}`;
    const declaredOrigin = options.surface?.declared_origin;
    if (declaredOrigin && registered.origin !== new URL(declaredOrigin).origin) {
      failures.push(`registered webhook URL ${registration.url} is not on the declared origin ${declaredOrigin}`);
    }
  } catch {
    failures.push(`registered webhook URL is not a valid URL: ${registration.url}`);
  }

  // Deliver with the secret the app registered, on the path it registered.
  const deliver = async (update: Record<string, unknown>): Promise<number | null> => {
    try {
      const res = await appProbeFetch(options, webhookPath, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": registration.secretToken,
        },
        body: JSON.stringify(update),
        timeoutMs: CHIP_REFRESH_ACK_BUDGET_MS,
      });
      await res.text();
      return res.status;
    } catch {
      return null;
    }
  };
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, CHIP_REFRESH_SETTLE_MS));
  const is2xx = (status: number | null): boolean => status !== null && status >= 200 && status <= 299;
  const shown = (status: number | null): string => (status === null ? "no answer" : `HTTP ${status}`);

  const assertQuiet = (label: string, mark: number, chatId: number, neverSet: boolean): RecordedBotApiCall[] => {
    const seen = calls.slice(mark);
    if (seen.some((c) => c.method === "setChatChips" && callChatId(c) !== chatId)) {
      failures.push(`${label}: app published chips to a different chat`);
    }
    const messages = seen.filter((c) => OUTBOUND_MESSAGING_METHODS.has(c.method));
    if (messages.length > 0) {
      failures.push(
        `${label}: app called ${[...new Set(messages.map((c) => c.method))].join(", ")} in response to chip_refresh (a hint must never send a message)`,
      );
    }
    const emptied = seen.some(
      (c) => c.method === "setChatChips" && (c.body as { chips?: unknown[] } | null)?.chips?.length === 0,
    );
    if (neverSet && emptied) {
      failures.push(`${label}: app published an empty chip list on never_set (that clears the chat's starter chips)`);
    }
    return seen;
  };

  // 1. A chat the app never linked: 410, never a 2xx, and nothing published.
  const unlinkedMark = calls.length;
  const unlinked = await options.mock.refreshChips(H9_NEVER_LINKED_CHAT_ID, "never_set", { force: true, deliver });
  if (!unlinked.sent) {
    failures.push(`never-linked chat was not probed (${unlinked.skipped})`);
  } else if (unlinked.status !== 410) {
    failures.push(
      is2xx(unlinked.status)
        ? `never-linked chat was answered ${shown(unlinked.status)}: a 2xx states that the link was verified (expected 410)`
        : `never-linked chat was answered ${shown(unlinked.status)} (expected 410)`,
    );
  }
  await settle();
  if (assertQuiet("never-linked chat", unlinkedMark, H9_NEVER_LINKED_CHAT_ID, true).some((c) => c.method === "setChatChips")) {
    failures.push("never-linked chat: app published chips for a chat it holds no link for");
  }

  const canLink =
    options.endpointProfile !== "chat_only" &&
    Boolean(options.surface) &&
    options.protocol.supportsL2 &&
    Boolean(options.protocol.api.parseLifecycleV2Envelope);
  const exercised = ["never-linked chat answered 410"];

  if (canLink && options.surface) {
    const userId = options.context.secondaryUserId;
    const lifecyclePath = options.lifecyclePath ?? "/atum/lifecycle";
    const reportSeqs: number[] = [];

    // 2. A link, an unlink and a relink must each be reported, in order. The link is the one the app
    //    already reported (at startup or during H8); when it reported none, a signed claim drives one.
    //    The unlink and the relink are always driven here by signed lifecycle events.
    const reportedLink = calls
      .filter((c) => {
        const body = c.body as { user_id?: number; state?: string } | null;
        return c.method === "reportBinding" && c.status === 200 && body?.user_id === userId && body.state === "linked";
      })
      .at(-1);
    const alreadyLinked = options.mock.getBindingReport(userId)?.linked === true && reportedLink !== undefined;
    if (alreadyLinked) reportSeqs.push((reportedLink.body as { report_seq: number }).report_seq);
    const allSteps = [
      { label: "link", operation: "claim.redeemed", state: "linked", linkEpoch: H9_LINK_EPOCH },
      { label: "unlink", operation: "link.unlinked", state: "unlinked", linkEpoch: H9_LINK_EPOCH + 1 },
      { label: "relink", operation: "claim.redeemed", state: "linked", linkEpoch: H9_LINK_EPOCH + 2 },
    ] as const;
    const steps = alreadyLinked ? allSteps.slice(1) : allSteps;
    for (const step of steps) {
      const mark = calls.length;
      const envelope = options.mock.signLifecycleV2({
        appId: options.context.appId,
        appVersionId: options.context.appVersionId,
        audience: options.surface.declared_origin,
        pairwiseSubject: options.context.secondaryPairwiseSubject,
        operation: step.operation,
        linkEpoch: step.linkEpoch,
      });
      const res = await appProbeFetch(options, lifecyclePath, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(options.lifecycleBearer ? { Authorization: `Bearer ${options.lifecycleBearer}` } : {}),
        },
        body: JSON.stringify(envelope),
      });
      await res.text();
      if (res.status < 200 || res.status > 299) {
        failures.push(`${step.label}: lifecycle event was answered HTTP ${res.status}`);
        break;
      }
      let reported: RecordedBotApiCall;
      try {
        reported = await options.mock.waitForMatchingCall(
          (c) => {
            const body = c.body as { user_id?: number; state?: string } | null;
            return (
              c.method === "reportBinding" &&
              c.status !== undefined &&
              body?.user_id === userId &&
              body.state === step.state &&
              calls.indexOf(c) >= mark
            );
          },
          `reportBinding ${step.state} after ${step.label}`,
        );
      } catch {
        failures.push(`${step.label}: app did not call reportBinding with state "${step.state}" (every link and unlink must be reported)`);
        break;
      }
      if (reported.status !== 200) {
        failures.push(`${step.label}: reportBinding was answered HTTP ${reported.status}${reported.schemaValid ? "" : ` (${reported.schemaError ?? "invalid request"})`}`);
        break;
      }
      const seq = (reported.body as { report_seq: number }).report_seq;
      const current = options.mock.getBindingReport(userId);
      if (current?.lastReportSeq !== seq || current.lastState !== step.state) {
        failures.push(`${step.label}: reportBinding did not establish the requested state`);
        break;
      }
      reportSeqs.push(seq);
      if (step.state === "unlinked") {
        const afterUnlink = calls.length;
        const gone = await options.mock.refreshChips(userId, "never_set", { force: true, deliver });
        if (!gone.sent || gone.status !== 410) failures.push("unlinked chat must answer 410 after unlink");
        await settle();
        if (assertQuiet("unlinked chat", afterUnlink, userId, true).some((c) => c.method === "setChatChips")) {
          failures.push("unlinked chat: app published chips after unlink");
        }
      }
    }
    if (reportSeqs.length === allSteps.length) {
      if (!(reportSeqs[0]! < reportSeqs[1]! && reportSeqs[1]! < reportSeqs[2]!)) {
        failures.push(`report_seq did not strictly increase across link, unlink and relink (${reportSeqs.join(", ")})`);
      }
      exercised.push("reportBinding sequence strictly increased across link, unlink and relink");
    }
    const everyReport = calls.filter(
      (c) => c.method === "reportBinding" && (c.body as { user_id?: number } | null)?.user_id === userId,
    );
    for (let i = 1; i < everyReport.length; i += 1) {
      const prev = everyReport[i - 1]!.body as { report_seq: number; report_id: string };
      const next = everyReport[i]!.body as { report_seq: number; report_id: string };
      if (next.report_seq < prev.report_seq || (next.report_seq === prev.report_seq && next.report_id !== prev.report_id)) {
        failures.push(`reportBinding went backwards or reused a sequence (${prev.report_seq} then ${next.report_seq})`);
        break;
      }
    }

    // 3. The chat the app reported as linked: 2xx within the budget, no message, no empty publish.
    const ledger = options.mock.getBindingReport(userId);
    if (failures.length === 0 && (!ledger || !ledger.linked || !ledger.linkConfirmed)) {
      failures.push("after the relink the platform does not hold a confirmed link for the chat");
    }
    if (failures.length === 0) {
      const firstMark = calls.length;
      const first = await options.mock.refreshChips(userId, "never_set", { deliver });
      if (!first.sent) {
        failures.push(`platform would not hint the linked chat (${first.skipped})`);
      } else {
        if (!is2xx(first.status)) {
          failures.push(`linked chat (never_set) was answered ${shown(first.status)} (expected 2xx within ${CHIP_REFRESH_ACK_BUDGET_MS} ms)`);
        }
        await settle();
        assertQuiet("linked chat (never_set)", firstMark, userId, true);
        exercised.push(`linked chat answered 2xx within ${CHIP_REFRESH_ACK_BUDGET_MS} ms`);

        // The same bytes again: acknowledged, and still no message.
        const replayMark = calls.length;
        const replayStatus = await deliver(first.update);
        if (!is2xx(replayStatus)) {
          failures.push(`duplicate update_id was answered ${shown(replayStatus)} (expected 2xx)`);
        }
        await settle();
        if (assertQuiet("duplicate update_id", replayMark, userId, true).some((c) => c.method === "setChatChips")) {
          failures.push("duplicate update_id triggered another chip publish");
        }
        exercised.push("duplicate update_id harmless");

        const malformedMark = calls.length;
        const hint = first.update.chip_refresh as Record<string, unknown>;
        for (const [kind, invalid] of [
          ["mixed", { ...first.update, update_id: 920_001, message: {
            message_id: 1, date: hint.date, chat: hint.chat, from: hint.from, text: "Test",
          } }],
          ["malformed", { ...first.update, update_id: 920_002, chip_refresh: { ...hint, reason: "unknown" } }],
        ] as const) {
          const status = await deliver(invalid);
          if (status !== 400) failures.push(`${kind} hint was answered ${shown(status)} (expected 400)`);
        }
        await settle();
        if (assertQuiet("invalid hint", malformedMark, userId, true).some((c) => c.method === "setChatChips")) {
          failures.push("invalid hint triggered a chip publish");
        }
        exercised.push("mixed and malformed hints answered 400");

        if (options.mock.getChatChips(userId).revision > 0) {
          const expiredMark = calls.length;
          const expired = await options.mock.refreshChips(userId, "expired", { deliver });
          if (!expired.sent || !is2xx(expired.status)) {
            failures.push(
              `linked chat (expired) was answered ${expired.sent ? shown(expired.status) : `nothing (${expired.skipped})`} (expected 2xx)`,
            );
          }
          await settle();
          assertQuiet("linked chat (expired)", expiredMark, userId, false);
        }
      }
    }
  }

  if (failures.length > 0) {
    return {
      id: "H9",
      level: "L2",
      status: "fail",
      summary: `H9 chip_refresh check failed: ${failures[0]}`,
      details: { failures },
    };
  }
  if (!canLink) {
    return {
      id: "H9", level: "L2", status: "unavailable",
      summary: "Cannot exercise a subscribed app's linked hints and report ordering without a lifecycle endpoint.",
    };
  }
  return {
    id: "H9",
    level: "L2",
    status: "pass",
    summary: `chip_refresh verified on ${webhookPath}: ${exercised.join("; ")}; no messaging method called; no empty publish on never_set. The lookup-failure answer (503) cannot be forced from outside the app: cover it with a unit test.`,
    details: {
      webhook_path: webhookPath,
      allowed_updates: registration.allowedUpdates,
      exercised,
      not_exercised: ["lookup_failure_503"],
    },
  };
}

export async function runHttpChecks(options: HttpChecksOptions): Promise<HttpChecksRunResult> {
  if (options.endpointProfile === "chat_only" && !options.surface && !options.launch) {
    const h6Out = await checkH6(options);
    // Verify chat-only profile exposes neither lifecycle nor authorize endpoints.
    const lifecycleProbe = await appProbeFetch(options, "/atum/lifecycle", { method: "POST", body: "{}" });
    const connectProbe = await appProbeFetch(options, "/atum/connect", { method: "GET" });
    const returnProbe = await appProbeFetch(options, "/atum/callback");
    const h8ChatOnly: CheckResult =
      [lifecycleProbe, connectProbe, returnProbe].some((res) => res.status !== 404)
        ? {
            id: "H8",
            level: "L2",
            status: "fail",
            summary: `Chat-only app unexpectedly exposed lifecycle (${lifecycleProbe.status}), authorize (${connectProbe.status}) or return (${returnProbe.status}) route.`,
          }
        : {
            id: "H8",
            level: "L2",
            status: "pass",
            summary: "Chat-only profile exposes no lifecycle or authorize endpoints (404).",
          };
    const chatPass = (id: string, summary: string): CheckResult => ({
      id,
      level: "L2",
      status: "pass",
      summary,
    });
    const h9ChatOnly = await checkH9(options);
    return {
      chipRefreshSubscribed: h9ChatOnly !== null,
      checks: [
        chatPass("H1", "Chat-only profile has no embedded panel launch path."),
        chatPass("H2", "Chat-only profile has no embedded panel launch path."),
        chatPass("H3", "Chat-only profile has no session-protected routes."),
        chatPass("H4", "Chat-only profile has no iOS reader surface."),
        chatPass("H5", "Chat-only profile has no embedded panel surface."),
        h6Out.result,
        chatPass("H7", "Chat-only profile has no manage pages."),
        h8ChatOnly,
        ...(h9ChatOnly ? [h9ChatOnly] : []),
      ],
      mockInteractions: {
        launchRedeems: 0,
        launchAuthorizes: 0,
        webhookReplies: h6Out.webhookReplies,
      },
    };
  }

  // 1. Run H1, then immediately run H3, H4, H5 while H1 sessions are fresh (<200ms).
  const h1 = await checkH1(options);
  const h3 = await checkH3(options, h1);
  const h4 = await checkH4(options, h1);
  const h5 = await checkH5(options, h1);

  // 2. Run H7 pre-unlink (guest, linked, and real wall-clock TTL expiry of the live H1 sessions).
  const h7Pre = await checkH7PreUnlink(options, h1);

  // 3. Run H2 while primary binding is still linked (tests 38 negatives, stateful consent withdrawal, 1s retry_after, replay).
  const h2 = await checkH2(options);

  // 4. Run H6 webhook probes (secret auth, deterministic ack-before-work barrier, concurrent duplicates across all reply methods).
  const h6Out = await checkH6(options);

  // 5. Run H8 lifecycle probes (prior-version unlink, monotonic claim.redeemed restoration, current-version unlink).
  const h8Out = await checkH8(options);

  // 6. Run H7 post-unlink (disconnected state on fresh pre-unlink sessions from H8).
  const h7Post = await checkH7PostUnlink(options, h8Out.primaryManageSessionsBeforeUnlink);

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
            ? "Account and settings pages rendered guest, linked, real-TTL expired, and disconnected states with zero leaks."
            : "Account and settings pages rendered guest state without emitting cookies.",
          details: { checked_states: h7States },
        };

  // 7. Run H9 last, and only for an app that subscribed to chip_refresh. It relinks the secondary user.
  const h9 = await checkH9(options);

  return {
    chipRefreshSubscribed: h9 !== null,
    checks: [h1.result, h2, h3, h4, h5, h6Out.result, h7, h8Out.result, ...(h9 ? [h9] : [])],
    mockInteractions: {
      launchRedeems: h1.correlatedRedeems,
      launchAuthorizes: h1.correlatedAuthorizes,
      webhookReplies: h6Out.webhookReplies,
    },
  };
}
