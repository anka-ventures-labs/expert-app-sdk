/**
 * Thin reverse-proxy, Cloudflare Tunnel, same-origin, session cookie, and
 * dual-session coexistence helpers. Zero external dependencies, runtime-agnostic.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const IPV4_PATTERN =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_PATTERN = /^[0-9a-fA-F:]{2,45}$/;
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FAST_HTTPS_ORIGIN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?$/;

/**
 * Exact HTTPS origin validator: rejects non-HTTPS, credentials, non-root paths,
 * trailing slashes, query strings, and fragments.
 */
export function exactHttpsOrigin(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const fast = FAST_HTTPS_ORIGIN.exec(trimmed);
  if (fast && !trimmed.includes("xn--")) {
    if (fast[1] === undefined) return trimmed;
    const port = Number(fast[1]);
    return port >= 1 && port <= 65_535 && port !== 443 ? trimmed : null;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "" &&
      trimmed === url.origin
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/**
 * Exact origin validator that optionally allows loopback `http://` in local dev/tests.
 */
export function exactOrigin(
  value: string | null | undefined,
  options: { readonly allowLoopbackHttp?: boolean | undefined } = {},
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
    const allowedProtocol =
      url.protocol === "https:" ||
      (Boolean(options.allowLoopbackHttp) && isLoopback && url.protocol === "http:");
    if (
      !allowedProtocol ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== "" ||
      trimmed !== url.origin
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export interface RequestLike {
  readonly url: string;
  readonly headers: Pick<Headers, "get">;
}

export interface SameOriginOptions {
  /** Public canonical origin behind a reverse proxy / Cloudflare Tunnel (e.g. `https://app.example.com`). */
  readonly configuredOrigin?: string | null | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
}

/**
 * Resolve the effective external origin of a request, preferring an explicitly
 * configured public origin when running behind a reverse proxy or tunnel.
 */
export function resolveForwardedOrigin(
  request: RequestLike,
  options: SameOriginOptions = {},
): string {
  const origin = exactOrigin(options.configuredOrigin ?? new URL(request.url).origin, options);
  if (!origin) throw new TypeError("Invalid public request origin");
  return origin;
}

/**
 * Verify whether a state-changing browser request is same-origin, supporting
 * reverse proxies (such as Cloudflare Tunnel forwarding to `127.0.0.1`) where
 * `request.url` reflects the loopback listener while `Origin` and `Host` /
 * `X-Forwarded-Host` reflect the public HTTPS host.
 */
export function requestIsSameOrigin(
  request: RequestLike,
  options: SameOriginOptions = {},
): boolean {
  try {
    const expected = resolveForwardedOrigin(request, options);
    const originHeader = request.headers.get("origin");
    if (originHeader === null) {
      if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
    } else if (exactOrigin(originHeader, options) !== expected) {
      return false;
    }
    if (new URL(request.url).origin === expected) return true;
    // A proxy may rewrite the request URL. Never select an origin from a header list.
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    return host?.trim().toLowerCase() === new URL(expected).host;
  } catch {
    return false;
  }
}

function normalizeIpCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  // Strip IPv6 brackets and optional port (e.g. `[2001:db8::1]:443` or `1.2.3.4:1234`).
  if (value.startsWith("[")) {
    const closing = value.indexOf("]");
    if (closing <= 1) return null;
    value = value.slice(1, closing);
  } else if (value.includes(".") && value.includes(":")) {
    const [host] = value.split(":");
    if (host) value = host;
  }
  if (IPV4_PATTERN.test(value)) return value;
  if (value.includes(":") && IPV6_PATTERN.test(value)) return value.toLowerCase();
  return null;
}

export interface ResolveClientIpOptions {
  /** Enable only behind a trusted edge that overwrites `cf-connecting-ip`. */
  readonly trustCloudflare?: boolean | undefined;
  /** Enable only if the proxy replaces client-supplied `x-forwarded-for` and `x-real-ip`. */
  readonly trustForwardedFor?: boolean | undefined;
  /** Fallback IP (e.g. `socket.remoteAddress`) when proxy headers are absent. */
  readonly fallback?: string | null | undefined;
}

/**
 * Resolve the client IP address behind Cloudflare Tunnel or standard reverse proxies.
 * Checks `cf-connecting-ip`, then `x-forwarded-for`, then `x-real-ip`, then `fallback`.
 */
export function resolveClientIp(
  headers: Pick<Headers, "get">,
  options: ResolveClientIpOptions = {},
): string | null {
  if (options.trustCloudflare) {
    const cfIp = normalizeIpCandidate(headers.get("cf-connecting-ip"));
    if (cfIp) return cfIp;
  }

  if (options.trustForwardedFor) {
    const xff = headers.get("x-forwarded-for");
    if (xff) {
      for (const part of xff.split(",")) {
        const candidate = normalizeIpCandidate(part);
        if (candidate) return candidate;
      }
    }
    const realIp = normalizeIpCandidate(headers.get("x-real-ip"));
    if (realIp) return realIp;
  }

  return normalizeIpCandidate(options.fallback);
}

export interface BuildSessionCookieOptions {
  readonly name: string;
  readonly value: string;
  readonly maxAgeSeconds?: number | undefined;
  readonly path?: string | undefined;
  readonly sameSite?: "None" | "Lax" | "Strict" | undefined;
  /** Defaults to `true`. Always forced `true` when `sameSite === "None"`. */
  readonly secure?: boolean | undefined;
  /** Defaults to `true`. */
  readonly httpOnly?: boolean | undefined;
  readonly partitioned?: boolean | undefined;
  readonly domain?: string | undefined;
}

/**
 * Build a hardened `Set-Cookie` header value.
 * Automatically enforces `Secure` whenever `SameSite=None` is selected.
 */
export function buildSessionCookieHeader(
  options: BuildSessionCookieOptions,
): string {
  const name = options.name.trim();
  if (!COOKIE_NAME_PATTERN.test(name)) {
    throw new TypeError(`Invalid cookie name: "${options.name}"`);
  }
  const path = options.path ?? "/";
  if (!path.startsWith("/") || /[\r\n;]/.test(path)) {
    throw new TypeError(`Invalid cookie path: "${path}"`);
  }
  const sameSite = options.sameSite ?? "Lax";
  if (sameSite !== "Lax" && sameSite !== "Strict" && sameSite !== "None") {
    throw new TypeError("Invalid cookie SameSite");
  }
  const secure = sameSite === "None" ? true : (options.secure ?? true);
  const httpOnly = options.httpOnly ?? true;

  const parts: string[] = [
    `${name}=${encodeURIComponent(options.value)}`,
    `Path=${path}`,
  ];
  if (options.domain) {
    const domain = options.domain.trim();
    if (/[\r\n;\s]/.test(domain)) {
      throw new TypeError(`Invalid cookie domain: "${options.domain}"`);
    }
    parts.push(`Domain=${domain}`);
  }
  if (options.maxAgeSeconds !== undefined) {
    if (
      !Number.isInteger(options.maxAgeSeconds) ||
      options.maxAgeSeconds < 0
    ) {
      throw new RangeError("maxAgeSeconds must be a non-negative integer");
    }
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  if (httpOnly) parts.push("HttpOnly");
  parts.push(`SameSite=${sameSite}`);
  if (secure) parts.push("Secure");
  if (options.partitioned && secure) parts.push("Partitioned");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(options: {
  readonly name: string;
  readonly path?: string | undefined;
  readonly sameSite?: "None" | "Lax" | "Strict" | undefined;
  readonly secure?: boolean | undefined;
  readonly httpOnly?: boolean | undefined;
  readonly domain?: string | undefined;
}): string {
  return buildSessionCookieHeader({
    ...options,
    value: "",
    maxAgeSeconds: 0,
  });
}

export function extractCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

export function extractBearerToken(
  headers: Pick<Headers, "get">,
): string | null {
  const auth = headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(auth);
  return match?.[1]?.trim() || null;
}

export type DualSessionAuthMethod =
  | "native_session"
  | "better_auth"
  | (string & {});

export interface ResolvedDualSession<TAccount, TSession = unknown> {
  readonly authMethod: DualSessionAuthMethod;
  readonly account: TAccount;
  readonly session: TSession;
  readonly surface?: string | undefined;
  readonly commerceFree?: boolean | undefined;
}

export interface DualSessionResolverOptions<
  TRequest,
  TAccount,
  TSession = unknown,
> {
  /**
   * Primary resolver checked first (e.g. native embedded panel cookie / bearer
   * session minted via signed launch).
   */
  readonly resolvePrimary: (
    request: TRequest,
  ) => Promise<ResolvedDualSession<TAccount, TSession> | null>;
  /**
   * Secondary fallback resolver (e.g. Better Auth web session bridged to the
   * app's account record) consulted when primary returns `null`.
   */
  readonly resolveSecondary: (
    request: TRequest,
  ) => Promise<ResolvedDualSession<TAccount, TSession> | null>;
  readonly onPrimaryError?: ((error: unknown) => void) | undefined;
  readonly onSecondaryError?: ((error: unknown) => void) | undefined;
}

/**
 * Compose two authentication mechanisms (for example, embedded panel sessions
 * alongside Better Auth web sessions) with deterministic precedence and
 * fail-closed error handling.
 */
export function createDualSessionResolver<
  TRequest,
  TAccount,
  TSession = unknown,
>(
  options: DualSessionResolverOptions<TRequest, TAccount, TSession>,
): (request: TRequest) => Promise<ResolvedDualSession<TAccount, TSession> | null> {
  return async (request: TRequest) => {
    try {
      const primary = await options.resolvePrimary(request);
      if (primary) return primary;
    } catch (error) {
      options.onPrimaryError?.(error);
      return null;
    }

    try {
      return await options.resolveSecondary(request);
    } catch (error) {
      options.onSecondaryError?.(error);
      return null;
    }
  };
}
