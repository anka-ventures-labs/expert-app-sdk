import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSameOriginUrl,
  DOMAIN_PROOF_MAX_BODY_BYTES,
  guardedFetch,
  GuardedFetchError,
  isPrivateOrSpecialAddress,
} from "../src/net/guarded-fetch.js";

describe("guarded outbound HTTP (§2.13)", () => {
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === "/redirect-private") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (url.pathname === "/redirect-other") {
        res.writeHead(302, { Location: "https://other.example/evil" });
        res.end();
        return;
      }
      if (url.pathname === "/oversized") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("x".repeat(DOMAIN_PROOF_MAX_BODY_BYTES + 1024));
        return;
      }
      if (url.pathname === "/slow-drip") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("chunk-1\n");
        const timer = setInterval(() => {
          if (!res.destroyed) res.write("drip\n");
        }, 120);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind test server");
    origin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("classifies private, loopback, link-local, metadata, and special-use IPv4/IPv6 addresses", () => {
    for (const addr of [
      "127.0.0.1",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
      "2002::1",
    ]) {
      expect(isPrivateOrSpecialAddress(addr), addr).toBe(true);
    }
    for (const pub of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isPrivateOrSpecialAddress(pub), pub).toBe(false);
    }
  });

  it("refuses HTTP by default and refuses private/DNS-rebinding resolutions", async () => {
    await expect(guardedFetch(`${origin}/ok`)).rejects.toMatchObject({
      code: "endpoint_denied",
    });

    // Mixed public + private DNS answer MUST be rejected
    await expect(
      guardedFetch("https://rebind.example/healthz", {
        lookupImpl: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ code: "private_address_denied" });

    // Rebinding across two calls: first public (fails connect quickly/unused), second private -> refused
    let call = 0;
    const rebindingLookup = async () => {
      call += 1;
      return call === 1
        ? [{ address: "169.254.169.254", family: 4 }]
        : [{ address: "10.0.0.5", family: 4 }];
    };
    await expect(
      guardedFetch("https://rebind2.example/healthz", { lookupImpl: rebindingLookup }),
    ).rejects.toMatchObject({ code: "private_address_denied" });
    await expect(
      guardedFetch("https://rebind2.example/healthz", { lookupImpl: rebindingLookup }),
    ).rejects.toMatchObject({ code: "private_address_denied" });
  });

  it("rejects paths that escape the accepted origin", () => {
    expect(() => buildSameOriginUrl("https://app.example", "//evil.example/path")).toThrow(GuardedFetchError);
    expect(() => buildSameOriginUrl("https://app.example", "https://evil.example/path")).toThrow(GuardedFetchError);
    const valid = buildSameOriginUrl("https://app.example", "/healthz");
    expect(valid.href).toBe("https://app.example/healthz");
  });

  it("never follows redirects and rejects 3xx when rejectRedirects is true", async () => {
    await expect(
      guardedFetch(`${origin}/redirect-private`, {
        allowLoopbackHttp: true,
        rejectRedirects: true,
      }),
    ).rejects.toMatchObject({ code: "redirect_denied" });

    const rawRedirect = await guardedFetch(`${origin}/redirect-other`, {
      allowLoopbackHttp: true,
      rejectRedirects: false,
    });
    expect(rawRedirect.status).toBe(302);
    expect(rawRedirect.headers.get("location")).toBe("https://other.example/evil");
    expect(rawRedirect.redirected).toBe(false);
  });

  it("aborts oversized bodies and slow-drip responses", async () => {
    await expect(
      guardedFetch(`${origin}/oversized`, {
        allowLoopbackHttp: true,
        maxBodyBytes: DOMAIN_PROOF_MAX_BODY_BYTES,
      }),
    ).rejects.toMatchObject({ code: "response_too_large" });

    await expect(
      guardedFetch(`${origin}/slow-drip`, {
        allowLoopbackHttp: true,
        timeoutMs: 250,
      }),
    ).rejects.toMatchObject({ code: "request_timeout" });
  });
});
