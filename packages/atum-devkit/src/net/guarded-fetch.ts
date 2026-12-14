import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as netConnect, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

export const DEFAULT_GUARDED_TIMEOUT_MS = 10_000;
export const DEFAULT_GUARDED_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DOMAIN_PROOF_MAX_BODY_BYTES = 64 * 1024; // 64 KiB

export type GuardedFetchErrorCode =
  | "endpoint_denied"
  | "origin_escape"
  | "private_address_denied"
  | "redirect_denied"
  | "request_timeout"
  | "response_too_large"
  | "dns_failed"
  | "network_error";

export class GuardedFetchError extends Error {
  readonly code: GuardedFetchErrorCode;

  constructor(code: GuardedFetchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GuardedFetchError";
    this.code = code;
  }
}

export interface LookupAddress {
  readonly address: string;
  readonly family?: number | undefined;
}

export type GuardedLookupFn = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface GuardedFetchOptions {
  readonly method?: string | undefined;
  readonly headers?: Record<string, string> | Headers | undefined;
  readonly body?: string | Uint8Array | Buffer | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBodyBytes?: number | undefined;
  /**
   * When true, permits explicit loopback HTTP/HTTPS targets (`127.0.0.1`, `::1`, `localhost`)
   * for local/mock conformance runs. Must remain false for live-probe and domain-proof fetches.
   */
  readonly allowLoopbackHttp?: boolean | undefined;
  /**
   * Redirects are never followed automatically. When true, any 3xx response throws
   * `GuardedFetchError("redirect_denied")`; when false (default), the 3xx response is returned
   * directly so callers can inspect `Location` without following it.
   */
  readonly rejectRedirects?: boolean | undefined;
  /** When set, asserts the resolved request URL stays strictly on this origin. */
  readonly expectedOrigin?: string | undefined;
  /** Injectable DNS resolver for deterministic testing. */
  readonly lookupImpl?: GuardedLookupFn | undefined;
  /** Optional TLS override strictly for self-signed loopback HTTPS tests when allowLoopbackHttp is true. */
  readonly rejectUnauthorized?: boolean | undefined;
}

export interface GuardedFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly url: string;
  readonly headers: Headers;
  readonly bodyBytes: Buffer;
  readonly redirected: false;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function isExplicitLoopbackHost(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function isLoopbackAddress(address: string): boolean {
  if (address === "::1") return true;
  if (isIP(address) === 4) {
    const firstOctet = Number.parseInt(address.split(".")[0] ?? "", 10);
    return firstOctet === 127;
  }
  return false;
}

function ipv6Bytes(address: string): Uint8Array | null {
  const normalized = address.toLowerCase();
  const embeddedIpv4 =
    normalized.lastIndexOf(":") >= 0 && normalized.includes(".")
      ? normalized.slice(normalized.lastIndexOf(":") + 1)
      : null;
  const ipv4 = embeddedIpv4?.split(".").map(Number);
  if (
    ipv4 &&
    (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
  ) {
    return null;
  }
  const source = embeddedIpv4
    ? `${normalized.slice(0, normalized.length - embeddedIpv4.length)}${((ipv4![0]! << 8) | ipv4![1]!).toString(16)}:${((ipv4![2]! << 8) | ipv4![3]!).toString(16)}`
    : normalized;
  const halves = source.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (
    left.some((part) => !/^[0-9a-f]{1,4}$/u.test(part)) ||
    right.some((part) => !/^[0-9a-f]{1,4}$/u.test(part))
  ) {
    return null;
  }
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isPrivateIpv4(bytes: Uint8Array): boolean {
  const [a, b, c] = bytes;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && (b === 0 || b === 168 || b === 2)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0 && c === 113) ||
    a! >= 224
  );
}

/**
 * Returns true if `address` is loopback, private, link-local, metadata, multicast,
 * documentation, tunnel, IPv4-mapped, or otherwise non-publicly-routable.
 */
export function isPrivateOrSpecialAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    return isPrivateIpv4(Uint8Array.from(address.split(".").map(Number)));
  }
  if (version !== 6) return true;
  const bytes = ipv6Bytes(address);
  if (!bytes) return true;
  const firstTenZero = bytes.slice(0, 10).every((part) => part === 0);
  const ipv4Mapped = firstTenZero && bytes[10] === 0xff && bytes[11] === 0xff;
  const ipv4Compatible = bytes.slice(0, 12).every((part) => part === 0);
  if (ipv4Mapped || ipv4Compatible) return true;

  const globalUnicast = (bytes[0]! & 0xe0) === 0x20;
  const documentation =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
  const teredo = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00;
  const benchmarking =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02;
  const automaticMulticastTunnel =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x03;
  const as112 =
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x04 &&
    bytes[4] === 0x01 &&
    bytes[5] === 0x12;
  const orchid =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x10;
  const orchidV2 =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x20;
  const droneRemoteId =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x30;
  const sixToFour = bytes[0] === 0x20 && bytes[1] === 0x02;
  const historicSixBone = bytes[0] === 0x3f && bytes[1] === 0xfe;

  return (
    !globalUnicast ||
    documentation ||
    teredo ||
    benchmarking ||
    automaticMulticastTunnel ||
    as112 ||
    orchid ||
    orchidV2 ||
    droneRemoteId ||
    sixToFour ||
    historicSixBone
  );
}

/**
 * Builds a probe URL strictly anchored to `acceptedOrigin` using `new URL(path, acceptedOrigin)`.
 * Refuses any path or relative reference that switches scheme, host, port, or credentials.
 */
export function buildSameOriginUrl(acceptedOrigin: string, path: string): URL {
  let base: URL;
  try {
    base = new URL(acceptedOrigin);
  } catch (error) {
    throw new GuardedFetchError("endpoint_denied", `Invalid accepted origin: ${acceptedOrigin}`, {
      cause: error,
    });
  }
  if (!base.hostname || base.username || base.password) {
    throw new GuardedFetchError("endpoint_denied", `Accepted origin must not carry credentials: ${acceptedOrigin}`);
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new GuardedFetchError("origin_escape", `Probe path must start with a single "/": ${path}`);
  }
  let resolved: URL;
  try {
    resolved = new URL(path, base.origin);
  } catch (error) {
    throw new GuardedFetchError("origin_escape", `Invalid probe path: ${path}`, { cause: error });
  }
  if (resolved.origin !== base.origin || resolved.username || resolved.password) {
    throw new GuardedFetchError(
      "origin_escape",
      `Probe path "${path}" escaped accepted origin ${base.origin} (resolved to ${resolved.origin})`,
    );
  }
  return resolved;
}

function buildResponseHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return headers;
}

async function resolveWithTimeout(
  hostname: string,
  lookupFn: GuardedLookupFn,
  remainingMs: number,
): Promise<readonly LookupAddress[]> {
  if (remainingMs <= 0) {
    throw new GuardedFetchError("request_timeout", `DNS resolution timed out for ${hostname}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupFn(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new GuardedFetchError("request_timeout", `DNS resolution timed out for ${hostname}`));
        }, remainingMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof GuardedFetchError) throw error;
    throw new GuardedFetchError(
      "dns_failed",
      `DNS lookup failed for ${hostname}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Outbound HTTP client enforcing §2.13 network boundaries:
 * - HTTPS only by default (loopback HTTP allowed ONLY when `allowLoopbackHttp: true`)
 * - Resolves DNS and refuses private, loopback, link-local, metadata, and special-use ranges
 * - Connects directly to the resolved IP with hostname as SNI & Host (defeating DNS rebinding)
 * - Certificate and hostname verification always enabled (unless explicit loopback test override)
 * - Total request timeout (default 10s) covering DNS + TLS/TCP + headers + body stream
 * - Streamed body capped at `maxBodyBytes` (default 1 MiB)
 * - Redirects are never followed automatically
 */
export async function guardedFetch(
  rawUrl: string | URL,
  options: GuardedFetchOptions = {},
): Promise<GuardedFetchResponse> {
  let endpoint: URL;
  try {
    endpoint = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
  } catch (error) {
    throw new GuardedFetchError("endpoint_denied", `Invalid URL: ${String(rawUrl)}`, { cause: error });
  }

  if (!endpoint.hostname || endpoint.username || endpoint.password || endpoint.hash) {
    throw new GuardedFetchError(
      "endpoint_denied",
      `URL must have a host and must not contain credentials or fragment: ${endpoint.href}`,
    );
  }

  if (options.expectedOrigin) {
    const expected = new URL(options.expectedOrigin).origin;
    if (endpoint.origin !== expected) {
      throw new GuardedFetchError(
        "origin_escape",
        `Request origin ${endpoint.origin} does not match expected origin ${expected}`,
      );
    }
  }

  const allowLoopback = options.allowLoopbackHttp === true;
  const isLoopbackTarget = isExplicitLoopbackHost(endpoint.hostname);
  if (endpoint.protocol === "https:") {
    // Allowed
  } else if (endpoint.protocol === "http:" && allowLoopback && isLoopbackTarget) {
    // Explicitly allowed local/mock loopback conformance target
  } else {
    throw new GuardedFetchError(
      "endpoint_denied",
      `Protocol ${endpoint.protocol} for host ${endpoint.hostname} is not permitted (HTTPS required)`,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_GUARDED_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_GUARDED_MAX_BODY_BYTES;
  const startedAt = Date.now();
  const hostname = stripIpv6Brackets(endpoint.hostname);
  const literalIpVersion = isIP(hostname);

  const defaultLookup: GuardedLookupFn = async (host) => lookup(host, { all: true, verbatim: true });
  const lookupFn = options.lookupImpl ?? defaultLookup;

  let addresses: readonly LookupAddress[];
  if (literalIpVersion === 4 || literalIpVersion === 6) {
    addresses = [{ address: hostname, family: literalIpVersion }];
  } else {
    addresses = await resolveWithTimeout(hostname, lookupFn, timeoutMs - (Date.now() - startedAt));
  }

  if (addresses.length === 0) {
    throw new GuardedFetchError("dns_failed", `No addresses resolved for ${hostname}`);
  }

  if (allowLoopback && isLoopbackTarget) {
    if (addresses.some(({ address }) => !isLoopbackAddress(address))) {
      throw new GuardedFetchError(
        "private_address_denied",
        `Loopback host ${hostname} resolved to a non-loopback address`,
      );
    }
  } else {
    for (const { address } of addresses) {
      if (isPrivateOrSpecialAddress(address)) {
        throw new GuardedFetchError(
          "private_address_denied",
          `Host ${hostname} resolved to forbidden private/special address ${address}`,
        );
      }
    }
  }

  const pinned = addresses[0]!;
  const headers = new Headers(options.headers);
  headers.delete("host");
  headers.set("host", endpoint.host);

  const method = (options.method ?? "GET").toUpperCase();
  const secure = endpoint.protocol === "https:";
  const port = endpoint.port ? Number.parseInt(endpoint.port, 10) : secure ? 443 : 80;
  const rejectUnauthorized =
    allowLoopback && isLoopbackTarget && options.rejectUnauthorized === false ? false : true;

  const remainingBeforeConnect = timeoutMs - (Date.now() - startedAt);
  if (remainingBeforeConnect <= 0) {
    throw new GuardedFetchError("request_timeout", `Request timed out before connecting to ${endpoint.href}`);
  }

  return await new Promise<GuardedFetchResponse>((resolveResponse, rejectResponse) => {
    const agent = secure ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false });
    agent.createConnection = () =>
      secure
        ? tlsConnect({
            host: pinned.address,
            port,
            servername: literalIpVersion ? undefined : hostname,
            rejectUnauthorized,
          })
        : netConnect({ host: pinned.address, port });

    let settled = false;
    let incomingRef: IncomingMessage | undefined;

    const cleanup = (): void => {
      clearTimeout(deadlineTimer);
      agent.destroy();
    };

    const fail = (error: GuardedFetchError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      incomingRef?.destroy();
      rejectResponse(error);
    };

    const deadlineTimer = setTimeout(() => {
      fail(new GuardedFetchError("request_timeout", `Request to ${endpoint.href} exceeded ${timeoutMs}ms timeout`));
    }, remainingBeforeConnect);

    const reqHeaders: Record<string, string> = {};
    headers.forEach((value, key) => {
      reqHeaders[key] = value;
    });

    const req = (secure ? httpsRequest : httpRequest)(
      {
        protocol: endpoint.protocol,
        hostname,
        port,
        path: `${endpoint.pathname}${endpoint.search}`,
        method,
        headers: reqHeaders,
        agent,
      },
      (incoming) => {
        incomingRef = incoming;
        const status = incoming.statusCode ?? 500;
        const resHeaders = buildResponseHeaders(incoming.headers);

        if (options.rejectRedirects && status >= 300 && status < 400) {
          const location = resHeaders.get("location") ?? "(missing Location)";
          incoming.resume();
          fail(
            new GuardedFetchError(
              "redirect_denied",
              `redirect HTTP ${status} to ${location} is not permitted for ${endpoint.href}`,
            ),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        incoming.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > maxBodyBytes) {
            fail(
              new GuardedFetchError(
                "response_too_large",
                `Response from ${endpoint.href} exceeded maximum size of ${maxBodyBytes} bytes`,
              ),
            );
            return;
          }
          chunks.push(buf);
        });

        incoming.on("error", (err) => {
          fail(
            new GuardedFetchError(
              "network_error",
              `Response stream error from ${endpoint.href}: ${err.message}`,
              { cause: err },
            ),
          );
        });

        incoming.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          const bodyBytes = Buffer.concat(chunks);
          resolveResponse({
            status,
            ok: status >= 200 && status < 300,
            url: endpoint.href,
            headers: resHeaders,
            bodyBytes,
            redirected: false,
            async text(): Promise<string> {
              return bodyBytes.toString("utf8");
            },
            async json<T = unknown>(): Promise<T> {
              return JSON.parse(bodyBytes.toString("utf8")) as T;
            },
          });
        });
      },
    );

    req.on("error", (err) => {
      fail(
        new GuardedFetchError(
          "network_error",
          `Network error fetching ${endpoint.href}: ${err.message}`,
          { cause: err },
        ),
      );
    });

    const body = options.body;
    if (body === undefined || body === null) {
      req.end();
    } else if (typeof body === "string" || body instanceof Uint8Array || Buffer.isBuffer(body)) {
      req.end(body);
    } else {
      fail(new GuardedFetchError("endpoint_denied", "Unsupported request body type"));
    }
  });
}
