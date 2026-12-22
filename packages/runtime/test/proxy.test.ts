import { describe, expect, it, vi } from "vitest";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createDualSessionResolver,
  exactHttpsOrigin,
  exactOrigin,
  extractBearerToken,
  extractCookieValue,
  requestIsSameOrigin,
  resolveClientIp,
  resolveForwardedOrigin,
} from "../src/proxy.js";

describe("@anka-ventures/expert-runtime/proxy", () => {
  it("validates exact HTTPS origins and optional loopback HTTP origins", () => {
    expect(exactHttpsOrigin("https://app.example.com")).toBe("https://app.example.com");
    expect(exactHttpsOrigin("https://app.example.com/")).toBeNull();
    expect(exactHttpsOrigin("https://app.example.com/path")).toBeNull();
    expect(exactHttpsOrigin("https://user:pass@app.example.com")).toBeNull();
    expect(exactHttpsOrigin("http://localhost:3000")).toBeNull();

    expect(
      exactOrigin("http://127.0.0.1:3100", { allowLoopbackHttp: true }),
    ).toBe("http://127.0.0.1:3100");
    expect(
      exactOrigin("http://evil.example.com", { allowLoopbackHttp: true }),
    ).toBeNull();
  });

  it("handles same-origin checks behind reverse proxies / Cloudflare Tunnel", () => {
    // Direct same-origin request
    expect(
      requestIsSameOrigin(
        new Request("https://app.example.com/api/action", {
          method: "POST",
          headers: { origin: "https://app.example.com" },
        }),
      ),
    ).toBe(true);

    // Cloudflare Tunnel forwarding to local loopback listener
    expect(
      requestIsSameOrigin(
        {
          url: "http://127.0.0.1:3100/api/action",
          headers: new Headers({
            origin: "https://app.example.com",
            "x-forwarded-host": "app.example.com",
          }),
        },
        { configuredOrigin: "https://app.example.com" },
      ),
    ).toBe(true);

    // Spoofed cross-origin rejected even when x-forwarded-host matches
    expect(
      requestIsSameOrigin(
        {
          url: "http://127.0.0.1:3100/api/action",
          headers: new Headers({
            origin: "https://attacker.example",
            "x-forwarded-host": "app.example.com",
          }),
        },
        { configuredOrigin: "https://app.example.com" },
      ),
    ).toBe(false);

    // Absent Origin falls back to sec-fetch-site
    expect(
      requestIsSameOrigin({
        url: "https://app.example.com/api/action",
        headers: new Headers({ "sec-fetch-site": "same-origin" }),
      }),
    ).toBe(true);
    expect(
      requestIsSameOrigin({
        url: "https://app.example.com/api/action",
        headers: new Headers({ "sec-fetch-site": "cross-site" }),
      }),
    ).toBe(false);

    expect(
      resolveForwardedOrigin(
        { url: "http://127.0.0.1:3100/chat", headers: new Headers() },
        { configuredOrigin: "https://app.example.com" },
      ),
    ).toBe("https://app.example.com");
  });

  it("rejects alternate origins, ambiguous proxy chains and invalid configuration", () => {
    const configuredOrigin = "https://app.example.com";
    const request = {
      url: "https://other.example/api/action",
      headers: new Headers({ origin: "https://other.example" }),
    };
    expect(requestIsSameOrigin(request, { configuredOrigin })).toBe(false);
    expect(requestIsSameOrigin(request, { configuredOrigin: "invalid" })).toBe(false);
    expect(() => resolveForwardedOrigin(request, { configuredOrigin: "invalid" })).toThrow();
    request.headers.set("origin", configuredOrigin);
    request.headers.set("x-forwarded-host", "app.example.com, other.example");
    expect(requestIsSameOrigin(request, { configuredOrigin })).toBe(false);
    request.headers.set("origin", "https://other.example/path");
    expect(requestIsSameOrigin(request)).toBe(false);
  });

  it("only trusts explicitly enabled proxy IP headers, prioritizing Cloudflare", () => {
    expect(resolveClientIp(new Headers({
      "cf-connecting-ip": "203.0.113.42", "x-forwarded-for": "198.51.100.7",
    }), { fallback: "127.0.0.1" })).toBe("127.0.0.1");
    expect(
      resolveClientIp(
        new Headers({
          "cf-connecting-ip": "203.0.113.42",
          "x-forwarded-for": "198.51.100.7, 10.0.0.1",
        }),
        { trustCloudflare: true, trustForwardedFor: true },
      ),
    ).toBe("203.0.113.42");

    expect(
      resolveClientIp(
        new Headers({
          "x-forwarded-for": "not-an-ip, 198.51.100.9:54321, 10.0.0.1",
        }),
        { trustForwardedFor: true },
      ),
    ).toBe("198.51.100.9");

    expect(
      resolveClientIp(new Headers({ "x-real-ip": "[2001:db8::1]:443" }), { trustForwardedFor: true }),
    ).toBe("2001:db8::1");

    expect(resolveClientIp(new Headers(), { fallback: "127.0.0.1" })).toBe("127.0.0.1");
  });

  it("builds hardened session cookie headers and enforces Secure with SameSite=None", () => {
    expect(() => buildSessionCookieHeader({
      name: "session", value: "secret", sameSite: "None; Domain=example.com" as "None",
    })).toThrow(/SameSite/);
    const crossSite = buildSessionCookieHeader({
      name: "panel_session",
      value: "tok_123",
      sameSite: "None",
      secure: false, // must still force Secure for SameSite=None
      maxAgeSeconds: 1800,
    });
    expect(crossSite).toBe(
      "panel_session=tok_123; Path=/; Max-Age=1800; HttpOnly; SameSite=None; Secure",
    );

    const localLax = buildSessionCookieHeader({
      name: "web_session",
      value: "a/b",
      sameSite: "Lax",
      secure: false,
    });
    expect(localLax).toBe("web_session=a%2Fb; Path=/; HttpOnly; SameSite=Lax");

    expect(buildClearSessionCookieHeader({ name: "web_session" })).toBe(
      "web_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure",
    );

    expect(extractCookieValue("foo=1; web_session=a%2Fb; bar=2", "web_session")).toBe("a/b");
    expect(
      extractBearerToken(new Headers({ authorization: "Bearer secret_tok" })),
    ).toBe("secret_tok");
  });

  it("composes primary and secondary session resolvers cleanly", async () => {
    const onPrimaryError = vi.fn();
    const resolveSession = createDualSessionResolver<Request, { id: string }, { token: string }>({
      resolvePrimary: async (req) => {
        if (req.headers.get("x-mode") === "boom") throw new Error("primary_down");
        if (req.headers.get("x-mode") === "panel") {
          return {
            authMethod: "native_session",
            account: { id: "acc_panel" },
            session: { token: "p1" },
            surface: "panel",
            commerceFree: true,
          };
        }
        return null;
      },
      resolveSecondary: async (req) => {
        if (req.headers.get("x-web") === "1") {
          return {
            authMethod: "better_auth",
            account: { id: "acc_web" },
            session: { token: "w1" },
            surface: "web",
            commerceFree: false,
          };
        }
        return null;
      },
      onPrimaryError,
    });

    const panelRes = await resolveSession(
      new Request("https://app.example/api/me", { headers: { "x-mode": "panel", "x-web": "1" } }),
    );
    expect(panelRes?.authMethod).toBe("native_session");
    expect(panelRes?.commerceFree).toBe(true);

    const webRes = await resolveSession(
      new Request("https://app.example/api/me", { headers: { "x-web": "1" } }),
    );
    expect(webRes?.authMethod).toBe("better_auth");

    const fallbackAfterError = await resolveSession(
      new Request("https://app.example/api/me", { headers: { "x-mode": "boom", "x-web": "1" } }),
    );
    expect(onPrimaryError).toHaveBeenCalledOnce();
    expect(fallbackAfterError).toBeNull();

    const anonRes = await resolveSession(new Request("https://app.example/api/me"));
    expect(anonRes).toBeNull();
  });
});
