/**
 * Standards-aligned, zero-dependency HTML5 tokenizer and DOM tree builder for devkit H4 & H5 checks.
 * Handles:
 *  - Quoted attributes containing `>` or `<` (HTML5 §13.2.5.36–37)
 *  - Duplicate attribute precedence (first occurrence wins, HTML5 §13.2.5.33)
 *  - Comments (`<!-- ... -->`, `<!-->`, `<!--->`) and `<!DOCTYPE ...>`
 *  - Rawtext / script data states (`<script>`, `<style>`, `<noscript>`, `<iframe>`, etc.)
 *  - Void elements and optional end-tag auto-closing (`<p>`, `<li>`, `<head>`, etc.)
 *  - Inert `<template>` subtrees and ancestor visibility inheritance (`hidden`, `aria-hidden="true"`,
 *    inline `style` `display:none` / `visibility:hidden` / `visibility:collapse`)
 *  - First `<base href="...">` element resolution per HTML5 §4.2.3
 */

export interface HtmlDocumentNode {
  readonly kind: "document";
  readonly children: HtmlNode[];
}

export interface HtmlElementNode {
  readonly kind: "element";
  readonly tagName: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: HtmlNode[];
  readonly parent: HtmlDocumentNode | HtmlElementNode;
}

export interface HtmlTextNode {
  readonly kind: "text";
  readonly data: string;
  readonly parent: HtmlDocumentNode | HtmlElementNode;
}

export type HtmlNode = HtmlElementNode | HtmlTextNode;

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAWTEXT_ELEMENTS = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);

const RCDATA_ELEMENTS = new Set(["title", "textarea"]);

const INERT_OR_NON_RENDERED_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "title",
  "meta",
  "link",
]);

const P_CLOSING_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dialog",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

const HTML5_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  AMP: "&",
  quot: '"',
  QUOT: '"',
  apos: "'",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  nbsp: "\u00a0",
  colon: ":",
  sol: "/",
  bsol: "\\",
  tab: "\t",
  Tab: "\t",
  newline: "\n",
  NewLine: "\n",
  period: ".",
  num: "#",
  quest: "?",
  equals: "=",
  plus: "+",
  percnt: "%",
  commat: "@",
  semi: ";",
  excl: "!",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  tilde: "~",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
  comma: ",",
  dollar: "$",
  ast: "*",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-f]+);|#([0-9]+);|([A-Za-z][A-Za-z0-9]+);)/gu,
    (full, hex?: string, dec?: string, named?: string) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (named) {
        const mapped = HTML5_NAMED_ENTITIES[named] ?? HTML5_NAMED_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return full;
    },
  );
}

function findRawtextEnd(html: string, startPos: number, tagName: string): { textEnd: number; nextPos: number } {
  const needle = `</${tagName}`;
  const lower = html.toLowerCase();
  let searchFrom = startPos;
  while (searchFrom < html.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) {
      return { textEnd: html.length, nextPos: html.length };
    }
    const afterName = idx + needle.length;
    const nextCh = html[afterName];
    if (nextCh === ">" || nextCh === "/" || isAsciiWhitespace(nextCh)) {
      const closeGt = html.indexOf(">", afterName);
      return {
        textEnd: idx,
        nextPos: closeGt === -1 ? html.length : closeGt + 1,
      };
    }
    searchFrom = afterName;
  }
  return { textEnd: html.length, nextPos: html.length };
}

function autoCloseBeforeStartTag(stack: (HtmlDocumentNode | HtmlElementNode)[], nextTag: string): void {
  const top = stack[stack.length - 1];
  if (!top || top.kind !== "element") return;

  if (nextTag === "body" && top.tagName === "head") {
    stack.pop();
    return;
  }
  if (P_CLOSING_TAGS.has(nextTag) && top.tagName === "p") {
    stack.pop();
    return;
  }
  if (nextTag === "li" && top.tagName === "li") {
    stack.pop();
    return;
  }
  if ((nextTag === "dt" || nextTag === "dd") && (top.tagName === "dt" || top.tagName === "dd")) {
    stack.pop();
    return;
  }
  if ((nextTag === "td" || nextTag === "th" || nextTag === "tr") && (top.tagName === "td" || top.tagName === "th")) {
    stack.pop();
    if (nextTag === "tr") {
      const nextTop = stack[stack.length - 1];
      if (nextTop && nextTop.kind === "element" && nextTop.tagName === "tr") {
        stack.pop();
      }
    }
    return;
  }
  if (nextTag === "tr" && top.tagName === "tr") {
    stack.pop();
  }
}

export function parseHtmlDocument(html: string): HtmlDocumentNode {
  const doc: HtmlDocumentNode = { kind: "document", children: [] };
  const stack: (HtmlDocumentNode | HtmlElementNode)[] = [doc];
  const len = html.length;
  let pos = 0;

  const appendText = (raw: string, decode: boolean): void => {
    if (!raw) return;
    const parent = stack[stack.length - 1]!;
    parent.children.push({
      kind: "text",
      data: decode ? decodeHtmlEntities(raw) : raw,
      parent,
    });
  };

  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      appendText(html.slice(pos), true);
      break;
    }
    if (lt > pos) {
      appendText(html.slice(pos, lt), true);
    }

    // Comment or markup declaration (`<!-- ... -->`, `<!DOCTYPE ...>`, `<![CDATA[...]]>`)
    if (html.startsWith("<!--", lt)) {
      if (html.startsWith("<!-->", lt)) {
        pos = lt + 5;
        continue;
      }
      if (html.startsWith("<!--->", lt)) {
        pos = lt + 6;
        continue;
      }
      const commentEnd = html.indexOf("-->", lt + 4);
      pos = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const declEnd = html.indexOf(">", lt + 2);
      pos = declEnd === -1 ? len : declEnd + 1;
      continue;
    }

    // End tag (`</tagName ...>`)
    if (html[lt + 1] === "/") {
      let cursor = lt + 2;
      if (!isAsciiAlpha(html[cursor])) {
        // Bogus comment per HTML5 §13.2.5.7
        const bogusEnd = html.indexOf(">", cursor);
        pos = bogusEnd === -1 ? len : bogusEnd + 1;
        continue;
      }
      const nameStart = cursor;
      while (cursor < len && !isAsciiWhitespace(html[cursor]) && html[cursor] !== ">" && html[cursor] !== "/") {
        cursor += 1;
      }
      const endTagName = html.slice(nameStart, cursor).toLowerCase();
      const closeGt = html.indexOf(">", cursor);
      pos = closeGt === -1 ? len : closeGt + 1;

      // Pop up to matching open element (do not cross a <template> boundary unless closing <template>).
      for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
        const node = stack[idx] as HtmlElementNode;
        if (node.tagName === endTagName) {
          stack.length = idx;
          break;
        }
        if (node.tagName === "template") {
          break;
        }
      }
      continue;
    }

    // Start tag (`<tagName ...>`)
    if (!isAsciiAlpha(html[lt + 1])) {
      appendText("<", false);
      pos = lt + 1;
      continue;
    }

    let cursor = lt + 1;
    const nameStart = cursor;
    while (cursor < len && !isAsciiWhitespace(html[cursor]) && html[cursor] !== ">" && html[cursor] !== "/") {
      cursor += 1;
    }
    const tagName = html.slice(nameStart, cursor).toLowerCase();
    const attrs = new Map<string, string>();
    let selfClosing = false;

    while (cursor < len) {
      while (cursor < len && isAsciiWhitespace(html[cursor])) cursor += 1;
      if (cursor >= len) break;

      const ch = html[cursor];
      if (ch === ">") {
        cursor += 1;
        break;
      }
      if (ch === "/") {
        if (html[cursor + 1] === ">") {
          selfClosing = true;
          cursor += 2;
          break;
        }
        cursor += 1;
        continue;
      }

      // Attribute name
      const attrStart = cursor;
      while (
        cursor < len &&
        !isAsciiWhitespace(html[cursor]) &&
        html[cursor] !== "=" &&
        html[cursor] !== ">" &&
        html[cursor] !== "/"
      ) {
        cursor += 1;
      }
      const attrName = html.slice(attrStart, cursor).toLowerCase();
      while (cursor < len && isAsciiWhitespace(html[cursor])) cursor += 1;

      let attrVal = "";
      if (html[cursor] === "=") {
        cursor += 1;
        while (cursor < len && isAsciiWhitespace(html[cursor])) cursor += 1;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const valStart = cursor;
          const closeQuote = html.indexOf(quote, cursor);
          if (closeQuote === -1) {
            attrVal = html.slice(valStart);
            cursor = len;
          } else {
            attrVal = html.slice(valStart, closeQuote);
            cursor = closeQuote + 1;
          }
        } else {
          const valStart = cursor;
          while (cursor < len && !isAsciiWhitespace(html[cursor]) && html[cursor] !== ">") {
            cursor += 1;
          }
          attrVal = html.slice(valStart, cursor);
        }
      }

      // HTML5 §13.2.5.33: keep the FIRST occurrence of a duplicate attribute name.
      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, decodeHtmlEntities(attrVal).trim());
      }
    }

    pos = cursor;
    autoCloseBeforeStartTag(stack, tagName);

    const parent = stack[stack.length - 1]!;
    const element: HtmlElementNode = {
      kind: "element",
      tagName,
      attrs,
      children: [],
      parent,
    };
    parent.children.push(element);

    if (VOID_ELEMENTS.has(tagName)) {
      continue;
    }

    if (RAWTEXT_ELEMENTS.has(tagName) || RCDATA_ELEMENTS.has(tagName)) {
      const { textEnd, nextPos } = findRawtextEnd(html, pos, tagName);
      const rawContent = html.slice(pos, textEnd);
      if (rawContent.length > 0) {
        element.children.push({
          kind: "text",
          data: RCDATA_ELEMENTS.has(tagName) ? decodeHtmlEntities(rawContent) : rawContent,
          parent: element,
        });
      }
      pos = nextPos;
      continue;
    }

    // In HTML5, non-foreign elements ignore `/>` self-closing syntax except for void elements;
    // however SVG/MathML foreign elements (like `<path .../>`) are self-closing.
    const insideForeign = stack.some(
      (n) => n.kind === "element" && (n.tagName === "svg" || n.tagName === "math"),
    );
    if (selfClosing && (insideForeign || tagName === "svg" || tagName === "math")) {
      continue;
    }

    stack.push(element);
  }

  return doc;
}

export function isInertOrNonRenderedTag(tagName: string): boolean {
  return INERT_OR_NON_RENDERED_TAGS.has(tagName);
}

function hasHiddenInlineStyle(styleValue: string | undefined): boolean {
  if (!styleValue) return false;
  for (const decl of styleValue.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl
      .slice(colon + 1)
      .replace(/!important\b/giu, "")
      .trim()
      .toLowerCase();
    if (prop === "display" && val === "none") return true;
    if (prop === "visibility" && (val === "hidden" || val === "collapse")) return true;
  }
  return false;
}

export function isElementHidden(el: HtmlElementNode): boolean {
  if (el.attrs.has("hidden")) return true;
  if (el.attrs.get("aria-hidden")?.toLowerCase() === "true") return true;
  if (hasHiddenInlineStyle(el.attrs.get("style"))) return true;
  return false;
}

export function walkHtmlElements(
  root: HtmlDocumentNode | HtmlElementNode,
  visitor: (el: HtmlElementNode) => boolean | void,
  options: { readonly skipTemplate?: boolean | undefined; readonly skipHidden?: boolean | undefined } = {},
): void {
  function visit(node: HtmlNode): void {
    if (node.kind !== "element") return;
    if (options.skipTemplate && node.tagName === "template") return;
    if (options.skipHidden && (isInertOrNonRenderedTag(node.tagName) || isElementHidden(node))) return;
    const descend = visitor(node);
    if (descend === false) return;
    for (const child of node.children) {
      visit(child);
    }
  }

  for (const child of root.children) {
    visit(child);
  }
}

export function collectVisibleText(el: HtmlElementNode): string {
  const parts: string[] = [];
  function gather(node: HtmlNode): void {
    if (node.kind === "text") {
      parts.push(node.data);
      return;
    }
    if (isInertOrNonRenderedTag(node.tagName) || isElementHidden(node)) return;
    for (const child of node.children) {
      gather(child);
    }
  }
  for (const child of el.children) {
    gather(child);
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim();
}

/**
 * Returns the `href` of the FIRST `<base>` element with an `href` attribute in tree order
 * (skipping inert `<template>` subtrees), per HTML5 §4.2.3.
 */
export function findFirstBaseHref(doc: HtmlDocumentNode): string | null {
  let firstHref: string | null = null;
  walkHtmlElements(
    doc,
    (el) => {
      if (firstHref !== null) return false;
      if (el.tagName === "base") {
        const href = el.attrs.get("href");
        if (href !== undefined) {
          firstHref = href;
          return false;
        }
      }
      return undefined;
    },
    { skipTemplate: true },
  );
  return firstHref;
}
