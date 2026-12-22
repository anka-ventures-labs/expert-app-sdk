/** Regex sources, compiled per call so no `lastIndex` is ever shared. */
export interface ClaimLexicon {
  /** Marks something as finished: đã|vừa|được|… / has been|… */
  readonly completion: string;
  /** Makes the clause hypothetical: nếu|giả sử|… / if */
  readonly conditional: string;
  /** Right before a verb, makes it advice or a plan: có thể|hãy|sẽ|… / can|will|… */
  readonly auxiliary: string;
  /** Break an auxiliary's hold on the verb: đã|vừa|rồi */
  readonly completionWords: string;
}

const WORD_CHARACTER = "\\p{L}\\p{N}";

/** Whole-word alternation that is correct for Vietnamese letters, unlike `\b`. */
export function wholeWord(source: string): string {
  return `(?<![${WORD_CHARACTER}])(?:${source})(?![${WORD_CHARACTER}])`;
}

/** The markers proven in production against fabricated purchase replies, vi and en. */
export const DEFAULT_CLAIM_LEXICON: ClaimLexicon = Object.freeze({
  completion: `${wholeWord("đã|vừa|được|thành\\s+công|rồi|hoàn\\s+tất|xong")}|\\b(?:has\\s+been|have\\s+been|received|successful(?:ly)?)\\b`,
  conditional: wholeWord("nếu|giả\\s+sử|một\\s+khi|khi\\s+nào|if"),
  auxiliary: wholeWord("có\\s+thể|hãy|nên|muốn|định|sẽ|can|could|would|will"),
  completionWords: wholeWord("đã|vừa|rồi"),
});

/**
 * Extra markers for action claims only. They are kept out of
 * {@link DEFAULT_CLAIM_LEXICON} so the purchase layer behaves exactly as it did
 * in the app it was proven in.
 */
export const ACTION_COMPLETION =
  "\\b(?:i['’]ve|we['’]ve|i\\s+have|we\\s+have|it['’]s|has|have|was|were|is\\s+now|are\\s+now|done|finished|already|just|i\\s+(?:set|put|made|sent|took|turned|cut|wrote|bought|paid|did|gave|spent|ran|sold|chose|hid|withdrew|shut|got|won|lost|set up)|[a-z]{2,}ed)\\b";
export const ACTION_CONDITIONAL = wholeWord(
  "khi(?!\\s+nãy)|sau\\s+khi|trước\\s+khi|để|once|when|after|until|before|unless|in\\s+order\\s+to",
);
export const ACTION_NEGATION = `${wholeWord("chưa|không|chẳng|đừng|không\\s+thể|not|never|cannot|without|nothing")}|n['’]t\\b`;
export const ACTION_COMPLETION_WORDS = `${wholeWord("đã|vừa|rồi")}|\\b(?:have|has|been|was|were|just|already)\\b`;

/** "Đã xong", "I've done it": claims that name no action. */
export const GENERIC_COMPLETION = [
  wholeWord("(?:đã|vừa)\\s+(?:[\\p{L}]+\\s+){0,3}?(?:xong|hoàn\\s+tất|hoàn\\s+thành|thành\\s+công)"),
  wholeWord("(?:đã|vừa)\\s+(?:thực\\s+hiện|xử\\s+lý|hoàn\\s+tất|hoàn\\s+thành|làm)(?:\\s+(?:rồi|giúp|cho|theo|yêu\\s+cầu|thao\\s+tác))"),
  wholeWord("(?:xong|hoàn\\s+tất|thành\\s+công)\\s+rồi"),
  "^(?:(?:dạ|vâng|ok|okay|rồi)[,\\s]+)*(?:xong|hoàn\\s+tất|thành\\s+công)(?:\\s+(?:nhé|nha|ạ|rồi))*\\s*[.!…]*$",
  "\\b(?:i['’]ve|i\\s+have|it['’]s|it\\s+is|that['’]s|that\\s+is|everything\\s+is|everything['’]s|you['’]re|you\\s+are)\\s+(?:now\\s+|just\\s+|already\\s+|all\\s+)*(?:done|set|finished|completed?|taken\\s+care\\s+of)\\b",
  "\\b(?:it|that|this)\\s+(?:has|have)\\s+(?:now\\s+|just\\s+|already\\s+)?been\\s+(?:done|completed|processed|taken\\s+care\\s+of)\\b",
  "^(?:(?:ok|okay|great|alright)[,\\s]+)*(?:all\\s+)?(?:done|set|finished|completed)\\s*[.!…]*$",
  "\\bi\\s+did\\s+(?:it|that|this)\\b",
  "\\b(?:it|that)\\s+went\\s+through\\b",
] as const;
