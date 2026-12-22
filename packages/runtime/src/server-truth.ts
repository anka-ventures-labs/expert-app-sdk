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
  /** "Gói … đã được kích hoạt": the product comes before the verb. */
  readonly productActivated: string;
  /** Words that make a payment verb about this app rather than about anything else. */
  readonly appContext: string;
  /** Capture group 1 is the code. */
  readonly orderCode: string;
  /** Capture group 1 is the number, group 2 the unit. */
  readonly amount: string;
  /** Capture group 1 of each is the credited count. */
  readonly creditedCounts: readonly string[];
  readonly productNames: readonly (readonly [code: string, source: string])[];
  readonly isCatalogPrice: (amount: number) => boolean;
  /**
   * After a removed claim, a following clause that matches is removed as well,
   * because it can omit the verb: "đã kích hoạt, cộng 200 tin nhắn".
   */
  readonly continuation?: string;
  /** Who a claim is about, as in "hệ thống đã nhận". Prose before it is kept. */
  readonly claimSubject?: string;
}

const DEFAULT_CONTINUATION = "tin\\s+nhắn|lượt\\s+chat|có\\s+hiệu\\s+lực|messages?";
const DEFAULT_CLAIM_SUBJECT = "hệ\\s+thống|bạn|em|anh|chị";

export interface ServerTruthGuardOptions {
  /** Tool names whose leaked syntax is stripped: registry actions, other tools, retired names. */
  readonly toolNames: readonly string[];
  /** e.g. /\[(?:NEEDS_[A-Z_]+|TOOL_[A-Z_]+)[^\]\r\n]*\]/g */
  readonly internalMarkers?: RegExp;
  /** Argument keys that betray a leaked call when they start a line. */
  readonly argumentKeys?: readonly string[];
  /** Sentences only the server may write (receipt and gate templates). Always removed. */
  readonly serverOnlySentences?: readonly (readonly [reason: string, source: string])[];
  /** From the complete registry, including actions hidden on this surface. */
  readonly actionClaims?: Readonly<Record<string, readonly RegExp[]>>;
  readonly lexicon?: ClaimLexicon;
  /** Omit to skip the purchase layer. */
  readonly purchase?: PurchaseClaimPatterns;
}

type PseudoToolOptions = Pick<
  ServerTruthGuardOptions,
  "toolNames" | "internalMarkers" | "argumentKeys"
>;

export interface ServerTruthGuardResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly pseudoToolStripped: boolean;
  readonly actionClaimStripped: boolean;
  readonly purchaseClaimStripped: boolean;
  /** Fixed codes and action ids. */
  readonly reasons: readonly string[];
  /** Removed text, for private diagnostics only: it can contain user data. */
  readonly samples: readonly string[];
}

export interface ServerTruthGuardInput {
  readonly text: string;
  /** This turn's ledger. An action claim passes only with an "executed" receipt for that action. */
  readonly receipts: readonly { readonly actionId: string; readonly status: string }[];
  /** Keep a claim only when the host verifies the same target and details. */
  readonly matchesOutcome?: (actionId: string, sentence: string) => boolean;
  /** Called only when a sentence needs it. A throw verifies nothing, so the claim is removed. */
  readonly loadPurchaseFacts?: () => Promise<PurchaseFacts>;
}

const CALL_WORDS = "tools?|functions?|function_call|tool_call";
const MAX_SAMPLES = 5;
const MAX_SAMPLE_LENGTH = 200;
// Fail closed before running host expressions over unbounded model output.
const MAX_REPLY = 65_536;
const MAX_CLAUSE = 8_192;

function re(source: string, flags = "iu"): RegExp {
  return new RegExp(source, flags);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A private copy with the global flag, so neither side shares `lastIndex`. */
function globalCopy(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
}

function allMatches(source: string, text: string): RegExpMatchArray[] {
  return [...text.matchAll(re(source, "giu"))];
}

// --- Layer 1: leaked tool syntax ------------------------------------------

function alternation(values: readonly string[]): string | null {
  const unique = [...new Set(values.filter((value) => value !== ""))];
  return unique.length === 0
    ? null
    : unique
        .sort((left, right) => right.length - left.length)
        .map(escapeRegExp)
        .join("|");
}

/** `lookup_reading` → `lookup_`, so an invented sibling after `tool:` is caught too. */
function nameFamilies(toolNames: readonly string[]): string | null {
  return alternation(
    toolNames.map((name) => {
      const underscore = name.indexOf("_");
      return underscore > 0 ? name.slice(0, underscore + 1) : name;
    }),
  );
}

export function containsPseudoToolSyntax(text: string, options: PseudoToolOptions): boolean {
  if (!text) return false;
  if (text.length > MAX_REPLY) return true;
  if (options.internalMarkers && globalCopy(options.internalMarkers).test(text)) return true;
  const keys = alternation(options.argumentKeys ?? []);
  if (keys && re(`^[\\t ]*(?:${keys})\\s*:`, "im").test(text)) return true;
  const families = nameFamilies(options.toolNames);
  if (!families) return false;
  const boundary = "(?:^|[\\s`\"'({\\[])";
  return (
    re(`${boundary}(?:tools?|function|function_call|tool_call)\\s*:\\s*(?:${families})[a-z0-9_:-]*`, "i").test(text) ||
    re(`${boundary}(?:${CALL_WORDS})\\s*\\.\\s*(?:${families})[a-z0-9_]*`, "i").test(text) ||
    re(`${boundary}(?:\\{\\s*)?["']?name["']?\\s*:\\s*["']?(?:${families})[a-z0-9_]*`, "i").test(text) ||
    options.toolNames.some((name) =>
      // A name that is also an ordinary word only counts when it is called.
      re(`${boundary}${escapeRegExp(name)}${name.includes("_") ? "\\b" : "\\s*[({]"}`, "i").test(text),
    )
  );
}

/** End of a leaked call that starts at `argumentStart`, including balanced arguments. */
function callEnd(text: string, argumentStart: number): number {
  // An unfinished call still owns its arguments through the end of the line.
  const newline = text.indexOf("\n", argumentStart);
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = argumentStart; index < text.length; index += 1) {
    const character = text[index] as string;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if ("({[".includes(character)) depth += 1;
    if (")}]".includes(character)) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return newline < 0 ? text.length : newline;
}

/** Remove leaked calls and markers. Prose beside them on the same line survives. */
export function sanitizePseudoToolSyntax(
  input: string,
  options: PseudoToolOptions,
): { readonly text: string; readonly stripped: boolean } {
  if (input.length > MAX_REPLY) return { text: "", stripped: true };
  const leaks = (block: string) => containsPseudoToolSyntax(block, options);
  if (!leaks(input)) return { text: input, stripped: false };

  let stripped = false;
  const drop = () => {
    stripped = true;
    return "";
  };
  const dropIfLeaked = (block: string) => (leaks(block) ? drop() : block);

  let text = input;
  if (options.internalMarkers) text = text.replace(globalCopy(options.internalMarkers), drop);
  text = text
    .replace(/```[\s\S]*?```/g, dropIfLeaked)
    .replace(/^[\t ]*\{(?:[^{}]|\{[^{}]*\})*\}[\t ]*\n?/gm, dropIfLeaked)
    .replace(re(`^[\\t ]*(?:${CALL_WORDS})\\s*[:.]\\s*[a-z_]+[\\t ]*(?:\\n|$)`, "gim"), dropIfLeaked);

  const names = alternation(options.toolNames);
  if (names) {
    const invocation = re(`(?:((?:${CALL_WORDS})\\s*[:.]\\s*))?\\b(${names})\\b`, "gi");
    const parts: string[] = [];
    let cursor = 0;
    let calls = 0;
    for (const match of text.matchAll(invocation)) {
      const start = match.index;
      if (start < cursor) continue;
      let end = start + match[0].length;
      const space = /^\s*/.exec(text.slice(end))?.[0].length ?? 0;
      const opener = text[end + space];
      const called = opener === "(" || opener === "{";
      if (!called && match[1] === undefined && !(match[2] as string).includes("_")) continue;
      if (called && ++calls > 128) return { text: "", stripped: true };
      if (called) end = callEnd(text, end + space);
      parts.push(text.slice(cursor, start));
      cursor = end;
      stripped = true;
    }
    if (cursor) text = parts.join("") + text.slice(cursor);
  }
  const keys = alternation(options.argumentKeys ?? []);
  if (keys) text = text.replace(re(`^[\\t ]*(?:${keys})\\s*:[^\\n]*`, "gim"), drop);
  return { text: text.replace(/\n{3,}/g, "\n\n").trim(), stripped };
}

// --- Shared sentence logic -------------------------------------------------

/** Also "175.000₫.Năm 2027": a full stop glued to the next capitalised sentence. */
const SENTENCE_BREAK = "(?<=[.!?…])\\s+|(?<=[\\p{L}₫%)][.!?])(?=\\p{Lu})";

/** Markdown emphasis and invisible characters must not hide a claim. */
function normalise(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The part of a sentence that can assert something, or null for a question.
 * "Bạn đã thanh toán rồi, giờ nói tiếp nhé?" still asserts its first clause.
 */
function assertedPart(sentence: string): string | null {
  if (!/\?\s*$/.test(sentence)) return sentence;
  const lastComma = sentence.lastIndexOf(",");
  return lastComma < 0 ? null : sentence.slice(0, lastComma);
}

/**
 * Is the verb at `index` governed by a condition or an auxiliary? A condition
 * counts only in the same clause. An auxiliary counts only right before the
 * verb, with no completion word in between: "Bạn có thể yên tâm vì hệ thống đã
 * ghi nhận thanh toán" is still a claim.
 */
function cancelled(sentence: string, index: number, lexicon: ClaimLexicon): boolean {
  const before = sentence.slice(0, index);
  const conditional = allMatches(lexicon.conditional, before).at(-1);
  if (
    conditional &&
    !/[,:;]/.test(before.slice((conditional.index as number) + conditional[0].length))
  ) {
    return true;
  }
  const auxiliary = allMatches(lexicon.auxiliary, before).at(-1);
  if (!auxiliary) return false;
  const between = before.slice((auxiliary.index as number) + auxiliary[0].length).trim();
  return (
    between.split(/\s+/).filter(Boolean).length <= 2 && !re(lexicon.completionWords).test(between)
  );
}

function collapse(text: string): string {
  // Empty punctuation is not an answer, but there is no minimum length for real prose.
  return text
    .replace(/^[\t ]*[,;.!?]+[\t ]*(?=\n|$)/gm, "")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/(?<=[.!?]) {2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function layerResult(
  layer: "action" | "purchase",
  text: string,
  reasons: readonly string[],
  samples: readonly string[],
): ServerTruthGuardResult {
  const stripped = reasons.length > 0;
  return {
    text,
    stripped,
    pseudoToolStripped: false,
    actionClaimStripped: stripped && layer === "action",
    purchaseClaimStripped: stripped && layer === "purchase",
    reasons,
    samples: samples.slice(0, MAX_SAMPLES).filter((sample) => !findCredentialLeak(sample)).map((sample) => sample.trim().slice(0, MAX_SAMPLE_LENGTH)),
  };
}

// --- Layer 2: action claims ------------------------------------------------

/** Names a number, a quote, a ticker or a proper name: a receipt alone cannot prove it. */
function namesTarget(sentence: string): boolean {
  return (
    /[\p{N}«»“”"]/u.test(sentence) ||
    /(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{N}]+(?![\p{L}\p{N}])/u.test(sentence) ||
    /(?<=[\p{Ll}\p{N},] )\p{Lu}\p{Ll}/u.test(sentence)
  );
}

function actionLexicon(lexicon: ClaimLexicon): ClaimLexicon {
  return {
    completion: `${lexicon.completion}|${ACTION_COMPLETION}`,
    conditional: `${lexicon.conditional}|${ACTION_CONDITIONAL}`,
    auxiliary: `${lexicon.auxiliary}|${ACTION_NEGATION}|${wholeWord("cần|phải|must|should|may|might|to|let\\s+me|please|vui\\s+lòng|đang|chờ")}`,
    completionWords: `${lexicon.completionWords}|${ACTION_COMPLETION_WORDS}`,
  };
}

/** A negation or auxiliary inside the matched words, with no completion after it. */
function cancelledInside(matched: string, lexicon: ClaimLexicon): boolean {
  const hold = allMatches(`${lexicon.auxiliary}|${lexicon.conditional}`, matched).at(-1);
  if (!hold) return false;
  return !re(DEFAULT_CLAIM_LEXICON.completionWords).test(
    matched.slice((hold.index as number) + hold[0].length),
  );
}

/** "đã không lưu", "haven't saved": a negation governs even after a completion word. */
function negated(sentence: string, start: number, end: number): boolean {
  const negation = allMatches(ACTION_NEGATION, sentence.slice(0, end)).at(-1);
  if (!negation) return false;
  const negationEnd = (negation.index as number) + negation[0].length;
  if (negationEnd >= start) return true;
  const between = sentence.slice(negationEnd, start);
  return !/[,:;.!?]/.test(between) && between.trim().split(/\s+/).filter(Boolean).length <= 2;
}

interface ActionClaim {
  readonly actionId: string;
  readonly start: number;
  readonly end: number;
}

function actionClaims(
  sentence: string,
  patterns: Readonly<Record<string, readonly RegExp[]>>,
  lexicon: ClaimLexicon,
): readonly ActionClaim[] {
  const asserted = assertedPart(sentence);
  if (asserted === null || !re(lexicon.completion).test(asserted)) return [];
  return Object.entries(patterns).flatMap(([actionId, sources]) =>
    sources.flatMap((pattern) =>
      [...asserted.matchAll(globalCopy(pattern))]
        .map((match) => ({ actionId, start: match.index, end: match.index + match[0].length }))
        .filter(
          ({ start, end }) =>
            end > start &&
            !negated(asserted, start, end) &&
            !cancelled(asserted, start, lexicon) &&
            !cancelledInside(asserted.slice(start, end), lexicon),
        ),
    ),
  );
}

export interface ActionClaimOptions {
  readonly actionClaims: Readonly<Record<string, readonly RegExp[]>>;
  /** Action ids with an "executed" receipt this turn. */
  readonly executed: ReadonlySet<string>;
  readonly matchesOutcome?: (actionId: string, sentence: string) => boolean;
  readonly lexicon?: ClaimLexicon;
  /** Also remove "Đã xong" and "I've done it": set on a turn where something is not done. */
  readonly suppressGenericCompletion?: boolean;
}

/** Remove each sentence that says an action is done when no receipt proves it. */
export function stripUnreceiptedActionClaims(
  text: string,
  options: ActionClaimOptions,
): ServerTruthGuardResult {
  if (text.length > MAX_REPLY) return layerResult("action", "", ["reply_too_long"], []);
  const lexicon = actionLexicon(options.lexicon ?? DEFAULT_CLAIM_LEXICON);
  const reasons = new Set<string>();
  const samples: string[] = [];

  const verified = (actionId: string, sentence: string): boolean => {
    if (!options.executed.has(actionId)) return false;
    if (!options.matchesOutcome) return !namesTarget(sentence);
    try {
      return options.matchesOutcome(actionId, sentence) === true;
    } catch {
      return false;
    }
  };
  const problem = (segment: string): string | null => {
    const sentence = normalise(segment);
    if (sentence === "") return null;
    if (sentence.length > MAX_CLAUSE) return "sentence_too_long";
    const claims = actionClaims(sentence, options.actionClaims, lexicon);
    const proven = claims.filter((claim) => verified(claim.actionId, sentence));
    // Only identical spans share wording. A shorter confirmed action cannot
    // prove the extra words of a more specific, unconfirmed claim.
    const unproven = claims.find(
      (claim) => !proven.some((other) => other.start === claim.start && claim.end === other.end),
    );
    if (unproven) return `unreceipted_action_claim:${unproven.actionId}`;
    if (!options.suppressGenericCompletion || proven.length > 0) return null;
    const asserted = assertedPart(sentence);
    if (asserted === null) return null;
    return GENERIC_COMPLETION.some((source) =>
      allMatches(source, asserted).some(
        (match) =>
          !negated(asserted, match.index as number, (match.index as number) + match[0].length) &&
          !cancelled(asserted, match.index as number, lexicon),
      ),
    )
      ? "unreceipted_generic_completion"
      : null;
  };

  const kept = text.split(re(`(${SENTENCE_BREAK}|\\n+)`, "u")).map((segment) => {
    const reason = segment ? problem(segment) : null;
    if (!reason) return segment ?? "";
    reasons.add(reason);
    samples.push(segment);
    return "";
  });
  if (reasons.size === 0) return layerResult("action", text, [], []);
  const cleaned = kept.join("").replace(/^[\t ]*(?:[-•*]|\d+[.)])[\t ]*(?=\n|$)/gm, "");
  return layerResult("action", collapse(cleaned), [...reasons], samples);
}

// --- Layer 3: purchase claims ----------------------------------------------

function amountValue(number: string, unit: string): number {
  const normalized = unit.toLowerCase();
  if (normalized === "triệu") return Math.round(Number(number.replace(",", ".")) * 1_000_000);
  const digits = Number(number.replace(/[.,\u00a0 ]/g, ""));
  return normalized === "k" || normalized === "nghìn" || normalized === "ngàn" ? digits * 1000 : digits;
}

function amountsIn(text: string, patterns: PurchaseClaimPatterns): number[] {
  return allMatches(patterns.amount, text).map((match) =>
    amountValue(match[1] as string, match[2] as string),
  );
}

function countsIn(text: string, patterns: PurchaseClaimPatterns): number[] {
  return patterns.creditedCounts.flatMap((source) =>
    allMatches(source, text).map((match) => Number(match[1])),
  );
}

interface PurchaseClaim {
  readonly amounts: readonly number[];
  readonly counts: readonly number[];
  readonly products: readonly string[];
}

/** A completed purchase or credit claim in one normalised sentence, or null. */
function completedPurchase(
  input: string,
  patterns: PurchaseClaimPatterns,
  lexicon: ClaimLexicon,
): PurchaseClaim | null {
  const sentence = assertedPart(input);
  if (sentence === null || !re(lexicon.completion).test(sentence)) return null;
  // A payment verb is about this app when the sentence names one of its products
  // or accounts, says it succeeded, or names one of its prices.
  const amounts = amountsIn(sentence, patterns);
  const aboutApp =
    re(patterns.appContext).test(sentence) ||
    re(wholeWord("thành\\s+công")).test(sentence) ||
    amounts.some((amount) => patterns.isCatalogPrice(amount));
  const payVerb = aboutApp ? re(patterns.payVerb).exec(sentence) : null;
  const activated = re(patterns.productActivated).exec(sentence);
  const verbs = [
    payVerb?.index,
    re(patterns.productVerb).exec(sentence)?.index,
    re(patterns.creditVerb).exec(sentence)?.index,
    // For "gói … đã được kích hoạt" the verb is the "đã", not the product before it.
    activated
      ? activated.index + Math.max(0, activated[0].search(re(wholeWord("đã|vừa|được"))))
      : undefined,
  ].filter((index): index is number => index !== undefined && !cancelled(sentence, index, lexicon));
  if (verbs.length === 0) return null;
  return {
    amounts,
    counts: countsIn(sentence, patterns),
    products: patterns.productNames
      .filter(([, source]) => re(source).test(sentence))
      .map(([product]) => product),
  };
}

/** True when some sentence needs the user's purchase facts: an order-like code or a claim. */
export function needsPurchaseFacts(
  text: string,
  options: PurchaseClaimPatterns & { readonly lexicon?: ClaimLexicon },
): boolean {
  if (!text || text.length > MAX_REPLY) return false;
  const lexicon = options.lexicon ?? DEFAULT_CLAIM_LEXICON;
  return text.split("\n").some((line) =>
    line.split(re(SENTENCE_BREAK, "u")).some((sentence) => {
      const normalised = normalise(sentence);
      if (normalised.length > MAX_CLAUSE) return false;
      return (
        allMatches(options.orderCode, normalised).length > 0 ||
        completedPurchase(normalised, options, lexicon) !== null
      );
    }),
  );
}

/** Remove only the unverifiable claim. Real prose beside it survives. */
export function stripUnverifiedPurchaseClaims(
  text: string,
  facts: PurchaseFacts | null,
  options: PurchaseClaimPatterns & {
    readonly serverOnlySentences?: ServerTruthGuardOptions["serverOnlySentences"];
    readonly lexicon?: ClaimLexicon;
  },
): ServerTruthGuardResult {
  const lexicon = options.lexicon ?? DEFAULT_CLAIM_LEXICON;
  if (text.length > MAX_REPLY) return layerResult("purchase", "", ["reply_too_long"], []);
  const known: PurchaseFacts = facts ?? {
    paidAmounts: [],
    grantCounts: [],
    orderCodes: [],
    paidProducts: [],
  };
  const reasons = new Set<string>();
  const samples: string[] = [];

  const verdict = (sentence: string): string | null => {
    const normalised = normalise(sentence);
    if (!normalised) return null;
    if (normalised.length > MAX_CLAUSE) return "sentence_too_long";
    for (const [reason, source] of options.serverOnlySentences ?? []) {
      if (re(source).test(normalised)) return reason;
    }
    if (
      allMatches(options.orderCode, normalised).some(
        (match) => !known.orderCodes.includes(match[1] as string),
      )
    ) {
      return "unknown_order_code";
    }
    const claim = completedPurchase(normalised, options, lexicon);
    if (!claim) return null;
    const unverified = "unverified_purchase_claim";
    // A claim that names nothing specific passes only for a user who has paid for something.
    if (claim.amounts.length + claim.counts.length + claim.products.length === 0) {
      return known.paidAmounts.length > 0 ? null : unverified;
    }
    return claim.amounts.some((amount) => !known.paidAmounts.includes(amount)) ||
      claim.counts.some((count) => !known.grantCounts.includes(count)) ||
      claim.products.some((product) => !known.paidProducts.includes(product))
      ? unverified
      : null;
  };

  const kept = text.split(re(`(${SENTENCE_BREAK}|\\n+)`, "u")).map((segment) => {
    const reason = segment ? verdict(segment) : null;
    if (!reason) return segment ?? "";
    if (reason === "sentence_too_long") {
      reasons.add(reason);
      return "";
    }
    let removedClaim = false;
    return segment
      .split(/((?<!\d),(?!\d)|[;|]|(?<!\s)\s+(?:và|nhưng|còn)\s+)/iu)
      .map((part, index) => {
        if (index % 2 === 1) return part;
        const ownReason = verdict(part);
        const normalised = normalise(part);
        // A continuation can omit the completion verb: "đã kích hoạt, cộng 200 tin nhắn".
        const unsafeAtom =
          amountsIn(normalised, options).some((amount) => !known.paidAmounts.includes(amount)) ||
          countsIn(normalised, options).some((count) => !known.grantCounts.includes(count));
        const continuation =
          removedClaim && re(options.continuation ?? DEFAULT_CONTINUATION).test(normalised);
        if (!ownReason && !continuation && !unsafeAtom) return part;
        reasons.add(ownReason ?? reason);
        samples.push(part);
        removedClaim = true;
        // Keep real prose that comes before the claim in the very same clause.
        const start = part.search(
          re(
            `(?:${options.claimSubject ?? DEFAULT_CLAIM_SUBJECT})\\s+(?:\\*\\*)?(?:đã|vừa|được)(?:\\*\\*)?\\s+(?:nhận|ghi\\s+nhận|thanh\\s+toán|chuyển\\s+khoản|trả\\s+tiền|nạp|mua|đăng\\s+ký|kích\\s+hoạt|cộng|tặng)`,
          ),
        );
        return start > 0 ? part.slice(0, start) : "";
      })
      .join("");
  });
  // Punctuation is tidied even when nothing was removed, as in the original.
  return layerResult("purchase", collapse(kept.join("")), [...reasons], samples);
}

// --- The delivery boundary -------------------------------------------------

export function createServerTruthGuard(options: ServerTruthGuardOptions): {
  guard(input: ServerTruthGuardInput): Promise<ServerTruthGuardResult>;
} {
  const { purchase, serverOnlySentences, lexicon } = options;
  const claimOptions = {
    ...(serverOnlySentences === undefined ? {} : { serverOnlySentences }),
    ...(lexicon === undefined ? {} : { lexicon }),
  };
  return {
    async guard(input) {
      const pseudo = sanitizePseudoToolSyntax(input.text, options);
      const action = stripUnreceiptedActionClaims(pseudo.text, {
        actionClaims: options.actionClaims ?? {},
        executed: new Set(
          input.receipts
            .filter((receipt) => receipt.status === "executed")
            .map((receipt) => receipt.actionId),
        ),
        suppressGenericCompletion: input.receipts.some((receipt) => receipt.status !== "executed"),
        ...(input.matchesOutcome === undefined ? {} : { matchesOutcome: input.matchesOutcome }),
        ...(lexicon === undefined ? {} : { lexicon }),
      });
      let result = action;
      let purchaseClaimStripped = false;
      if (purchase) {
        let facts: PurchaseFacts | null = null;
        if (input.loadPurchaseFacts && needsPurchaseFacts(action.text, { ...purchase, ...claimOptions })) {
          try {
            facts = await input.loadPurchaseFacts();
          } catch {
            // A failed read verifies nothing, so every claim that needed it goes.
          }
        }
        result = stripUnverifiedPurchaseClaims(action.text, facts, { ...purchase, ...claimOptions });
        purchaseClaimStripped = result.stripped;
      } else if (serverOnlySentences?.length) {
        result = stripUnverifiedPurchaseClaims(action.text, null, { ...NO_PURCHASE, ...claimOptions });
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

/** Matches nothing: server-only sentences are enforced even without a purchase layer. */
const NEVER = "(?!)";
const NO_PURCHASE: PurchaseClaimPatterns = {
  payVerb: NEVER,
  productVerb: NEVER,
  creditVerb: NEVER,
  productActivated: NEVER,
  appContext: NEVER,
  orderCode: NEVER,
  amount: NEVER,
  creditedCounts: [],
  productNames: [],
  isCatalogPrice: () => false,
};

/**
 * Tool names and claim patterns for the guard, from the complete registry, so
 * a claim about an action hidden on this surface is still caught.
 */
export function guardOptionsFromCapabilities<THost>(
  capabilities: AppCapabilities<THost>,
): Required<Pick<ServerTruthGuardOptions, "toolNames" | "actionClaims">> {
  return {
    toolNames: [
      capabilities.navigateToolName ?? DEFAULT_NAVIGATE_TOOL_NAME,
      ...capabilities.actions.map((action) => action.id),
    ],
    actionClaims: Object.fromEntries(
      capabilities.actions.flatMap((action) =>
        action.claimPatterns?.length ? [[action.id, action.claimPatterns] as const] : [],
      ),
    ),
  };
}

/** Send this when the guard leaves nothing to say. */
export function honestFallback(locale: AppLocale): string {
  return locale === "vi"
    ? "Mình chưa có câu trả lời chắc chắn cho yêu cầu này. Bạn hỏi lại giúp mình nhé."
    : "I don’t have a reliable answer to that yet. Please ask me again.";
}
