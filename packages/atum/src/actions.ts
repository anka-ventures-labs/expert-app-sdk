import type { AtumButton, AtumChatChip } from "./bot-api.js";

/**
 * The parts of an `AppActionChip` from `@anka-ventures/expert-runtime/actions`
 * that Atum needs. Declared here so this module has no runtime import and still
 * type-checks against older runtimes.
 */
export interface AtumActionChipInput {
  readonly id: string;
  readonly kind: "navigate" | "handoff" | "confirm" | "cancel";
  readonly label: string;
  readonly link?: { readonly url: string; readonly atumRouteId?: string };
  /** Bot confirmation code. Present on confirm and cancel chips of a private bot turn. */
  readonly code?: string;
  readonly tone?: "primary" | "secondary" | "accent";
  readonly commerce: boolean;
}

export interface AtumActionPhrases {
  readonly confirm: string;
  readonly cancel: string;
}

export const DEFAULT_ATUM_ACTION_PHRASES: AtumActionPhrases = Object.freeze({
  confirm: "Xác nhận",
  cancel: "Hủy",
});

const MAX_BUTTON_TEXT = 64;
const MAX_CHIP_TEXT = 40;
const MAX_CHIPS = 4;
const MAX_ROWS = 8;
const CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/;
const CHIP_ID = /^[A-Za-z0-9_:.~-]{1,64}$/;
const CTRL_CHARS = /[\u0000-\u001f\u007f]+/g;
const ACTION_REPLY_RE = /^([^\r\n]+?)[ \u00a0]+(\S{16})$/u;
const NON_ASCII = /[^\x00-\x7f]/;
const COMBINING_MARKS = /\p{M}/gu;
const MULTI_SPACE = /\s+/g;

/** Lengths on the wire are UTF-16 units. Never cut a character in half. */
function shorten(text: string, limit: number): string {
  const line = text.replace(CTRL_CHARS, " ").trim();
  if (line.length <= limit) return line;
  let output = "";
  for (const character of line) {
    if (output.length + character.length > limit - 1) break;
    output += character;
  }
  return `${output.trimEnd()}…`;
}

function assertSurface(chips: readonly AtumActionChipInput[], commerceFree: boolean): void {
  if (commerceFree && chips.some((chip) => chip.commerce)) {
    throw new TypeError("A commerce action cannot be shown on a commerce-free surface");
  }
}

function linkOf(chip: AtumActionChipInput): { url: string; atum_route?: { route_id: string } } {
  if (!chip.link || !chip.link.url.startsWith("https://")) {
    throw new TypeError(`Action chip "${chip.id}" needs a verified https link`);
  }
  const { url, atumRouteId } = chip.link;
  return { url, ...(atumRouteId === undefined ? {} : { atum_route: { route_id: atumRouteId } }) };
}

function fold(text: string): string {
  const base = NON_ASCII.test(text)
    ? text.normalize("NFD").replace(COMBINING_MARKS, "").replace(/đ/gu, "d").replace(/Đ/gu, "D")
    : text;
  return base.replace(MULTI_SPACE, " ").trim().toLowerCase();
}

const DEFAULT_FOLDED_CONFIRM = fold(DEFAULT_ATUM_ACTION_PHRASES.confirm);
const DEFAULT_FOLDED_CANCEL = fold(DEFAULT_ATUM_ACTION_PHRASES.cancel);

/**
 * Rows for `reply_markup.inline_keyboard`: confirm and cancel share a row, and
 * every link gets its own. Undefined when there is nothing to show.
 */
export function toAtumReplyMarkup(
  chips: readonly AtumActionChipInput[],
  options: { readonly commerceFree: boolean; readonly phrases?: AtumActionPhrases },
): { readonly inline_keyboard: readonly (readonly AtumButton[])[] } | undefined {
  assertSurface(chips, options.commerceFree);
  const phrases = options.phrases ?? DEFAULT_ATUM_ACTION_PHRASES;
  if (phrases !== DEFAULT_ATUM_ACTION_PHRASES) {
    const fc = fold(phrases.confirm);
    const fx = fold(phrases.cancel);
    if (!fc || !fx || fc === fx) throw new TypeError("Confirmation and cancellation need distinct phrases");
  }
  const decisions = new Map<string, AtumButton[]>();
  const rows: AtumButton[][] = [];
  for (const chip of chips) {
    if (chip.kind === "confirm" || chip.kind === "cancel") {
      if (chip.code === undefined || !CODE.test(chip.code)) {
        throw new TypeError(`Action chip "${chip.id}" needs a bot confirmation code`);
      }
      const phrase = phrases[chip.kind];
      const button: AtumButton = {
        text: shorten(phrase, MAX_BUTTON_TEXT),
        atum_reply: { text: `${phrase} ${chip.code}` },
      };
      const row = decisions.get(chip.code);
      if (row) row.push(button);
      else {
        const created = [button];
        decisions.set(chip.code, created);
        rows.push(created);
      }
    } else {
      rows.push([{ text: shorten(chip.label, MAX_BUTTON_TEXT), ...linkOf(chip) }]);
    }
  }
  if (rows.length > MAX_ROWS) throw new TypeError(`Atum shows at most ${MAX_ROWS} rows of buttons`);
  return rows.length === 0 ? undefined : { inline_keyboard: rows };
}

/**
 * Composer chips for `setChatChips`, at most four with unique ids. Confirm and
 * cancel are left out: a persistent chip must not carry a confirmation code.
 */
export function toAtumChatChips(
  chips: readonly AtumActionChipInput[],
  options: {
    readonly commerceFree: boolean;
    readonly lang?: string;
    /** Unix seconds. */
    readonly expiresAt?: number;
    readonly phrases?: AtumActionPhrases;
  },
): readonly AtumChatChip[] {
  assertSurface(chips, options.commerceFree);
  const ids = new Set<string>();
  const output: AtumChatChip[] = [];
  for (const chip of chips) {
    if (chip.kind !== "navigate" && chip.kind !== "handoff") continue;
    if (output.length === MAX_CHIPS) break;
    if (!CHIP_ID.test(chip.id)) throw new TypeError("Action chip id is not a valid Atum chip id");
    if (ids.has(chip.id)) continue;
    ids.add(chip.id);
    output.push({
      id: chip.id,
      text: shorten(chip.label, MAX_CHIP_TEXT),
      ...linkOf(chip),
      ...(options.lang === undefined ? {} : { lang: options.lang }),
      ...(options.expiresAt === undefined ? {} : { expires_at: options.expiresAt }),
      tone: chip.tone === "primary" || chip.tone === "accent" ? "accent" : "neutral",
    });
  }
  return output;
}

/**
 * Recognise the reply that a confirm or cancel button sends. The whole message
 * must be `<phrase> <16-character code>`; anything else is null. Call it on the
 * user's own private text only, before the model, and never show the code to it.
 */
export function readAtumActionReply(
  text: string,
  phrases: AtumActionPhrases = DEFAULT_ATUM_ACTION_PHRASES,
): { readonly decision: "confirm" | "cancel"; readonly code: string } | null {
  if (typeof text !== "string" || text.length > 256) return null;
  const match = ACTION_REPLY_RE.exec(text.trim());
  if (!match) return null;
  const code = match[2]!.toUpperCase();
  if (!CODE.test(code)) return null;
  const phrase = fold(match[1]!);
  if (!phrase) return null;
  const confirmFold = phrases === DEFAULT_ATUM_ACTION_PHRASES ? DEFAULT_FOLDED_CONFIRM : fold(phrases.confirm);
  const cancelFold = phrases === DEFAULT_ATUM_ACTION_PHRASES ? DEFAULT_FOLDED_CANCEL : fold(phrases.cancel);
  if (confirmFold === cancelFold) return null;
  if (phrase === confirmFold) return { decision: "confirm", code };
  if (phrase === cancelFold) return { decision: "cancel", code };
  return null;
}
