import { findCredentialLeak } from "./credential-scan.js";
import type { AppCapabilities, AppLocale } from "./capabilities.js";
import { DEFAULT_NAVIGATE_TOOL_NAME } from "./capabilities.js";
import {
  ACTION_COMPLETION,
  ACTION_COMPLETION_WORDS,
  ACTION_CONDITIONAL,
  ACTION_NEGATION,
  DEFAULT_CLAIM_LEXICON,
  GENERIC_COMPLETION,
  wholeWord,
  type ClaimLexicon,
} from "./server-truth-lexicon.js";

export { findCredentialLeak } from "./credential-scan.js";
export { DEFAULT_CLAIM_LEXICON, wholeWord, type ClaimLexicon } from "./server-truth-lexicon.js";

export interface PurchaseFacts {
  readonly paidAmounts: readonly number[];
  readonly grantCounts: readonly number[];
  readonly orderCodes: readonly string[];
  readonly paidProducts: readonly string[];
}

export interface PurchaseClaimPatterns {
  readonly payVerb: string;
  readonly productVerb: string;
  readonly creditVerb: string;
  readonly productActivated: string;
  readonly appContext: string;
  readonly orderCode: string;
  readonly amount: string;
  readonly creditedCounts: readonly string[];
  readonly productNames: readonly (readonly [code: string, source: string])[];
  readonly isCatalogPrice: (amount: number) => boolean;
  readonly continuation?: string;
  readonly claimSubject?: string;
}

export interface ServerTruthGuardOptions {
  readonly toolNames: readonly string[];
  readonly internalMarkers?: RegExp;
  readonly argumentKeys?: readonly string[];
  readonly serverOnlySentences?: readonly (readonly [reason: string, source: string])[];
  readonly actionClaims?: Readonly<Record<string, readonly RegExp[]>>;
  readonly lexicon?: ClaimLexicon;
  readonly purchase?: PurchaseClaimPatterns;
}

type PseudoToolOptions = Pick<ServerTruthGuardOptions, "toolNames" | "internalMarkers" | "argumentKeys">;

export interface ServerTruthGuardResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly pseudoToolStripped: boolean;
  readonly actionClaimStripped: boolean;
  readonly purchaseClaimStripped: boolean;
  readonly reasons: readonly string[];
  readonly samples: readonly string[];
}

export interface ServerTruthGuardInput {
  readonly text: string;
  readonly receipts: readonly { readonly actionId: string; readonly status: string }[];
  readonly matchesOutcome?: (actionId: string, sentence: string) => boolean;
  readonly loadPurchaseFacts?: () => Promise<PurchaseFacts>;
}

const DEFAULT_CONTINUATION = "tin\\s+nhắn|lượt\\s+chat|có\\s+hiệu\\s+lực|messages?";
const DEFAULT_CLAIM_SUBJECT = "hệ\\s+thống|bạn|em|anh|chị";
const CALL_WORDS = "tools?|functions?|function_call|tool_call";
const MAX_SAMPLES = 5;
const MAX_SAMPLE_LENGTH = 200;
const MAX_REPLY = 65_536;
const MAX_CLAUSE = 8_192;
const NEVER = "(?!)";

const SENTENCE_BREAK = "(?<=[.!?…])\\s+|(?<=[\\p{L}₫%)][.!?])(?=\\p{Lu})";
const SENTENCE_BREAK_RE = new RegExp(SENTENCE_BREAK, "u");
// Custom lookarounds can depend on a sentence boundary even without ^ or $.
// Questions may also shorten the text passed to the completion expression.
function singleAssertion(text: string): string | undefined {
  if (text.length > MAX_CLAUSE || text.includes("\n") || text.includes("?") || SENTENCE_BREAK_RE.test(text)) return;
  const norm = normalise(text);
  return norm.length <= MAX_CLAUSE ? norm : undefined;
}
const SENTENCE_SPLIT_RE = new RegExp(`(${SENTENCE_BREAK}|\\n+)`, "u");
const CLAUSE_SPLIT_RE = /((?<!\d),(?!\d)|[;|]|(?<!\s)\s+(?:và|nhưng|còn)\s+)/iu;
const FENCED_BLOCK_RE = /```[\s\S]*?```/g;
const JSON_LINE_RE = /^[\t ]*\{(?:[^{}]|\{[^{}]*\})*\}[\t ]*\n?/gm;
const CALL_HEADER_RE = new RegExp(`^[\\t ]*(?:${CALL_WORDS})\\s*[:.]\\s*[a-z_]+[\\t ]*(?:\\n|$)`, "gim");
const MULTI_BLANK_RE = /\n{3,}/g;
const EMPTY_PUNCT_LINE_RE = /^[\t ]*[,;.!?]+[\t ]*(?=\n|$)/gm;
const EMPTY_BULLET_LINE_RE = /^[\t ]*(?:[-•*]|\d+[.)])[\t ]*(?=\n|$)/gm;
const TRAILING_SPACE_RE = /(?<![ \t])[ \t]+\n/g;
const DOUBLE_SPACE_AFTER_PUNCT_RE = /(?<=[.!?]) {2,}/g;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const INVISIBLE_RE = /[\u200b-\u200d\u2060\ufeff]/g;
const MARKDOWN_STRIP_RE = /[*_`~]/g;
const MULTI_SPACE_RE = /\s+/g;
const QUESTION_END_RE = /\?\s*$/;
const CLAUSE_PUNCT_RE = /[,:;]/;
const SENTENCE_PUNCT_RE = /[,:;.!?]/;
const TARGET_NUM_OR_QUOTE_RE = /[\p{N}«»“”"]/u;
const TARGET_TICKER_RE = /(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{N}]+(?![\p{L}\p{N}])/u;
const TARGET_PROPER_RE = /(?<=[\p{Ll}\p{N},] )\p{Lu}\p{Ll}/u;
const ACTION_NEGATION_RE = new RegExp(ACTION_NEGATION, "giu");
const DEFAULT_COMPLETION_WORDS_RE = new RegExp(DEFAULT_CLAIM_LEXICON.completionWords, "iu");
const GENERIC_COMPLETION_RES: readonly RegExp[] = GENERIC_COMPLETION.map((src) => new RegExp(src, "giu"));
const SUCCESS_WORD_RE = new RegExp(wholeWord("thành\\s+công"), "iu");
const ACTIVATED_VERB_RE = new RegExp(wholeWord("đã|vừa|được"), "iu");
const ACTION_AUX_EXTRA = wholeWord("cần|phải|must|should|may|might|to|let\\s+me|please|vui\\s+lòng|đang|chờ");
const EMPTY_FACTS: PurchaseFacts = { paidAmounts: [], grantCounts: [], orderCodes: [], paidProducts: [] };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const globalCopy = (p: RegExp) => new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);
const nonGlobalCopy = (p: RegExp) => new RegExp(p.source, p.flags.replace(/[gy]/g, ""));

/** Iterates all matches of a module-owned global RegExp without allocating an array. */
function eachMatch(pattern: RegExp, text: string, visit: (match: RegExpExecArray) => boolean | void): boolean {
  pattern.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = pattern.exec(text)) !== null; ) {
    if (visit(m) === true) return true;
    if (m[0].length === 0) {
      // Like matchAll, advance a full code point in Unicode mode.
      const unicode = pattern.unicode || pattern.flags.includes("v");
      pattern.lastIndex += unicode && (text.codePointAt(m.index) ?? 0) > 0xffff ? 2 : 1;
    }
  }
  return false;
}

function lastMatchEnd(pattern: RegExp, text: string): number {
  let end = -1;
  eachMatch(pattern, text, (m) => { end = m.index + m[0].length; });
  return end;
}

function countWords(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 32 || code === 160) inWord = false;
    else if (!inWord && ((inWord = true), ++words > 3)) return words;
  }
  return words;
}

// --- Layer 1: leaked tool syntax ------------------------------------------

interface CompiledPseudo {
  readonly markersTest: RegExp | null;
  readonly markersStrip: RegExp | null;
  readonly keysTest: RegExp | null;
  readonly keysStrip: RegExp | null;
  readonly familyRe: RegExp | null;
  readonly toolNameRe: RegExp | null;
  readonly invocationRe: RegExp | null;
}

const alternation = (values: readonly string[]): string | null => {
  const unique = [...new Set(values.filter(Boolean))];
  return unique.length === 0 ? null : unique.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
};

function compilePseudo(options: PseudoToolOptions): CompiledPseudo {
  const keys = alternation(options.argumentKeys ?? []);
  const families = alternation(options.toolNames.map((n) => { const u = n.indexOf("_"); return u > 0 ? n.slice(0, u + 1) : n; }));
  const boundary = "(?:^|[\\s`\"'({\\[])";
  const uNames = alternation(options.toolNames.filter((n) => n.includes("_")));
  const pNames = alternation(options.toolNames.filter((n) => !n.includes("_")));
  const branches = [...(uNames ? [`(?:${uNames})\\b`] : []), ...(pNames ? [`(?:${pNames})\\s*[({]`] : [])];
  const allNames = alternation(options.toolNames);
  return {
    markersTest: options.internalMarkers ? nonGlobalCopy(options.internalMarkers) : null,
    markersStrip: options.internalMarkers ? globalCopy(options.internalMarkers) : null,
    keysTest: keys ? new RegExp(`^[\\t ]*(?:${keys})\\s*:`, "im") : null,
    keysStrip: keys ? new RegExp(`^[\\t ]*(?:${keys})\\s*:[^\\n]*`, "gim") : null,
    familyRe: families
      ? new RegExp(`${boundary}(?:(?:tools?|function|function_call|tool_call)\\s*:\\s*(?:${families})[a-z0-9_:-]*|(?:${CALL_WORDS})\\s*\\.\\s*(?:${families})[a-z0-9_]*|(?:\\{\\s*)?["']?name["']?\\s*:\\s*["']?(?:${families})[a-z0-9_]*)`, "i")
      : null,
    toolNameRe: branches.length ? new RegExp(`${boundary}(?:${branches.join("|")})`, "i") : null,
    invocationRe: allNames ? new RegExp(`(?:((?:${CALL_WORDS})\\s*[:.]\\s*))?\\b(${allNames})\\b`, "gi") : null,
  };
}

const hasPseudoSyntax = (text: string, c: CompiledPseudo): boolean =>
  Boolean(text) && (text.length > MAX_REPLY || Boolean(c.markersTest?.test(text) || c.keysTest?.test(text) || c.familyRe?.test(text) || c.toolNameRe?.test(text)));

export const containsPseudoToolSyntax = (text: string, options: PseudoToolOptions): boolean =>
  Boolean(text) && (text.length > MAX_REPLY || hasPseudoSyntax(text, compilePseudo(options)));

function callEnd(text: string, argumentStart: number): number {
  const newline = text.indexOf("\n", argumentStart);
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = argumentStart; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "}" || ch === "]") && --depth === 0) return i + 1;
  }
  return newline < 0 ? text.length : newline;
}

function sanitizePseudoWith(input: string, c: CompiledPseudo): { readonly text: string; readonly stripped: boolean } {
  if (input.length > MAX_REPLY) return { text: "", stripped: true };
  if (!hasPseudoSyntax(input, c)) return { text: input, stripped: false };

  let stripped = false;
  const drop = () => ((stripped = true), "");
  const dropIfLeaked = (block: string) => (hasPseudoSyntax(block, c) ? drop() : block);

  let text = input;
  if (c.markersStrip) { c.markersStrip.lastIndex = 0; text = text.replace(c.markersStrip, drop); }
  text = text.replace(FENCED_BLOCK_RE, dropIfLeaked).replace(JSON_LINE_RE, dropIfLeaked).replace(CALL_HEADER_RE, dropIfLeaked);

  if (c.invocationRe) {
    const parts: string[] = [];
    let cursor = 0;
    let calls = 0;
    let overflow = false;
    eachMatch(c.invocationRe, text, (m) => {
      const start = m.index;
      if (start < cursor) return;
      let end = start + m[0].length;
      let s = end;
      while (s < text.length && /\s/.test(text[s]!)) s += 1;
      const called = text[s] === "(" || text[s] === "{";
      if (!called && m[1] === undefined && !m[2]!.includes("_")) return;
      if (called && ++calls > 128) { overflow = true; return true; }
      if (called) end = callEnd(text, s);
      parts.push(text.slice(cursor, start));
      cursor = end;
      stripped = true;
    });
    if (overflow) return { text: "", stripped: true };
    if (cursor) text = parts.join("") + text.slice(cursor);
  }
  if (c.keysStrip) { c.keysStrip.lastIndex = 0; text = text.replace(c.keysStrip, drop); }
  return { text: text.replace(MULTI_BLANK_RE, "\n\n").trim(), stripped };
}

/** Remove leaked calls and markers. Prose beside them on the same line survives. */
export function sanitizePseudoToolSyntax(
  input: string,
  options: PseudoToolOptions,
): { readonly text: string; readonly stripped: boolean } {
  return input.length > MAX_REPLY ? { text: "", stripped: true } : sanitizePseudoWith(input, compilePseudo(options));
}

// --- Shared sentence logic -------------------------------------------------

interface CompiledLexicon {
  readonly completion: RegExp;
  readonly conditional: RegExp;
  readonly auxiliary: RegExp;
  readonly completionWords: RegExp;
  readonly holdInside: RegExp;
}

function compileLexicon(lexicon: ClaimLexicon, forActions: boolean): CompiledLexicon {
  const completion = forActions ? `${lexicon.completion}|${ACTION_COMPLETION}` : lexicon.completion;
  const conditional = forActions ? `${lexicon.conditional}|${ACTION_CONDITIONAL}` : lexicon.conditional;
  const auxiliary = forActions ? `${lexicon.auxiliary}|${ACTION_NEGATION}|${ACTION_AUX_EXTRA}` : lexicon.auxiliary;
  const completionWords = forActions ? `${lexicon.completionWords}|${ACTION_COMPLETION_WORDS}` : lexicon.completionWords;
  return {
    completion: new RegExp(completion, "iu"),
    conditional: new RegExp(conditional, "giu"),
    auxiliary: new RegExp(auxiliary, "giu"),
    completionWords: new RegExp(completionWords, "iu"),
    holdInside: new RegExp(`${auxiliary}|${conditional}`, "giu"),
  };
}

const DEFAULT_PURCHASE_LEXICON = compileLexicon(DEFAULT_CLAIM_LEXICON, false);
const DEFAULT_ACTION_LEXICON = compileLexicon(DEFAULT_CLAIM_LEXICON, true);

const getCompiledLexicon = (lexicon: ClaimLexicon | undefined, forActions: boolean) =>
  lexicon === undefined || lexicon === DEFAULT_CLAIM_LEXICON
    ? forActions ? DEFAULT_ACTION_LEXICON : DEFAULT_PURCHASE_LEXICON
    : compileLexicon(lexicon, forActions);

function normalise(text: string): string {
  const nfc = NON_ASCII_RE.test(text) ? text.normalize("NFC") : text;
  return nfc.replace(INVISIBLE_RE, "").replace(MARKDOWN_STRIP_RE, "").replace(MULTI_SPACE_RE, " ").trim();
}

function assertedPart(sentence: string): string | null {
  if (!QUESTION_END_RE.test(sentence)) return sentence;
  const lastComma = sentence.lastIndexOf(",");
  return lastComma < 0 ? null : sentence.slice(0, lastComma);
}

function cancelled(sentence: string, index: number, lexicon: CompiledLexicon): boolean {
  const before = sentence.slice(0, index);
  const condEnd = lastMatchEnd(lexicon.conditional, before);
  if (condEnd >= 0 && !CLAUSE_PUNCT_RE.test(before.slice(condEnd))) return true;
  const auxEnd = lastMatchEnd(lexicon.auxiliary, before);
  if (auxEnd < 0) return false;
  const between = before.slice(auxEnd).trim();
  return countWords(between) <= 2 && !lexicon.completionWords.test(between);
}

const collapse = (text: string): string =>
  text.replace(EMPTY_PUNCT_LINE_RE, "").replace(TRAILING_SPACE_RE, "\n").replace(DOUBLE_SPACE_AFTER_PUNCT_RE, " ").replace(MULTI_BLANK_RE, "\n\n").trim();

function layerResult(layer: "action" | "purchase", text: string, reasons: readonly string[], samples: readonly string[]): ServerTruthGuardResult {
  const stripped = reasons.length > 0;
  return {
    text,
    stripped,
    pseudoToolStripped: false,
    actionClaimStripped: stripped && layer === "action",
    purchaseClaimStripped: stripped && layer === "purchase",
    reasons,
    samples: samples.slice(0, MAX_SAMPLES).filter((s) => !findCredentialLeak(s)).map((s) => s.trim().slice(0, MAX_SAMPLE_LENGTH)),
  };
}

// --- Layer 2: action claims ------------------------------------------------

const namesTarget = (s: string) =>
  TARGET_NUM_OR_QUOTE_RE.test(s) || TARGET_TICKER_RE.test(s) || TARGET_PROPER_RE.test(s);

function cancelledInside(matched: string, lexicon: CompiledLexicon): boolean {
  const holdEnd = lastMatchEnd(lexicon.holdInside, matched);
  return holdEnd >= 0 && !DEFAULT_COMPLETION_WORDS_RE.test(matched.slice(holdEnd));
}

function negated(sentence: string, start: number, end: number): boolean {
  const negEnd = lastMatchEnd(ACTION_NEGATION_RE, sentence.slice(0, end));
  if (negEnd < 0) return false;
  if (negEnd >= start) return true;
  const between = sentence.slice(negEnd, start);
  return !SENTENCE_PUNCT_RE.test(between) && countWords(between) <= 2;
}

type CompiledActionClaims = readonly (readonly [actionId: string, patterns: readonly RegExp[]])[];

const compileActionClaims = (patterns?: Readonly<Record<string, readonly RegExp[]>>): CompiledActionClaims =>
  patterns ? Object.entries(patterns).map(([id, list]) => [id, list.map(globalCopy)]) : [];

function findActionClaims(sentence: string, compiled: CompiledActionClaims, lexicon: CompiledLexicon) {
  const asserted = assertedPart(sentence);
  if (asserted === null || !lexicon.completion.test(asserted)) return [];
  const claims: { readonly actionId: string; readonly start: number; readonly end: number }[] = [];
  for (const [actionId, patterns] of compiled) {
    for (const pattern of patterns) {
      eachMatch(pattern, asserted, (m) => {
        if (!m[0].length) return;
        const start = m.index;
        const end = start + m[0].length;
        if (!negated(asserted, start, end) && !cancelled(asserted, start, lexicon) && !cancelledInside(m[0], lexicon)) {
          claims.push({ actionId, start, end });
        }
      });
    }
  }
  return claims;
}

export interface ActionClaimOptions {
  readonly actionClaims: Readonly<Record<string, readonly RegExp[]>>;
  readonly executed: ReadonlySet<string>;
  readonly matchesOutcome?: (actionId: string, sentence: string) => boolean;
  readonly lexicon?: ClaimLexicon;
  readonly suppressGenericCompletion?: boolean;
}

function stripActionClaimsWith(
  text: string,
  compiledClaims: CompiledActionClaims,
  lexicon: CompiledLexicon,
  executed: ReadonlySet<string>,
  matchesOutcome: ((actionId: string, sentence: string) => boolean) | undefined,
  suppressGenericCompletion: boolean,
  wholeNorm: string | undefined,
): ServerTruthGuardResult {
  if (text.length > MAX_REPLY) return layerResult("action", "", ["reply_too_long"], []);
  if (!suppressGenericCompletion && wholeNorm !== undefined && (compiledClaims.length === 0 || !lexicon.completion.test(wholeNorm))) {
    return layerResult("action", text, [], []);
  }
  const reasons = new Set<string>();
  const samples: string[] = [];

  const verified = (actionId: string, sentence: string): boolean => {
    if (!executed.has(actionId)) return false;
    if (!matchesOutcome) return !namesTarget(sentence);
    try { return matchesOutcome(actionId, sentence) === true; } catch { return false; }
  };
  const problem = (segment: string): string | null => {
    const sentence = normalise(segment);
    if (!sentence) return null;
    if (sentence.length > MAX_CLAUSE) return "sentence_too_long";
    const claims = findActionClaims(sentence, compiledClaims, lexicon);
    const proven = claims.filter((c) => verified(c.actionId, sentence));
    const unproven = claims.find((c) => !proven.some((o) => o.start === c.start && o.end === c.end));
    if (unproven) return `unreceipted_action_claim:${unproven.actionId}`;
    if (!suppressGenericCompletion || proven.length > 0) return null;
    const asserted = assertedPart(sentence);
    if (asserted === null) return null;
    for (const pattern of GENERIC_COMPLETION_RES) {
      if (eachMatch(pattern, asserted, (m) => !negated(asserted, m.index, m.index + m[0].length) && !cancelled(asserted, m.index, lexicon))) {
        return "unreceipted_generic_completion";
      }
    }
    return null;
  };

  const parts = text.split(SENTENCE_SPLIT_RE);
  for (let i = 0; i < parts.length; i += 1) {
    const reason = parts[i] ? problem(parts[i]!) : null;
    if (reason) { reasons.add(reason); samples.push(parts[i]!); parts[i] = ""; }
  }
  if (reasons.size === 0) return layerResult("action", text, [], []);
  return layerResult("action", collapse(parts.join("").replace(EMPTY_BULLET_LINE_RE, "")), [...reasons], samples);
}

/** Remove each sentence that says an action is done when no receipt proves it. */
export function stripUnreceiptedActionClaims(text: string, options: ActionClaimOptions): ServerTruthGuardResult {
  return stripActionClaimsWith(
    text,
    compileActionClaims(options.actionClaims),
    getCompiledLexicon(options.lexicon, true),
    options.executed,
    options.matchesOutcome,
    Boolean(options.suppressGenericCompletion),
    singleAssertion(text),
  );
}

// --- Layer 3: purchase claims ----------------------------------------------

interface CompiledPurchase {
  readonly payVerb: RegExp;
  readonly productVerb: RegExp;
  readonly creditVerb: RegExp;
  readonly productActivated: RegExp;
  readonly appContext: RegExp;
  readonly orderCode: RegExp;
  readonly amount: RegExp;
  readonly creditedCounts: readonly RegExp[];
  readonly productNames: readonly (readonly [code: string, pattern: RegExp])[];
  readonly isCatalogPrice: (amount: number) => boolean;
  readonly continuation: RegExp;
  readonly claimStart: RegExp;
  readonly serverOnly: readonly (readonly [reason: string, pattern: RegExp])[];
}

function compilePurchase(
  p: PurchaseClaimPatterns,
  serverOnly?: ServerTruthGuardOptions["serverOnlySentences"],
): CompiledPurchase {
  return {
    payVerb: new RegExp(p.payVerb, "iu"),
    productVerb: new RegExp(p.productVerb, "iu"),
    creditVerb: new RegExp(p.creditVerb, "iu"),
    productActivated: new RegExp(p.productActivated, "iu"),
    appContext: new RegExp(p.appContext, "iu"),
    orderCode: new RegExp(p.orderCode, "giu"),
    amount: new RegExp(p.amount, "giu"),
    creditedCounts: p.creditedCounts.map((s) => new RegExp(s, "giu")),
    productNames: p.productNames.map(([c, s]) => [c, new RegExp(s, "iu")]),
    isCatalogPrice: p.isCatalogPrice,
    continuation: new RegExp(p.continuation ?? DEFAULT_CONTINUATION, "iu"),
    claimStart: new RegExp(
      `(?:${p.claimSubject ?? DEFAULT_CLAIM_SUBJECT})\\s+(?:\\*\\*)?(?:đã|vừa|được)(?:\\*\\*)?\\s+(?:nhận|ghi\\s+nhận|thanh\\s+toán|chuyển\\s+khoản|trả\\s+tiền|nạp|mua|đăng\\s+ký|kích\\s+hoạt|cộng|tặng)`,
      "iu",
    ),
    serverOnly: (serverOnly ?? []).map(([r, s]) => [r, new RegExp(s, "iu")]),
  };
}

function amountValue(number: string, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "triệu") return Math.round(Number(number.replace(",", ".")) * 1_000_000);
  const digits = Number(number.replace(/[.,\u00a0 ]/g, ""));
  return u === "k" || u === "nghìn" || u === "ngàn" ? digits * 1000 : digits;
}

function amountsIn(text: string, c: CompiledPurchase): number[] {
  const out: number[] = [];
  eachMatch(c.amount, text, (m) => { out.push(amountValue(m[1]!, m[2]!)); });
  return out;
}

function countsIn(text: string, c: CompiledPurchase): number[] {
  const out: number[] = [];
  for (const p of c.creditedCounts) eachMatch(p, text, (m) => { out.push(Number(m[1])); });
  return out;
}

function completedPurchase(input: string, c: CompiledPurchase, lexicon: CompiledLexicon) {
  const sentence = assertedPart(input);
  if (sentence === null || !lexicon.completion.test(sentence)) return null;
  const amounts = amountsIn(sentence, c);
  const aboutApp = c.appContext.test(sentence) || SUCCESS_WORD_RE.test(sentence) || amounts.some((a) => c.isCatalogPrice(a));
  const payVerb = aboutApp ? c.payVerb.exec(sentence) : null;
  const prodVerb = c.productVerb.exec(sentence);
  const credVerb = c.creditVerb.exec(sentence);
  const activated = c.productActivated.exec(sentence);
  const live =
    (payVerb !== null && !cancelled(sentence, payVerb.index, lexicon)) ||
    (prodVerb !== null && !cancelled(sentence, prodVerb.index, lexicon)) ||
    (credVerb !== null && !cancelled(sentence, credVerb.index, lexicon)) ||
    (activated !== null && !cancelled(sentence, activated.index + Math.max(0, activated[0].search(ACTIVATED_VERB_RE)), lexicon));
  if (!live) return null;
  return {
    amounts,
    counts: countsIn(sentence, c),
    products: c.productNames.filter(([, p]) => p.test(sentence)).map(([code]) => code),
  };
}

function needsFactsWith(text: string, c: CompiledPurchase, lexicon: CompiledLexicon, wholeNorm?: string): boolean {
  if (!text || text.length > MAX_REPLY) return false;
  if (wholeNorm !== undefined) {
    c.orderCode.lastIndex = 0;
    if (!c.orderCode.test(wholeNorm) && !lexicon.completion.test(wholeNorm)) return false;
  }
  for (const line of text.split("\n")) {
    for (const sentence of line.split(SENTENCE_BREAK_RE)) {
      const n = normalise(sentence);
      if (n.length > MAX_CLAUSE) continue;
      c.orderCode.lastIndex = 0;
      if (c.orderCode.test(n) || completedPurchase(n, c, lexicon) !== null) return true;
    }
  }
  return false;
}

/** True when some sentence needs the user's purchase facts: an order-like code or a claim. */
export function needsPurchaseFacts(
  text: string,
  options: PurchaseClaimPatterns & { readonly lexicon?: ClaimLexicon },
): boolean {
  return Boolean(text) && text.length <= MAX_REPLY && needsFactsWith(text, compilePurchase(options), getCompiledLexicon(options.lexicon, false));
}

function stripPurchaseClaimsWith(
  text: string,
  facts: PurchaseFacts | null,
  c: CompiledPurchase,
  lexicon: CompiledLexicon,
  wholeNorm: string | undefined,
): ServerTruthGuardResult {
  if (text.length > MAX_REPLY) return layerResult("purchase", "", ["reply_too_long"], []);
  if (c.serverOnly.length === 0 && wholeNorm !== undefined) {
    c.orderCode.lastIndex = 0;
    if (!c.orderCode.test(wholeNorm) && !lexicon.completion.test(wholeNorm)) {
      return layerResult("purchase", collapse(text), [], []);
    }
  }
  const known = facts ?? EMPTY_FACTS;
  const reasons = new Set<string>();
  const samples: string[] = [];

  const verdict = (sentence: string): string | null => {
    const n = normalise(sentence);
    if (!n) return null;
    if (n.length > MAX_CLAUSE) return "sentence_too_long";
    for (const [reason, pattern] of c.serverOnly) if (pattern.test(n)) return reason;
    if (eachMatch(c.orderCode, n, (m) => !known.orderCodes.includes(m[1]!))) return "unknown_order_code";
    const claim = completedPurchase(n, c, lexicon);
    if (!claim) return null;
    if (claim.amounts.length + claim.counts.length + claim.products.length === 0) {
      return known.paidAmounts.length > 0 ? null : "unverified_purchase_claim";
    }
    return claim.amounts.some((a) => !known.paidAmounts.includes(a)) ||
      claim.counts.some((n) => !known.grantCounts.includes(n)) ||
      claim.products.some((p) => !known.paidProducts.includes(p))
      ? "unverified_purchase_claim"
      : null;
  };

  const parts = text.split(SENTENCE_SPLIT_RE);
  for (let i = 0; i < parts.length; i += 1) {
    const segment = parts[i];
    const reason = segment ? verdict(segment) : null;
    if (!reason || !segment) continue;
    if (reason === "sentence_too_long") { reasons.add(reason); parts[i] = ""; continue; }
    let removedClaim = false;
    const clauses = segment.split(CLAUSE_SPLIT_RE);
    for (let k = 0; k < clauses.length; k += 2) {
      const part = clauses[k]!;
      const ownReason = verdict(part);
      const n = normalise(part);
      const unsafeAtom =
        amountsIn(n, c).some((a) => !known.paidAmounts.includes(a)) ||
        countsIn(n, c).some((x) => !known.grantCounts.includes(x));
      if (!ownReason && !(removedClaim && c.continuation.test(n)) && !unsafeAtom) continue;
      reasons.add(ownReason ?? reason);
      samples.push(part);
      removedClaim = true;
      const start = part.search(c.claimStart);
      clauses[k] = start > 0 ? part.slice(0, start) : "";
    }
    parts[i] = clauses.join("");
  }
  return layerResult("purchase", collapse(parts.join("")), [...reasons], samples);
}

/** Remove only the unverifiable claim. Real prose beside it survives. */
export function stripUnverifiedPurchaseClaims(
  text: string,
  facts: PurchaseFacts | null,
  options: PurchaseClaimPatterns & { readonly serverOnlySentences?: ServerTruthGuardOptions["serverOnlySentences"]; readonly lexicon?: ClaimLexicon },
): ServerTruthGuardResult {
  return stripPurchaseClaimsWith(text, facts, compilePurchase(options, options.serverOnlySentences), getCompiledLexicon(options.lexicon, false), singleAssertion(text));
}

// --- The delivery boundary -------------------------------------------------

const NO_PURCHASE: PurchaseClaimPatterns = {
  payVerb: NEVER, productVerb: NEVER, creditVerb: NEVER, productActivated: NEVER,
  appContext: NEVER, orderCode: NEVER, amount: NEVER, creditedCounts: [], productNames: [],
  isCatalogPrice: () => false,
};

export function createServerTruthGuard(options: ServerTruthGuardOptions): {
  guard(input: ServerTruthGuardInput): Promise<ServerTruthGuardResult>;
} {
  const compiledPseudo = compilePseudo(options);
  const compiledActions = compileActionClaims(options.actionClaims);
  const actionLex = getCompiledLexicon(options.lexicon, true);
  const purchaseLex = getCompiledLexicon(options.lexicon, false);
  const compiledPurchase = options.purchase
    ? compilePurchase(options.purchase, options.serverOnlySentences)
    : options.serverOnlySentences?.length
      ? compilePurchase(NO_PURCHASE, options.serverOnlySentences)
      : null;
  const hasPurchase = Boolean(options.purchase);

  return {
    async guard(input) {
      const pseudo = sanitizePseudoWith(input.text, compiledPseudo);
      const executed = new Set<string>();
      let suppressGeneric = false;
      for (const r of input.receipts) {
        if (r.status === "executed") executed.add(r.actionId);
        else suppressGeneric = true;
      }
      const norm = singleAssertion(pseudo.text);
      const action = stripActionClaimsWith(
        pseudo.text, compiledActions, actionLex, executed, input.matchesOutcome, suppressGeneric, norm,
      );
      let result = action;
      let purchaseClaimStripped = false;
      if (compiledPurchase) {
        const postNorm = action.stripped ? singleAssertion(action.text) : norm;
        let facts: PurchaseFacts | null = null;
        if (hasPurchase && input.loadPurchaseFacts && needsFactsWith(action.text, compiledPurchase, purchaseLex, postNorm)) {
          try { facts = await input.loadPurchaseFacts(); } catch { /* verify nothing */ }
        }
        result = stripPurchaseClaimsWith(action.text, facts, compiledPurchase, purchaseLex, postNorm);
        purchaseClaimStripped = result.stripped;
      }
      const leaked = findCredentialLeak(result.text) !== null;
      return {
        text: leaked ? "" : result.text,
        stripped: leaked || pseudo.stripped || action.stripped || purchaseClaimStripped,
        pseudoToolStripped: pseudo.stripped,
        actionClaimStripped: action.stripped,
        purchaseClaimStripped,
        reasons: [
          ...(leaked ? ["leak_blocked"] : []),
          ...(pseudo.stripped ? ["pseudo_tool_syntax"] : []),
          ...action.reasons,
          ...(purchaseClaimStripped ? result.reasons : []),
        ],
        samples: [...action.samples, ...(purchaseClaimStripped ? result.samples : [])].slice(0, MAX_SAMPLES),
      };
    },
  };
}

/**
 * Tool names and claim patterns for the guard, from the complete registry, so
 * a claim about an action hidden on this surface is still caught.
 */
export function guardOptionsFromCapabilities<THost>(
  capabilities: AppCapabilities<THost>,
): Required<Pick<ServerTruthGuardOptions, "toolNames" | "actionClaims">> {
  return {
    toolNames: [capabilities.navigateToolName ?? DEFAULT_NAVIGATE_TOOL_NAME, ...capabilities.actions.map((a) => a.id)],
    actionClaims: Object.fromEntries(
      capabilities.actions.flatMap((a) => (a.claimPatterns?.length ? [[a.id, a.claimPatterns] as const] : [])),
    ),
  };
}

/** Send this when the guard leaves nothing to say. */
export function honestFallback(locale: AppLocale): string {
  return locale === "vi"
    ? "Mình chưa có câu trả lời chắc chắn cho yêu cầu này. Bạn hỏi lại giúp mình nhé."
    : "I don’t have a reliable answer to that yet. Please ask me again.";
}
