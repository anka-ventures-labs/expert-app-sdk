import { describe, expect, it } from "vitest";
import { findFirstBaseHref, parseHtmlDocument } from "../src/checks/html.js";
import {
  buildBrowserCookieHeader,
  computeDefaultCookiePath,
  hasAnchoredVisibleRestrictionNotice,
  parseSetCookie,
  rfc6265PathMatches,
  scanHtmlForLeaks,
  validateSessionCookieSecurity,
} from "../src/checks/http.js";
import type { ResolvedProtocolInfo } from "../src/protocol.js";

const mockProtocol = {
  api: {
    IOS_COMMERCE_ROUTE_IDS: new Set(["billing", "checkout", "subscribe", "upgrade", "pricing", "plans"]),
    isIosCommerceRoute: (seg: string) =>
      ["billing", "checkout", "subscribe", "upgrade", "pricing", "plans"].includes(seg.toLowerCase()),
    hasIosCommerceSegment: (pathname: string) =>
      pathname
        .toLowerCase()
        .split("/")
        .some((seg) => ["billing", "checkout", "subscribe", "upgrade", "pricing", "plans"].includes(seg)),
  },
} as unknown as ResolvedProtocolInfo;

describe("P1-5 HTML5 parser for H4 visibility and H5 link/base resolution", () => {
  it("parses quoted '>' characters inside attributes without terminating the tag early", () => {
    const htmlWithLeak = `<!doctype html><html><body>
      <a title="2 > 1 and a > b" href="https://evil.example/buy">External</a>
    </body></html>`;
    const leaks = scanHtmlForLeaks(
      htmlWithLeak,
      "library-reader",
      "/reader/library",
      "authenticated",
      "https://app.example.test",
      "http://127.0.0.1:3000",
      mockProtocol,
    );
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.attribute).toBe("a[href]");
    expect(leaks[0]?.target).toBe("https://evil.example/buy");

    const htmlWithNotice = `<!doctype html><html><body>
      <p title="a > b" data-atum-restriction-notice="true">Read-only mode: purchases are unavailable on iOS.</p>
    </body></html>`;
    expect(hasAnchoredVisibleRestrictionNotice(htmlWithNotice)).toBe(true);
  });

  it("honors the FIRST <base href> element per HTML5 spec (never the last)", () => {
    // First <base> points to /checkout/; second <base> tries to reset to /safe/ — FIRST must win!
    const leakFirstHtml = `<!doctype html><html><head>
      <base href="https://app.example.test/checkout/">
      <base href="https://app.example.test/safe/">
    </head><body>
      <a href="plan">Continue</a>
    </body></html>`;
    const doc1 = parseHtmlDocument(leakFirstHtml);
    expect(findFirstBaseHref(doc1)).toBe("https://app.example.test/checkout/");
    const leaks1 = scanHtmlForLeaks(
      leakFirstHtml,
      "library-reader",
      "/reader/library",
      "authenticated",
      "https://app.example.test",
      "http://127.0.0.1:3000",
      mockProtocol,
    );
    expect(leaks1.some((l) => l.attribute === "base[href]" && l.reason.includes("ios_commerce_link"))).toBe(true);
    expect(leaks1.some((l) => l.attribute === "a[href]" && l.reason.includes("/checkout/plan"))).toBe(true);

    // First <base> points to safe same-origin path; later <base> is ignored by HTML5 browsers!
    const safeFirstHtml = `<!doctype html><html><head>
      <base href="https://app.example.test/reader/">
      <base href="https://evil.example.test/checkout/">
    </head><body>
      <a href="library">Library</a>
    </body></html>`;
    const doc2 = parseHtmlDocument(safeFirstHtml);
    expect(findFirstBaseHref(doc2)).toBe("https://app.example.test/reader/");
    const leaks2 = scanHtmlForLeaks(
      safeFirstHtml,
      "library-reader",
      "/reader/library",
      "authenticated",
      "https://app.example.test",
      "http://127.0.0.1:3000",
      mockProtocol,
    );
    expect(leaks2).toEqual([]);
  });

  it("fails H4 when the notice is inside a hidden ancestor or inert <template>", () => {
    const hiddenCases = [
      `<div hidden><p data-atum-restriction-notice="true">Read-only mode: purchases are unavailable.</p></div>`,
      `<section aria-hidden="true"><p data-atum-restriction-notice="true">Read-only mode: purchases are unavailable.</p></section>`,
      `<div style="display: none"><p data-atum-restriction-notice="true">Read-only mode: purchases are unavailable.</p></div>`,
      `<div style="color: red; visibility: hidden !important"><aside role="note">Read-only mode: plan changes unavailable.</aside></div>`,
      `<template><p data-atum-restriction-notice="true">Read-only mode: purchases are unavailable.</p></template>`,
      `<div><p data-atum-restriction-notice="true"><span style="display:none">Read-only mode: purchases are unavailable.</span></p></div>`,
    ];
    for (const html of hiddenCases) {
      expect(hasAnchoredVisibleRestrictionNotice(`<!doctype html><html><body>${html}</body></html>`), html).toBe(false);
    }
  });

  it("passes H4 when a visible restriction notice is nested inside parent containers", () => {
    const nestedHtml = `<!doctype html><html><body>
      <div class="shell">
        <div class="panel">
          <section class="card">
            <div class="banner" data-atum-restriction-notice="true">
              <p>Read-only mode: purchases and account plan changes are unavailable on this reviewed reader.</p>
            </div>
          </section>
        </div>
      </div>
    </body></html>`;
    expect(hasAnchoredVisibleRestrictionNotice(nestedHtml)).toBe(true);
  });
});

describe("P1-3 RFC 6265 cookie default-path, path-match, and __Host- / __Secure- prefixes", () => {
  it("computes RFC 6265 default-path from the launch request URL path instead of '/'", () => {
    expect(computeDefaultCookiePath("/atum/launch/panel")).toBe("/atum/launch");
    expect(computeDefaultCookiePath("/atum/launch")).toBe("/atum");
    expect(computeDefaultCookiePath("/launch")).toBe("/");
    expect(computeDefaultCookiePath("/")).toBe("/");

    const omittedPath = parseSetCookie("atum_session=abc; HttpOnly; Secure; SameSite=Lax", "/atum/launch")!;
    expect(omittedPath.path).toBe("/atum");
    expect(omittedPath.explicitPath).toBeNull();
    // Cookie defaulted to /atum MUST NOT be sent to /library or /atum-other!
    expect(buildBrowserCookieHeader([omittedPath], "https://app.example.test", "/library")).toBeUndefined();
    expect(buildBrowserCookieHeader([omittedPath], "https://app.example.test", "/atum-other")).toBeUndefined();
    expect(buildBrowserCookieHeader([omittedPath], "https://app.example.test", "/atum/panel")).toBe("atum_session=abc");
    expect(validateSessionCookieSecurity([omittedPath], "https://app.example.test", "/library").length).toBeGreaterThan(0);
  });

  it("enforces RFC 6265 path-match and __Host- / __Secure- prefix rules", () => {
    expect(rfc6265PathMatches("/atum", "/atum")).toBe(true);
    expect(rfc6265PathMatches("/atum/panel", "/atum")).toBe(true);
    expect(rfc6265PathMatches("/atum-panel", "/atum")).toBe(false);
    expect(rfc6265PathMatches("/library", "/")).toBe(true);

    // __Host- requires Secure, HTTPS origin, NO Domain, and explicit Path=/
    const hostValid = parseSetCookie("__Host-sid=123; Path=/; HttpOnly; Secure; SameSite=Lax", "/atum/launch")!;
    expect(buildBrowserCookieHeader([hostValid], "https://app.example.test", "/library")).toBe("__Host-sid=123");
    expect(validateSessionCookieSecurity([hostValid], "https://app.example.test", "/library")).toEqual([]);

    const hostWithDomain = parseSetCookie(
      "__Host-sid=123; Path=/; Domain=app.example.test; HttpOnly; Secure; SameSite=Lax",
      "/atum/launch",
    )!;
    expect(buildBrowserCookieHeader([hostWithDomain], "https://app.example.test", "/library")).toBeUndefined();
    expect(validateSessionCookieSecurity([hostWithDomain], "https://app.example.test", "/library").join(" ")).toContain("Domain");

    const hostMissingExplicitRootPath = parseSetCookie(
      "__Host-sid=123; HttpOnly; Secure; SameSite=Lax",
      "/launch",
    )!;
    expect(buildBrowserCookieHeader([hostMissingExplicitRootPath], "https://app.example.test", "/library")).toBeUndefined();
    expect(validateSessionCookieSecurity([hostMissingExplicitRootPath], "https://app.example.test", "/library").join(" ")).toContain("Path=/");

    // __Secure- requires Secure on an HTTPS origin
    const secureNoAttr = parseSetCookie("__Secure-sid=123; Path=/; HttpOnly; SameSite=Lax", "/atum/launch")!;
    expect(buildBrowserCookieHeader([secureNoAttr], "https://app.example.test", "/library")).toBeUndefined();
    expect(validateSessionCookieSecurity([secureNoAttr], "https://app.example.test", "/library").join(" ")).toContain("__Secure-");
  });

  it("applies Set-Cookie mutations in response order so a later deletion clears an earlier cookie (Sol R3 P1-3)", () => {
    const set = parseSetCookie("atum_session=live-token; Path=/; HttpOnly; Secure; SameSite=Lax", "/atum/launch")!;
    const clear = parseSetCookie("atum_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax", "/atum/launch")!;
    expect(buildBrowserCookieHeader([set, clear], "https://app.example.test", "/library")).toBeUndefined();
    expect(validateSessionCookieSecurity([set, clear], "https://app.example.test", "/library").join(" ")).toContain("cleared or expired");

    // Re-setting after deletion restores the cookie with the latest value
    const reset = parseSetCookie("atum_session=fresh-token; Path=/; HttpOnly; Secure; SameSite=Lax", "/atum/launch")!;
    expect(buildBrowserCookieHeader([set, clear, reset], "https://app.example.test", "/library")).toBe("atum_session=fresh-token");
  });
});

describe("Sol R3 P1-5 HTML5 empty first <base href> and named character references", () => {
  it("honors an empty first <base href=\"\"> and ignores any later <base href>", () => {
    const doc = parseHtmlDocument(
      '<html><head><base href=""><base href="https://evil.example.test/"></head><body><a href="docs/guide">Guide</a></body></html>',
    );
    expect(findFirstBaseHref(doc)).toBe("");
    const leaks = scanHtmlForLeaks(
      '<html><head><base href=""><base href="https://evil.example.test/"></head><body><a href="docs/guide">Guide</a></body></html>',
      "library-reader",
      "/reader/library",
      "authenticated",
      "https://starter.atum-app.example",
      "http://127.0.0.1:4300",
      mockProtocol,
    );
    expect(leaks).toEqual([]);
  });

  it("decodes URL-relevant HTML5 named character references such as &colon; in href attributes", () => {
    const leaks = scanHtmlForLeaks(
      '<html><body><a href="https&colon;//evil.example.test/out">Escape</a></body></html>',
      "library-reader",
      "/reader/library",
      "authenticated",
      "https://starter.atum-app.example",
      "http://127.0.0.1:4300",
      mockProtocol,
    );
    expect(leaks.length).toBeGreaterThan(0);
    expect(leaks.some((l) => l.reason.startsWith("off_origin_target") && l.target.includes("evil.example.test"))).toBe(true);
  });
});
