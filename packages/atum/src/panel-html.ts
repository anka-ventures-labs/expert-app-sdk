import { createHash } from "node:crypto";

const HTML_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
});

/** Escape dynamic text or attribute values for HTML output. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/** Marker wrapper for already-escaped HTML fragments produced by `html` or `rawHtml`. */
export class SafeHtml {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  toString(): string {
    return this.value;
  }
}

/** Wrap trusted static markup as `SafeHtml`. Never pass untrusted user input here. */
export function rawHtml(value: string): SafeHtml {
  return new SafeHtml(value);
}

export type HtmlPart =
  | SafeHtml
  | string
  | number
  | null
  | undefined
  | false
  | readonly HtmlPart[];

function renderPart(part: HtmlPart): string {
  if (part === null || part === undefined || part === false) return "";
  if (part instanceof SafeHtml) return part.value;
  if (Array.isArray(part)) {
    return (part as readonly HtmlPart[]).map(renderPart).join("");
  }
  return escapeHtml(part);
}

/**
 * Tagged template literal that escapes every interpolation unless it is a `SafeHtml`
 * instance produced by `html` or `rawHtml`.
 */
export function html(
  strings: TemplateStringsArray,
  ...parts: readonly HtmlPart[]
): SafeHtml {
  let out = strings[0] ?? "";
  for (let i = 0; i < parts.length; i += 1) {
    out += renderPart(parts[i]) + (strings[i + 1] ?? "");
  }
  return new SafeHtml(out);
}

export const DEFAULT_PANEL_FRAME_ANCESTORS = Object.freeze([
  "'self'",
  "https://atumplatform.com",
  "https://*.atumplatform.com",
] as const);

/** Compute the CSP hash token (`'sha256-...'`) for an inline `<style>` block. */
export function computeStyleSha256(css: string): string {
  const digest = createHash("sha256").update(css, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

export interface BuildPanelCspOptions {
  /** Exact inline CSS string placed inside `<style>...</style>`. */
  readonly css?: string | undefined;
  readonly imgSrc?: readonly string[] | undefined;
  readonly fontSrc?: readonly string[] | undefined;
  readonly formAction?: readonly string[] | undefined;
  readonly frameAncestors?: readonly string[] | undefined;
}

/**
 * Build a zero-JS strict Content-Security-Policy header for embedded Atum panels:
 * - `default-src 'none'` (zero `<script>`, zero XHR/fetch)
 * - `style-src 'sha256-...'` pinned to the exact inline stylesheet
 * - `frame-ancestors 'self' https://atumplatform.com https://*.atumplatform.com`
 */
export function buildPanelCsp(options: BuildPanelCspOptions = {}): string {
  const directives: string[] = ["default-src 'none'"];
  if (options.css !== undefined && options.css.length > 0) {
    directives.push(`style-src ${computeStyleSha256(options.css)}`);
  }
  directives.push(`img-src ${(options.imgSrc ?? ["'self'"]).join(" ")}`);
  if (options.fontSrc && options.fontSrc.length > 0) {
    directives.push(`font-src ${options.fontSrc.join(" ")}`);
  }
  directives.push(`form-action ${(options.formAction ?? ["'self'"]).join(" ")}`);
  directives.push("base-uri 'none'");
  const ancestors = options.frameAncestors ?? DEFAULT_PANEL_FRAME_ANCESTORS;
  directives.push(`frame-ancestors ${ancestors.join(" ")}`);
  return directives.join("; ");
}

export function buildPanelSecurityHeaders(csp: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": csp,
    "x-robots-tag": "noindex, nofollow",
  };
}

export type PanelAccountState = "guest" | "linked" | "disconnected" | "expired";

export interface PanelDataAttributesInput {
  readonly route: string;
  readonly accountState?: PanelAccountState | null | undefined;
  readonly protectedContent?: boolean | undefined;
  readonly protectedMarker?: string | null | undefined;
  readonly linkStatus?: "completed" | "cancelled" | null | undefined;
  readonly extra?: Readonly<Record<string, string>> | undefined;
}

/**
 * Emit standard `data-atum-*` attributes for Atum conformance probes and tests.
 */
export function panelDataAttributes(input: PanelDataAttributesInput): SafeHtml {
  let out = ` data-atum-route="${escapeHtml(input.route)}"`;
  if (input.accountState) {
    out += ` data-atum-account-state="${escapeHtml(input.accountState)}"`;
    if (input.route === "settings") {
      out += ` data-atum-settings-state="${escapeHtml(input.accountState)}"`;
    }
  }
  if (input.protectedContent || input.accountState === "linked") {
    out += ' data-atum-protected-content="true"';
    if (input.protectedMarker) {
      out += ` data-atum-protected-marker="${escapeHtml(input.protectedMarker)}"`;
    }
  }
  if (input.linkStatus) {
    out += ` data-atum-link-status="${escapeHtml(input.linkStatus)}"`;
  }
  if (input.extra) {
    for (const [key, value] of Object.entries(input.extra)) {
      if (!/^[a-z][a-z0-9-]{0,63}$/u.test(key)) {
        throw new TypeError(`Invalid data attribute suffix: "${key}"`);
      }
      out += ` data-atum-${key}="${escapeHtml(value)}"`;
    }
  }
  return new SafeHtml(out);
}

export interface RenderPanelDocumentOptions {
  readonly title: string;
  readonly body: SafeHtml;
  readonly css?: string | undefined;
  readonly lang?: string | undefined;
  readonly cspOptions?: Omit<BuildPanelCspOptions, "css"> | undefined;
}

export interface RenderedPanelDocument {
  readonly html: string;
  readonly csp: string;
  readonly headers: Record<string, string>;
}

/**
 * Render a complete zero-JS HTML5 document with hash-pinned `<style>` CSP and
 * standard anti-cache / referrer / frame-ancestors security headers.
 */
export function renderPanelDocument(
  options: RenderPanelDocumentOptions,
): RenderedPanelDocument {
  const css = (options.css ?? "").replace(/\r\n?/g, "\n");
  if (/<\/style[\t\n\f />]/i.test(css)) throw new TypeError("Unexpected HTML end tag in panel CSS");
  const lang = options.lang ?? "en";
  const csp = buildPanelCsp({ ...options.cspOptions, css });
  const doc = html`<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${options.title}</title>
${css ? html`<style>${rawHtml(css)}</style>` : ""}
</head>
<body>
${options.body}
</body>
</html>`;

  return {
    html: doc.value,
    csp,
    headers: buildPanelSecurityHeaders(csp),
  };
}

export function createPanelHtmlResponse(
  status: number,
  document: Pick<RenderedPanelDocument, "html" | "headers">,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(document.headers);
  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, key) => {
      headers.append(key, value);
    });
  }
  return new Response(document.html, { status, headers });
}

/**
 * Default commerce wording patterns checked on commerce-free embedded Atum panel
 * surfaces (Atum H4/H5). Covers common English and Vietnamese commerce copy.
 */
export const DEFAULT_FORBIDDEN_COMMERCE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bcheckout\b/iu,
  /\btop[- ]?up\b/iu,
  /\bsubscribe\b/iu,
  /\bsubscription\b/iu,
  /\bupgrade\s+plan\b/iu,
  /\bpricing\b/iu,
  /\bcredit\s+card\b/iu,
  /\bbuy\s+now\b/iu,
  /\bnạp\s+tiền\b/iu,
  /\bthanh\s+toán\b/iu,
  /\bmua\s+gói\b/iu,
  /\bnâng\s+cấp\s+gói\b/iu,
]);

function stripHtmlTagsAndStyles(markup: string): string {
  return markup
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Scan rendered HTML or plain text for commerce copy prohibited on embedded
 * Atum panel / reader surfaces. Returns matched phrases.
 */
export function findForbiddenCommerceWords(
  htmlOrText: string,
  extraPatterns: readonly RegExp[] = [],
): readonly string[] {
  const visible = stripHtmlTagsAndStyles(htmlOrText);
  const patterns = [...DEFAULT_FORBIDDEN_COMMERCE_PATTERNS, ...extraPatterns];
  const matches: string[] = [];
  for (const pattern of patterns) {
    const found = pattern.exec(visible);
    if (found) matches.push(found[0]);
  }
  return matches;
}

/**
 * Assertion helper for unit/conformance tests verifying an embedded panel
 * surface contains no commerce copy.
 */
export function assertNoCommerceWords(
  htmlOrText: string,
  extraPatterns: readonly RegExp[] = [],
): void {
  const matches = findForbiddenCommerceWords(htmlOrText, extraPatterns);
  if (matches.length > 0) {
    throw new Error(
      `Forbidden commerce copy detected on embedded panel surface: ${matches.join(", ")}`,
    );
  }
}
