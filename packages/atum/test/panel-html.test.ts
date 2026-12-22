import { describe, expect, it } from "vitest";
import {
  assertNoCommerceWords,
  buildPanelCsp,
  computeStyleSha256,
  createPanelHtmlResponse,
  escapeHtml,
  findForbiddenCommerceWords,
  html,
  panelDataAttributes,
  renderPanelDocument,
} from "../src/panel-html.js";

describe("zero-JS strict-CSP panel-html helper", () => {
  it("escapes dynamic interpolations while composing SafeHtml fragments", () => {
    const untrusted = '<script>alert("xss")</script>';
    const fragment = html`<p>${untrusted}</p>`;
    const outer = html`<section>${fragment}</section>`;
    expect(outer.value).toBe(
      "<section><p>&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;</p></section>",
    );
    expect(escapeHtml("`a'&\"<>")).toBe("&#96;a&#39;&amp;&quot;&lt;&gt;");
  });

  it("pins exact style SHA-256 and Atum frame-ancestors in CSP with zero scripts", () => {
    const css = "body{margin:0;color:#111}";
    const hash = computeStyleSha256(css);
    const csp = buildPanelCsp({ css });

    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`style-src ${hash}`);
    expect(csp).toContain(
      "frame-ancestors 'self' https://atumplatform.com https://*.atumplatform.com",
    );
    expect(csp).not.toContain("script-src");

    const attrs = panelDataAttributes({
      route: "settings",
      accountState: "linked",
      protectedMarker: "marker-123",
    });
    const doc = renderPanelDocument({
      title: "Settings",
      css,
      body: html`<main${attrs}><h1>Privacy settings</h1></main>`,
    });

    expect(doc.html).toContain('data-atum-route="settings"');
    expect(doc.html).toContain('data-atum-account-state="linked"');
    expect(doc.html).toContain('data-atum-settings-state="linked"');
    expect(doc.html).toContain('data-atum-protected-content="true"');
    expect(doc.html).toContain('data-atum-protected-marker="marker-123"');
    expect(doc.html).not.toContain("<script");

    const resp = createPanelHtmlResponse(200, doc);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-security-policy")).toBe(csp);
    expect(resp.headers.get("cache-control")).toBe("no-store");
    expect(resp.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("keeps the stylesheet inside its hash-pinned element", () => {
    const page = { title: "Test", body: html`<main></main>` };
    expect(() => renderPanelDocument({ ...page, css: "</STYLE ><form>" })).toThrow();
    const doc = renderPanelDocument({ ...page, css: "body{\r\nmargin:0}" });
    expect(doc.csp).toContain(computeStyleSha256("body{\nmargin:0}"));
  });

  it("detects forbidden commerce words in visible copy while ignoring CSS blocks", () => {
    const clean =
      "<style>.checkout{display:none}</style><main><h1>Account status</h1><p>Linked cleanly.</p></main>";
    expect(findForbiddenCommerceWords(clean)).toEqual([]);
    expect(() => assertNoCommerceWords(clean)).not.toThrow();

    const dirtyEn = "<main><button>Proceed to Checkout</button></main>";
    expect(() => assertNoCommerceWords(dirtyEn)).toThrow(/Checkout/i);

    const dirtyVi = "<main><p>Vui lòng nạp tiền để tiếp tục</p></main>";
    expect(() => assertNoCommerceWords(dirtyVi)).toThrow(/nạp tiền/i);
  });
});
