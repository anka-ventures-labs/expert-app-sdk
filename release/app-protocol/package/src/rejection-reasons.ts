import { z } from "zod";

/**
 * Frozen table of the Bot API's 4xx error descriptions, mapped to a closed set
 * of reasons an app can act on (for example a plain-text fallback after
 * `parse_entities`, or fallback buttons after `button_route_invalid`).
 *
 * Every 4xx description the Shell's app-facing Bot API handlers can return is
 * listed here. A Shell test fails when a handler gains a description the table
 * lacks, or when an entry no longer matches anything the Shell returns.
 * Changing a description therefore changes this table, its version and the
 * behavioural vectors in the same review.
 *
 * A definite refusal applies only to this attempt. A later refusal cannot
 * resolve an earlier uncertain send. In particular, a rate limit may apply
 * before the server checks a saved receipt. A conflict or an ambiguous panel
 * response requires reconciliation before another side effect.
 */
export const BOT_API_REJECTION_TABLE_VERSION = "atum.bot-api-rejections/1.1" as const;

export const BOT_API_REJECTION_REASONS = [
  "parse_entities",
  "button_route_invalid",
  "button_url_invalid",
  "unsupported_button_type",
  "unsupported_parameter",
  "unsupported_method",
  "chat_not_found",
  "access_revoked",
  "capability_not_approved",
  "file_unavailable",
  "invalid_parameters",
  "revision_mismatch",
  "binding_revision_mismatch",
  "report_seq_conflict",
  "webhook_config_conflict",
  "idempotency_conflict",
  "rate_limited",
  "unauthorized",
  "not_found",
  "method_not_allowed",
] as const;

export const BotApiRejectionReasonSchema = z.enum(BOT_API_REJECTION_REASONS);
export type BotApiRejectionReason = z.infer<typeof BotApiRejectionReasonSchema>;

export interface BotApiRejectionRule {
  /** The envelope's `error_code` (equal to the HTTP status). */
  readonly status: number;
  /** The exact description, or the fixed prefix of a parameterised one. */
  readonly description: string;
  readonly match: "exact" | "prefix";
  readonly reason: BotApiRejectionReason;
  readonly definite: boolean;
}

const rule = (
  status: number,
  description: string,
  reason: BotApiRejectionReason,
  match: "exact" | "prefix" = "exact",
  definite = true,
): BotApiRejectionRule => Object.freeze({ status, description, match, reason, definite });

export const BOT_API_REJECTION_RULES: readonly BotApiRejectionRule[] = Object.freeze([
  // Formatting and buttons (sendMessage, sendPhoto, setChatChips).
  rule(400, "Bad Request: can't parse entities", "parse_entities"),
  rule(400, "Bad Request: BUTTON_ROUTE_INVALID", "button_route_invalid"),
  rule(400, "Bad Request: BUTTON_URL_INVALID", "button_url_invalid"),
  rule(400, "Bad Request: unsupported_button_type: ", "unsupported_button_type", "prefix"),
  // Request validation.
  rule(400, "Bad Request: unsupported_parameter: ", "unsupported_parameter", "prefix"),
  rule(400, "Bad Request: unsupported_method: ", "unsupported_method", "prefix"),
  rule(400, "Bad Request: chat not found", "chat_not_found"),
  rule(400, "Bad Request: file is no longer available", "file_unavailable"),
  rule(400, "Bad Request: invalid parameters", "invalid_parameters"),
  rule(400, "Bad Request: unsupported action: ", "invalid_parameters", "prefix"),
  rule(400, "Bad Request: unsupported parse_mode", "invalid_parameters"),
  rule(400, "Bad Request: message text is empty", "invalid_parameters"),
  rule(400, "Bad Request: caption is empty", "invalid_parameters"),
  rule(400, "Bad Request: message is too long", "invalid_parameters"),
  rule(400, "Bad Request: caption is too long", "invalid_parameters"),
  rule(400, "Bad Request: invalid_unicode", "invalid_parameters"),
  rule(400, "Bad Request: invalid JSON", "invalid_parameters"),
  rule(400, "Bad Request: request body is too large", "invalid_parameters"),
  rule(400, "Bad Request: invalid idempotency key", "invalid_parameters"),
  rule(400, "Bad Request: chips payload is too large", "invalid_parameters"),
  // The panel maps validation failures and already-committed link attempts to this same response.
  rule(400, "Bad Request: invalid panel operation", "invalid_parameters", "exact", false),
  rule(400, "Bad Request: webhook URL is not an approved app origin", "invalid_parameters"),
  // sendPhoto URL fetch.
  rule(400, "Bad Request: invalid photo URL", "invalid_parameters"),
  rule(400, "Bad Request: failed to get HTTP URL content", "invalid_parameters"),
  rule(400, "Bad Request: photo is too large", "invalid_parameters"),
  rule(400, "Bad Request: photo has too many pixels", "invalid_parameters"),
  rule(400, "Bad Request: unsupported photo type", "invalid_parameters"),
  rule(400, "Bad Request: invalid photo", "invalid_parameters"),
  // Authority.
  rule(401, "Unauthorized", "unauthorized"),
  rule(403, "Forbidden: bot cannot access this chat", "access_revoked"),
  rule(403, "Forbidden: chat_chips capability is not approved", "capability_not_approved"),
  rule(404, "Not Found", "not_found"),
  rule(405, "Method Not Allowed", "method_not_allowed"),
  // Compare-and-set refusals: nothing changed.
  rule(409, "Conflict: report_seq_conflict", "report_seq_conflict"),
  rule(409, "Conflict: revision_mismatch", "revision_mismatch"),
  rule(409, "Conflict: binding_revision_mismatch", "binding_revision_mismatch"),
  rule(409, "Conflict: webhook configuration changed", "webhook_config_conflict"),
  // The key was already used for a different request: the original may have been delivered.
  rule(409, "Conflict: idempotency key reused", "idempotency_conflict", "exact", false),
  rule(429, "Too Many Requests", "rate_limited"),
]);

export interface BotApiRejectionMatch {
  readonly reason: BotApiRejectionReason;
  readonly definite: boolean;
  /** The parameter of a prefix match, for example `atum_route` in `unsupported_button_type: atum_route`. */
  readonly detail?: string;
}

/**
 * Look up an error envelope's `error_code` and `description` in the frozen
 * table. Returns `undefined` for a description the table does not list; the
 * caller decides how to treat it (the SDK reports it as `unspecified`).
 */
export function classifyBotApiRejection(errorCode: number, description: string): BotApiRejectionMatch | undefined {
  for (const entry of BOT_API_REJECTION_RULES) {
    if (entry.status !== errorCode) continue;
    if (entry.match === "exact" ? description === entry.description : description.startsWith(entry.description)) {
      const detail = entry.match === "prefix" ? description.slice(entry.description.length) : undefined;
      if (detail === "" && entry.reason !== "unsupported_parameter") continue;
      return detail === undefined
        ? { reason: entry.reason, definite: entry.definite }
        : { reason: entry.reason, definite: entry.definite, detail };
    }
  }
  return undefined;
}
