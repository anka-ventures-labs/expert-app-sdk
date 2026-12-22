import { canonicalJson, isPlainObject, isWellFormedText, validateActionInput } from "./action-schema.js";
import { toAppToolDefinitions, type AppToolDefinition } from "./action-tools.js";
import {
  AppLinkError,
  buildAppLink,
  confirmationTtlSeconds,
  defineAppCapabilities,
  localize,
  resolveCapabilityView,
  type ActionConfirmationSummary,
  type ActionExecutionContext,
  type ActionOutcome,
  type ActionPolicy,
  type AppActionDefinition,
  type AppCapabilities,
  type AppChannel,
  type AppLocale,
  type CapabilityView,
  type CapabilityViewOptions,
  type ConfirmFirstAction,
  type JsonObject,
  type Localized,
  type VerifiedAppLink,
} from "./capabilities.js";
import { findCredentialLeak } from "./credential-scan.js";
import {
  bindingKey,
  type ActionBinding,
  type ActionRef,
  type PendingActionRecord,
  type PendingActionStore,
} from "./pending-store.js";
import { exactHttpsOrigin } from "./proxy.js";
import type { MaybePromise, OrdinaryPrivateScope } from "./types.js";

export type ActionReceiptStatus =
  | "executed"
  | "confirmation_required"
  | "handoff"
  | "needs_input"
  | "refused"
  | "failed"
  | "uncertain"
  | "cancelled"
  | "expired";

export interface ActionExecutionReceipt {
  readonly receiptId: string;
  readonly actionId: string;
  readonly policy: ActionPolicy;
  readonly status: ActionReceiptStatus;
  /** Server-authored, localized, safe to show. */
  readonly summary: string;
  /** Why it was refused, when the UI shows that case differently. */
  readonly reasonCode?: "stale";
  readonly data?: JsonObject;
  readonly link?: VerifiedAppLink;
  readonly guideId?: string;
  /** Present only for confirmation_required. Never serialized to the model. */
  readonly confirmation?: {
    readonly confirmationId: string;
    readonly code?: string;
    readonly expiresAt: string;
    readonly title: string;
    readonly lines: readonly string[];
    readonly cost?: string;
    readonly confirmLabel: string;
    readonly cancelLabel: string;
  };
  readonly idempotencyKey: string;
  readonly issuedAt: string;
  /** True when this receipt was returned again for a repeated call or click. */
  readonly replayed: boolean;
}

/** What the model receives as the tool result. Built only by the executor. */
export interface ActionToolResult {
  readonly status: ActionReceiptStatus | "not_available" | "invalid_input";
  readonly summary: string;
  readonly data?: JsonObject;
  readonly link?: { readonly label: string; readonly url: string };
  /** Fixed server sentence for this status: what the model may and may not say. */
  readonly instruction: string;
  readonly errors?: readonly string[];
}

export interface AppActionChip {
  readonly id: string;
  readonly kind: "navigate" | "handoff" | "confirm" | "cancel";
  readonly label: string;
  readonly actionId: string;
  /** navigate, handoff */
  readonly link?: VerifiedAppLink;
  /** confirm, cancel on web and panel */
  readonly confirmationId?: string;
  /** confirm, cancel on a private bot channel */
  readonly code?: string;
  readonly tone: "primary" | "secondary" | "accent";
  readonly commerce: boolean;
}

export type ActionAuthorizationPhase = "dispatch" | "confirm" | "replay";

/** Built by the server for one authenticated user turn. */
export interface ActionTurn<THost> extends Required<CapabilityViewOptions> {
  readonly bindingRevision: string;
  /**
   * Recheck the authenticated binding, current policy and the user's request at
   * each effect boundary. Only `true` allows it; a throw denies.
   */
  readonly authorize: (
    actionId: string,
    input: JsonObject,
    phase: ActionAuthorizationPhase,
  ) => MaybePromise<boolean>;
  readonly scope: OrdinaryPrivateScope;
  /** Stable per user turn (request key, bot update id). Idempotency is derived from it. */
  readonly turnId: string;
  readonly host: THost;
  readonly signal?: AbortSignal;
}

export interface ActionTurnSession<THost> {
  readonly view: CapabilityView<THost>;
  readonly tools: readonly AppToolDefinition[];
  execute(
    toolName: string,
    rawInput: unknown,
    call?: { readonly toolCallId?: string },
  ): Promise<ActionToolResult>;
  readonly receipts: readonly ActionExecutionReceipt[];
  chips(): readonly AppActionChip[];
}

export interface ActionAuditEvent {
  readonly type:
    | "executed"
    | "proposed"
    | "confirmed"
    | "cancelled"
    | "handoff"
    | "refused"
    | "failed"
    | "uncertain"
    | "expired"
    | "leak_blocked";
  readonly actionId: string;
  readonly policy: ActionPolicy;
  readonly channel: AppChannel;
  readonly durationMs: number;
  /** A fixed code from this package. Never input, a summary or an error message. */
  readonly reason?: string;
}

export type ActionDecisionResult =
  | ActionExecutionReceipt
  | { readonly status: "expired" | "uncertain" | "refused"; readonly summary: string };

export type ActionDecisionInput<THost> = ActionTurn<THost> & { readonly ref: ActionRef };

export interface AppActionExecutor<THost> {
  forTurn(turn: ActionTurn<THost>): ActionTurnSession<THost>;
  confirm(input: ActionDecisionInput<THost>): Promise<ActionDecisionResult>;
  cancel(input: ActionDecisionInput<THost>): Promise<ActionDecisionResult>;
}

export interface AppActionExecutorOptions<THost> {
  readonly capabilities: AppCapabilities<THost>;
  /** Canonical https origin of the app. Every link is built from it. */
  readonly origin: string;
  /** Required if the registry has any confirm_first action. */
  readonly pendingStore?: PendingActionStore;
  /** Names of the app's other tools, to refuse a collision at construction. */
  readonly reservedToolNames?: readonly string[];
  readonly now?: () => Date;
  /** Default 8. */
  readonly maxCallsPerTurn?: number;
  readonly onEvent?: (event: ActionAuditEvent, scope: OrdinaryPrivateScope) => void;
}

const MAX_SUMMARY_LENGTH = 1_000;
const MAX_CONFIRMATION_LINES = 20;
const MAX_FINGERPRINT_LENGTH = 1_024;
const MAX_DATA_LENGTH = 16_384;
const MAX_DATA_DEPTH = 10;
const CONFIRMATION_ID = /^[A-Za-z0-9_-]{22}$/;
const CONFIRMATION_CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

type Copy = { readonly vi: string; readonly en: string };
const COPY = {
  notAvailable: { vi: "Thao tác này không có ở đây.", en: "That action is not available here." },
  invalidInput: { vi: "Thông tin cho thao tác chưa hợp lệ.", en: "The details for that action are not valid." },
  tooMany: { vi: "Đã có quá nhiều thao tác trong lượt này.", en: "Too many actions in this turn." },
  oneAtATime: {
    vi: "Mỗi lượt chỉ thực hiện một thay đổi. Thay đổi này chưa được thực hiện.",
    en: "Only one change per turn. This change was not made.",
  },
  notAuthorized: { vi: "Hiện không thể thực hiện thao tác này.", en: "This action is not allowed right now." },
  executedGeneric: { vi: "Thao tác đã được thực hiện.", en: "The action was carried out." },
  failed: { vi: "Thao tác không thành công. Chưa có gì thay đổi.", en: "It did not go through. Nothing was changed." },
  uncertain: {
    vi: "Chưa xác nhận được kết quả. Hãy kiểm tra trước khi thử lại.",
    en: "We could not confirm the result. Check before trying again.",
  },
  unresolved: {
    vi: "Một thao tác trước đó chưa rõ kết quả. Hãy kiểm tra trước khi tạo yêu cầu mới.",
    en: "An earlier action has no confirmed result yet. Check it before making a new request.",
  },
  needsInput: { vi: "Cần thêm thông tin cho thao tác này.", en: "This action needs more details." },
  refused: { vi: "Không thể thực hiện thao tác này.", en: "This action could not be done." },
  proposed: {
    vi: "Chưa thực hiện. Đang chờ bạn xác nhận.",
    en: "Not done yet. Waiting for your confirmation.",
  },
  settled: {
    vi: "Yêu cầu này đã được xử lý trước đó.",
    en: "This request was already handled.",
  },
  cancelled: { vi: "Đã hủy. Chưa có gì thay đổi.", en: "Cancelled. Nothing was changed." },
  expired: {
    vi: "Yêu cầu này không còn hiệu lực. Hãy yêu cầu lại nếu vẫn cần.",
    en: "This request is no longer valid. Ask again if you still need it.",
  },
  stale: {
    vi: "Thông tin đã thay đổi từ lúc đề xuất. Chưa có gì được thực hiện, hãy yêu cầu lại.",
    en: "Something changed since this was proposed. Nothing was done; ask again.",
  },
  confirmLabel: { vi: "Xác nhận", en: "Confirm" },
  cancelLabel: { vi: "Hủy", en: "Cancel" },
} satisfies Record<string, Copy>;

const INSTRUCTIONS: Readonly<Record<ActionToolResult["status"], string>> = {
  executed: "Done. Report only what the summary says. Do not add details that are not in this result.",
  confirmation_required:
    "NOT done yet. Say it has not happened and ask the user to press Confirm below. Do not call this tool again.",
  handoff:
    "You cannot do this for the user and it is not done. Ask the user to press the button that opens the page.",
  needs_input: "Not done. Ask the user for the missing details.",
  refused: "Not done. Tell the user the reason in the summary. Do not retry.",
  failed: "Not done. Tell the user it did not go through. Do not retry on your own.",
  uncertain:
    "The result is unknown. Do not say it worked or failed. Ask the user to check. Never call this again.",
  cancelled: "Cancelled. Nothing was changed.",
  expired: "The request is no longer valid. Nothing was done.",
  not_available: "This action does not exist here. Do not claim it and do not suggest it.",
  invalid_input: "Not done. Fix the listed fields using only what the user said, or ask the user.",
};

const BOT_CHANNELS: ReadonlySet<AppChannel> = new Set(["atum_bot", "telegram", "zalo"]);

function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function randomId(): string {
  const bytes = randomBytes(16);
  let output = "";
  for (let index = 0; index < 16; index += 3) {
    const chunk =
      ((bytes[index] as number) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
    const characters = index + 2 < 16 ? 4 : 2;
    for (let position = 0; position < characters; position += 1) {
      output += BASE64URL[(chunk >> (18 - position * 6)) & 63];
    }
  }
  return output;
}

/** 80 random bits. 256 is a multiple of 32, so the low five bits are unbiased. */
function randomCode(): string {
  return Array.from(randomBytes(16), (byte) => CROCKFORD[byte & 31]).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isLocalized(value: unknown): value is Localized {
  return (
    typeof value === "string" ||
    (isPlainObject(value) && typeof value.vi === "string" && typeof value.en === "string")
  );
}

/** Server-authored text, or null when it is not fit to store and show. */
function displayText(value: unknown, locale: AppLocale): string | null {
  if (!isLocalized(value)) return null;
  const text = localize(value, locale).trim();
  return text !== "" && text.length <= MAX_SUMMARY_LENGTH && isWellFormedText(text) ? text : null;
}

function isJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth >= MAX_DATA_DEPTH) return false;
  if (Array.isArray(value)) return value.every((entry) => isJson(entry, depth + 1));
  return (
    isPlainObject(value) &&
    Object.values(value).every((entry) => entry === undefined || isJson(entry, depth + 1))
  );
}

/** A plain JSON copy, or null when the value is not bounded, plain JSON. */
function jsonCopy(value: unknown): JsonObject | null {
  try {
    if (!isPlainObject(value) || !isJson(value)) return null;
    const text = JSON.stringify(value);
    return text.length > MAX_DATA_LENGTH ? null : (JSON.parse(text) as JsonObject);
  } catch {
    return null;
  }
}

function freezeReceipt(receipt: ActionExecutionReceipt): ActionExecutionReceipt {
  return Object.freeze(receipt);
}

function isMutation(action: AppActionDefinition<never>): boolean {
  return (
    action.policy === "confirm_first" || (action.policy === "execute_now" && action.effect !== "read")
  );
}

function checkedTurn<THost>(turn: ActionTurn<THost>): ActionTurn<THost> {
  const { scope } = turn;
  const opaque = [turn.turnId, turn.bindingRevision, scope?.appId, scope?.accountId, scope?.conversationId];
  if (scope?.kind !== "ordinary-private" || opaque.some((value) => typeof value !== "string" || value === "")) {
    throw new TypeError("An action turn needs a complete private scope, bindingRevision and turnId");
  }
  if (typeof turn.authorize !== "function") throw new TypeError("An action turn needs authorize");
  if (typeof turn.commerceFree !== "boolean" || typeof turn.shared !== "boolean" ||
      !turn.channel || !turn.locale) throw new TypeError("A turn needs explicit surface policy");
  return Object.freeze({ ...turn, scope: Object.freeze({ ...scope }) });
}

function contractHash<T>(action: ConfirmFirstAction<T>): Promise<string> {
  return sha256Hex(canonicalJson([
    action.id, action.policy, action.effect, action.commerce ?? false, action.screen ?? null,
    action.input, action.publicData ?? null,
  ]));
}

export function createAppActionExecutor<THost>(
  options: AppActionExecutorOptions<THost>,
): AppActionExecutor<THost> {
  const capabilities = defineAppCapabilities(options.capabilities);
  const origin = exactHttpsOrigin(options.origin);
  if (origin === null || origin !== options.origin) {
    throw new TypeError("origin must be a canonical https origin");
  }
  const { pendingStore } = options;
  if (!pendingStore && capabilities.actions.some((action) => action.policy === "confirm_first")) {
    throw new TypeError("A registry with confirm_first actions needs a pendingStore");
  }
  const maxCalls = options.maxCallsPerTurn ?? 8;
  if (!Number.isInteger(maxCalls) || maxCalls < 1) {
    throw new TypeError("maxCallsPerTurn must be a positive integer");
  }
  const navigateToolName = resolveCapabilityView(capabilities).navigateToolName;
  const ownNames = new Set([navigateToolName, ...capabilities.actions.map((action) => action.id)]);
  for (const name of options.reservedToolNames ?? []) {
    if (ownNames.has(name)) throw new TypeError(`Tool name "${name}" is already used by the app`);
  }
  const now = options.now ?? (() => new Date());

  interface Trace {
    readonly turn: ActionTurn<THost>;
    readonly actionId: string;
    readonly policy: ActionPolicy;
    readonly startedAt: number;
  }
  const trace = (turn: ActionTurn<THost>, actionId: string, policy: ActionPolicy): Trace => ({
    turn,
    actionId,
    policy,
    startedAt: now().getTime(),
  });
  const emit = (at: Trace, type: ActionAuditEvent["type"], reason?: string) => {
    try {
      options.onEvent?.(
        {
          type,
          actionId: at.actionId,
          policy: at.policy,
          channel: at.turn.channel,
          durationMs: Math.max(0, now().getTime() - at.startedAt),
          ...(reason === undefined ? {} : { reason }),
        },
        at.turn.scope,
      );
    } catch {
      // Telemetry must never change the outcome of an action.
    }
  };

  const allowed = async (
    turn: ActionTurn<THost>,
    actionId: string,
    input: JsonObject,
    phase: ActionAuthorizationPhase,
  ): Promise<boolean> => {
    try {
      return (await turn.authorize(actionId, input, phase)) === true;
    } catch {
      return false;
    }
  };

  const contextOf = (
    turn: ActionTurn<THost>,
    locale: AppLocale,
    idempotencyKey: string,
  ): ActionExecutionContext<THost> => ({
    scope: turn.scope,
    channel: turn.channel,
    locale,
    commerceFree: turn.commerceFree,
    idempotencyKey,
    signal: turn.signal,
    host: turn.host,
  });

  /** A link that cannot be built is dropped: it never changes what happened. */
  const tryLink = (
    view: CapabilityView<THost>,
    screenId: string | undefined,
    params?: Readonly<Record<string, string>>,
  ): VerifiedAppLink | undefined => {
    if (screenId === undefined) return undefined;
    try {
      return buildAppLink(view, origin, screenId, params);
    } catch {
      return undefined;
    }
  };

  interface Projection {
    readonly status: ActionReceiptStatus;
    readonly summary: string;
    readonly data?: JsonObject;
    readonly link?: VerifiedAppLink;
    readonly event: ActionAuditEvent["type"];
    readonly reason?: string;
    readonly leaked: boolean;
  }

  /** Turn an untrusted handler result into a safe one. The status always survives. */
  const project = (
    view: CapabilityView<THost>,
    action: AppActionDefinition<THost>,
    locale: AppLocale,
    outcome: ActionOutcome,
    secrets: readonly string[],
  ): Projection => {
    const safeText = (value: unknown, fallback: Copy) => {
      const text = displayText(value, locale);
      if (text === null) return { text: fallback[locale], leaked: false };
      const leaked = findCredentialLeak(text) !== null || secrets.some((secret) => text.includes(secret));
      return { text: leaked ? fallback[locale] : text, leaked };
    };
    const raw: unknown = outcome;
    const status = isPlainObject(raw) ? raw.status : undefined;
    switch (status) {
      case "ok": {
        const ok = outcome as Extract<ActionOutcome, { status: "ok" }>;
        const summary = safeText(ok.summary, COPY.executedGeneric);
        const data = ok.data === undefined ? null : jsonCopy(ok.data);
        const dataText = data === null ? "" : JSON.stringify(data);
        const dataLeaked =
          data !== null &&
          (findCredentialLeak(data) !== null || secrets.some((secret) => dataText.includes(secret)));
        const publicData = data && action.publicData ? validateActionInput(action.publicData, data) : null;
        const link =
          ok.screen === undefined
            ? tryLink(view, action.screen)
            : tryLink(view, ok.screen?.id, ok.screen?.params);
        const leaked = summary.leaked || dataLeaked ||
          (link !== undefined && secrets.some((secret) => link.url.includes(secret)));
        return {
          status: "executed",
          summary: leaked ? COPY.executedGeneric[locale] : summary.text,
          ...(publicData?.ok && !leaked ? { data: publicData.value } : {}),
          ...(link === undefined || leaked ? {} : { link }),
          event: "executed",
          leaked,
        };
      }
      case "needs_input": {
        const summary = safeText(
          (outcome as Extract<ActionOutcome, { status: "needs_input" }>).message,
          COPY.needsInput,
        );
        return { status: "needs_input", summary: summary.text, event: "refused", reason: "needs_input", leaked: summary.leaked };
      }
      case "refused": {
        const refused = outcome as Extract<ActionOutcome, { status: "refused" }>;
        const summary = safeText(refused.reason, COPY.refused);
        const link = tryLink(view, refused.handoffScreen);
        return {
          status: "refused",
          summary: summary.text,
          ...(link === undefined ? {} : { link }),
          event: "refused",
          reason: "handler_refused",
          leaked: summary.leaked,
        };
      }
      case "failed":
        return { status: "failed", summary: COPY.failed[locale], event: "failed", reason: "handler_failed", leaked: false };
      default:
        // `uncertain`, or something this package does not understand after code ran.
        return action.effect === "read"
          ? { status: "failed", summary: COPY.failed[locale], event: "failed", reason: "read_unresolved", leaked: false }
          : {
              status: "uncertain",
              summary: COPY.uncertain[locale],
              ...(() => {
                const link = tryLink(view, action.screen);
                return link === undefined ? {} : { link };
              })(),
              event: "uncertain",
              reason: status === "uncertain" ? "handler_uncertain" : "handler_unresolved",
              leaked: false,
            };
    }
  };

  /** A throw after the handler started may hide a completed write. */
  const runHandler = async (run: () => MaybePromise<ActionOutcome>): Promise<ActionOutcome> => {
    try {
      return await run();
    } catch {
      return { status: "uncertain" };
    }
  };

  type PreparedSummary = PendingActionRecord["summary"];
  const prepared = async (
    action: ConfirmFirstAction<THost>,
    input: JsonObject,
    context: ActionExecutionContext<THost>,
  ): Promise<{ summary: PreparedSummary; fingerprint: string } | "failed" | "leaked"> => {
    let snapshot: { readonly summary: ActionConfirmationSummary; readonly fingerprint: string };
    try {
      snapshot = await action.prepare(input, context);
    } catch {
      return "failed";
    }
    if (!isPlainObject(snapshot) || !isPlainObject(snapshot.summary)) return "failed";
    const { fingerprint } = snapshot;
    const { title: rawTitle, lines: rawLines, cost: rawCost } = snapshot.summary;
    const title = displayText(rawTitle, context.locale);
    if (
      title === null ||
      !Array.isArray(rawLines) ||
      rawLines.length === 0 ||
      rawLines.length > MAX_CONFIRMATION_LINES ||
      typeof fingerprint !== "string" ||
      fingerprint === "" ||
      fingerprint.length > MAX_FINGERPRINT_LENGTH
    ) {
      return "failed";
    }
    const lines = rawLines.map((line) => displayText(line, context.locale));
    const cost = rawCost === undefined ? undefined : displayText(rawCost, context.locale);
    if (lines.includes(null) || cost === null) return "failed";
    const summary = Object.freeze({
      title,
      lines: Object.freeze(lines as string[]),
      ...(cost === undefined ? {} : { cost }),
    });
    return findCredentialLeak([summary, fingerprint]) === null ? { summary, fingerprint } : "leaked";
  };

  const forTurn = (input: ActionTurn<THost>): ActionTurnSession<THost> => {
    const turn = checkedTurn(input);
    const view = resolveCapabilityView(capabilities, turn);
    const { locale } = view.options;
    const tools = toAppToolDefinitions(view);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const receipts: ActionExecutionReceipt[] = [];
    const calls = new Map<string, Promise<ActionToolResult>>();
    /** The one mutation or proposal this turn admitted. */
    let mutation: string | null = null;
    let callCount = 0;

    const bare = (
      status: "not_available" | "invalid_input" | "refused" | "failed",
      copy: Copy,
      errors?: readonly string[],
    ): ActionToolResult =>
      Object.freeze({
        status,
        summary: copy[locale],
        instruction: INSTRUCTIONS[status],
        ...(errors === undefined ? {} : { errors }),
      });

    const record = (receipt: Omit<ActionExecutionReceipt, "receiptId" | "issuedAt" | "replayed">, replayed = false) => {
      const complete = freezeReceipt({
        receiptId: randomId(),
        ...receipt,
        issuedAt: now().toISOString(),
        replayed,
      });
      receipts.push(complete);
      return toToolResult(complete);
    };

    const navigate = async (args: JsonObject, key: string, at: Trace): Promise<ActionToolResult> => {
      const { screen, ...params } = args as Readonly<Record<string, string>>;
      let link: VerifiedAppLink;
      try {
        link = buildAppLink(view, origin, screen as string, params);
      } catch (error) {
        const detail = error instanceof AppLinkError ? `${error.field}:${error.code}` : "input:invalid";
        return bare("invalid_input", COPY.invalidInput, Object.freeze([detail]));
      }
      const guideId = view.screens.find((candidate) => candidate.id === link.screenId)?.guideId;
      emit(at, "executed");
      return record({
        actionId: navigateToolName,
        policy: "execute_now",
        status: "executed",
        summary: locale === "vi" ? `Đã có nút mở «${link.label}».` : `A button to open “${link.label}” is ready.`,
        link,
        ...(guideId === undefined ? {} : { guideId }),
        idempotencyKey: key,
      });
    };

    const finish = (action: AppActionDefinition<THost>, projection: Projection, key: string, at: Trace) => {
      if (projection.leaked) emit(at, "leak_blocked");
      emit(at, projection.event, projection.reason);
      const { status, summary, data, link } = projection;
      return record({
        actionId: action.id,
        policy: action.policy,
        status,
        summary,
        ...(data === undefined ? {} : { data }),
        ...(link === undefined ? {} : { link }),
        idempotencyKey: key,
      });
    };

    const propose = async (
      action: ConfirmFirstAction<THost>,
      args: JsonObject,
      inputHash: string,
      key: string,
      at: Trace,
    ): Promise<ActionToolResult> => {
      const stop = (
        status: "refused" | "failed",
        copy: Copy,
        reason: string,
        event: "refused" | "failed" = status,
      ) => {
        emit(at, event, reason);
        return record({
          actionId: action.id,
          policy: action.policy,
          status,
          summary: copy[locale],
          idempotencyKey: key,
        });
      };
      const snapshot = await prepared(action, args, contextOf(turn, locale, key));
      if (snapshot === "leaked") {
        emit(at, "leak_blocked");
        return stop("failed", COPY.failed, "prepare_leak");
      }
      if (snapshot === "failed") return stop("failed", COPY.failed, "prepare_failed");

      const contract = await contractHash(action);
      const createdAt = now();
      const isBot = BOT_CHANNELS.has(turn.channel);
      const store = pendingStore as PendingActionStore;
      let row: PendingActionRecord | null = null;
      // A collision or a lost reply is safe to repeat: the store resolves a repeated turn first.
      for (let attempt = 0; attempt < 2 && row === null; attempt += 1) {
        try {
          row = await store.propose({
            id: randomId(),
            ...(isBot ? { code: randomCode() } : {}),
            bindingRevision: turn.bindingRevision,
            turnId: turn.turnId,
            scope: turn.scope,
            actionId: action.id,
            input: args,
            inputHash,
            contractHash: contract,
            fingerprint: snapshot.fingerprint,
            channel: turn.channel,
            locale,
            state: "pending",
            summary: snapshot.summary,
            createdAt: createdAt.toISOString(),
            expiresAt: new Date(
              createdAt.getTime() + confirmationTtlSeconds(action) * 1_000,
            ).toISOString(),
          });
        } catch {
          row = null;
        }
      }
      if (row === null || bindingKey(row) !== bindingKey(turn)) {
        return stop("failed", COPY.failed, "store_failed");
      }
      if (row.turnId !== turn.turnId) return stop("refused", COPY.unresolved, "unresolved_predecessor");
      if (row.actionId !== action.id || row.inputHash !== inputHash || row.contractHash !== contract) {
        return stop("refused", COPY.oneAtATime, "changed_retry");
      }
      if (row.state !== "pending" || !(Date.parse(row.expiresAt) > now().getTime())) {
        const settled =
          row.state === "executing" || row.state === "uncertain" ? COPY.uncertain : COPY.settled;
        return stop("refused", settled, "already_settled");
      }
      if (snapshot.fingerprint !== row.fingerprint || canonicalJson(snapshot.summary) !== canonicalJson(row.summary)) {
        return stop("refused", COPY.stale, "stale_retry");
      }
      emit(at, "proposed");
      return record({
        actionId: action.id,
        policy: action.policy,
        status: "confirmation_required",
        summary: COPY.proposed[locale],
        confirmation: Object.freeze({
          confirmationId: row.id,
          ...(row.code === undefined ? {} : { code: row.code }),
          expiresAt: row.expiresAt,
          title: snapshot.summary.title,
          lines: snapshot.summary.lines,
          ...(snapshot.summary.cost === undefined ? {} : { cost: snapshot.summary.cost }),
          confirmLabel: COPY.confirmLabel[locale],
          cancelLabel: COPY.cancelLabel[locale],
        }),
        idempotencyKey: key,
      });
    };

    const dispatch = async (name: string, args: JsonObject, canonical: string): Promise<ActionToolResult> => {
      const action = view.actions.find((candidate) => candidate.id === name);
      const at = trace(turn, name, action?.policy ?? "execute_now");
      const inputHash = await sha256Hex(canonical);
      const key = `act_${await sha256Hex(
        JSON.stringify([
          turn.scope.appId,
          turn.scope.accountId,
          turn.scope.conversationId,
          turn.channel,
          turn.bindingRevision,
          turn.turnId,
          name,
          inputHash,
        ]),
      )}`;
      if (!(await allowed(turn, name, args, "dispatch"))) {
        emit(at, "refused", "not_authorized");
        return record({
          actionId: name,
          policy: at.policy,
          status: "refused",
          summary: COPY.notAuthorized[locale],
          idempotencyKey: key,
        });
      }
      if (!action) return navigate(args, key, at);
      if (turn.signal?.aborted) {
        emit(at, "failed", "aborted");
        return record({
          actionId: name,
          policy: at.policy,
          status: "failed",
          summary: COPY.failed[locale],
          idempotencyKey: key,
        });
      }
      switch (action.policy) {
        case "execute_now": {
          const outcome = await runHandler(() => action.handler(args, contextOf(turn, locale, key)));
          const projection = project(view, action, locale, outcome, [key]);
          // Nothing was written, so a corrected call may still use this turn's one change.
          if (projection.status === "needs_input" && action.effect !== "read") mutation = null;
          return finish(action, projection, key, at);
        }
        case "confirm_first":
          return propose(action, args, inputHash, key, at);
        case "handoff_only": {
          let link: VerifiedAppLink;
          try {
            link = buildAppLink(view, origin, action.handoff.screen, action.handoff.params?.(args));
          } catch {
            emit(at, "failed", "handoff_link");
            return record({
              actionId: name,
              policy: action.policy,
              status: "failed",
              summary: COPY.failed[locale],
              idempotencyKey: key,
            });
          }
          emit(at, "handoff");
          return record({
            actionId: name,
            policy: action.policy,
            status: "handoff",
            summary: localize(action.handoff.reason, locale),
            link: Object.freeze({ ...link, commerce: link.commerce || action.commerce === true }),
            idempotencyKey: key,
          });
        }
      }
    };

    const execute: ActionTurnSession<THost>["execute"] = async (toolName, rawInput) => {
      const tool = typeof toolName === "string" ? byName.get(toolName) : undefined;
      if (!tool) return bare("not_available", COPY.notAvailable);
      callCount += 1;
      if (callCount > maxCalls) return bare("refused", COPY.tooMany);
      const validated = validateActionInput(tool.inputSchema, rawInput);
      if (!validated.ok) return bare("invalid_input", COPY.invalidInput, validated.errors);

      if (findCredentialLeak(validated.value)) {
        emit(trace(turn, tool.name, tool.policy), "leak_blocked");
        return bare("invalid_input", COPY.invalidInput, ["input:credential"]);
      }

      // No await from here to `calls.set`: two parallel calls must not both reserve.
      const canonical = canonicalJson(validated.value);
      const callKey = JSON.stringify([tool.name, canonical]);
      const running = calls.get(callKey);
      if (running) return running;
      const action = view.actions.find((candidate) => candidate.id === tool.name);
      if (action && isMutation(action as AppActionDefinition<never>)) {
        if (mutation !== null) return bare("refused", COPY.oneAtATime);
        mutation = callKey;
      }
      const call = dispatch(tool.name, validated.value, canonical);
      calls.set(callKey, call);
      return call;
    };

    return Object.freeze({
      view,
      tools,
      execute,
      get receipts() {
        return Object.freeze([...receipts]);
      },
      chips: () => toChips(receipts, view, now()),
    });
  };

  const decide = async (
    input: ActionDecisionInput<THost>,
    decision: "confirm" | "cancel",
  ): Promise<ActionDecisionResult> => {
    const turn = checkedTurn(input);
    const view = resolveCapabilityView(capabilities, turn);
    const replyLocale = view.options.locale;
    const generic = (status: "expired" | "uncertain" | "refused", copy: Copy): ActionDecisionResult =>
      Object.freeze({ status, summary: copy[replyLocale] });
    const expired = generic("expired", COPY.expired);

    if (turn.shared) return generic("refused", COPY.notAuthorized);
    const ref = cleanRef(input.ref, turn.channel);
    if (!pendingStore || ref === null) return expired;
    const binding: ActionBinding = {
      scope: turn.scope,
      channel: turn.channel,
      bindingRevision: turn.bindingRevision,
      decisionTurnId: turn.turnId,
    };
    const decided = await pendingStore.decide(binding, ref, decision);
    // The store compares the binding too. This is the second lock.
    if (!decided || bindingKey(decided.row) !== bindingKey(binding)) return expired;
    const { row, won } = decided;
    if ("id" in ref ? ref.id !== row.id : ref.code !== row.code) return expired;
    if (won && row.state !== (decision === "confirm" ? "executing" : "cancelled")) return expired;
    const at = trace(turn, row.actionId, "confirm_first");
    const secrets = [row.id, ...(row.code === undefined ? [] : [row.code])];

    const receiptOf = (
      projection: Pick<Projection, "status" | "summary" | "data" | "link">,
      extra: { readonly reasonCode?: "stale" } = {},
    ): ActionExecutionReceipt =>
      freezeReceipt({
        receiptId: randomId(),
        actionId: row.actionId,
        policy: "confirm_first",
        status: projection.status,
        summary: projection.summary,
        ...extra,
        ...(projection.data === undefined ? {} : { data: projection.data }),
        ...(projection.link === undefined ? {} : { link: projection.link }),
        idempotencyKey: row.id,
        issuedAt: now().toISOString(),
        replayed: false,
      });

    /** The action as it exists now, only if it still means what was proposed. */
    const currentAction = async (): Promise<ConfirmFirstAction<THost> | null> => {
      const action = view.actions.find((candidate) => candidate.id === row.actionId);
      if (!action || action.policy !== "confirm_first" || await contractHash(action) !== row.contractHash) return null;
      const validated = validateActionInput(action.input, row.input);
      if (!validated.ok) return null;
      return (await sha256Hex(canonicalJson(validated.value))) === row.inputHash ? action : null;
    };

    if (decision === "cancel" && won) {
      emit(at, "cancelled");
      return receiptOf({ status: "cancelled", summary: COPY.cancelled[replyLocale] });
    }

    if (!won) {
      if (row.state === "pending" || row.state === "expired" || row.state === "superseded") {
        emit(at, "expired", row.state);
        return expired;
      }
      if (!(await currentAction()) || !(await allowed(turn, row.actionId, row.input, "replay"))) {
        emit(at, "refused", "replay_not_authorized");
        return generic("refused", COPY.notAuthorized);
      }
      if (row.state === "executing" || !row.receipt) {
        return row.state === "cancelled"
          ? receiptOf({ status: "cancelled", summary: COPY.cancelled[replyLocale] })
          : generic("uncertain", COPY.uncertain);
      }
      if (row.receipt.status === "expired") return expired;
      return replayReceipt(row.receipt, view, origin);
    }

    /**
     * Record a terminal result. When that fails after a possible write, nobody
     * can prove the state later, so the answer now is `uncertain` too.
     */
    const settle = async (
      state: "executed" | "failed" | "uncertain" | "cancelled",
      receipt: ActionExecutionReceipt,
      mayHaveWritten: boolean,
    ): Promise<ActionDecisionResult> => {
      try {
        await pendingStore.settle(binding, row.id, state, receipt);
        return receipt;
      } catch {
        emit(at, "uncertain", "settle_failed");
        return mayHaveWritten ? generic("uncertain", COPY.uncertain) : receipt;
      }
    };
    const refuse = (copy: Copy, reason: string, extra?: { readonly reasonCode: "stale" }) => {
      emit(at, "refused", reason);
      return settle("cancelled", receiptOf({ status: "refused", summary: copy[replyLocale] }, extra), false);
    };

    const action = await currentAction();
    if (!action) return refuse(COPY.notAuthorized, "action_changed");
    const expireClaim = async () => {
      await settle("cancelled", receiptOf({ status: "expired", summary: COPY.expired[replyLocale] }), false);
      return expired;
    };
    if (!(Date.parse(row.expiresAt) > now().getTime())) return expireClaim();
    if (turn.signal?.aborted || !(await allowed(turn, row.actionId, row.input, "confirm"))) {
      return refuse(COPY.notAuthorized, "not_authorized");
    }
    // The user approved the text in the locale it was shown in.
    const context = contextOf(turn, row.locale, row.id);
    const snapshot = await prepared(action, row.input, context);
    if (typeof snapshot === "string") {
      if (snapshot === "leaked") emit(at, "leak_blocked");
      emit(at, "failed", "prepare_failed");
      return settle("failed", receiptOf({ status: "failed", summary: COPY.failed[replyLocale] }), false);
    }
    if (
      snapshot.fingerprint !== row.fingerprint ||
      canonicalJson(snapshot.summary) !== canonicalJson(row.summary)
    ) {
      return refuse(COPY.stale, "stale", { reasonCode: "stale" });
    }

    if (turn.signal?.aborted) return refuse(COPY.notAuthorized, "aborted");
    if (!(Date.parse(row.expiresAt) > now().getTime())) return expireClaim();
    emit(at, "confirmed");
    const outcome = await runHandler(() =>
      action.handler(row.input, { ...context, expectedFingerprint: row.fingerprint }),
    );
    const projection = project(view, action, row.locale, outcome, secrets);
    if (projection.leaked) emit(at, "leak_blocked");
    emit(at, projection.event, projection.reason);
    const receipt = receiptOf(projection);
    switch (projection.status) {
      case "executed":
        return settle("executed", receipt, true);
      case "uncertain":
        return settle("uncertain", receipt, true);
      case "failed":
        return settle("failed", receipt, false);
      default:
        return settle("cancelled", receipt, false);
    }
  };

  return Object.freeze({
    forTurn,
    confirm: (input: ActionDecisionInput<THost>) => decide(input, "confirm"),
    cancel: (input: ActionDecisionInput<THost>) => decide(input, "cancel"),
  });
}

/** Web and panel use ids, private bots use codes. The other kind is just unknown. */
function cleanRef(ref: unknown, channel: AppChannel): ActionRef | null {
  if (!isPlainObject(ref)) return null;
  if (BOT_CHANNELS.has(channel)) {
    return typeof ref.code === "string" && CONFIRMATION_CODE.test(ref.code) && !("id" in ref)
      ? { code: ref.code }
      : null;
  }
  return typeof ref.id === "string" && CONFIRMATION_ID.test(ref.id) && !("code" in ref)
    ? { id: ref.id }
    : null;
}

/** A stored receipt, with its link kept only if that screen is still visible here. */
function replayReceipt<THost>(
  stored: ActionExecutionReceipt,
  view: CapabilityView<THost>,
  origin: string,
): ActionExecutionReceipt {
  const { link, confirmation: _confirmation, ...rest } = stored;
  const visible =
    link !== undefined &&
    !(view.options.commerceFree && link.commerce) &&
    link.url === `${origin}${link.path}` &&
    view.screens.some((screen) => screen.id === link.screenId);
  return freezeReceipt({ ...rest, ...(visible ? { link } : {}), replayed: true });
}

/** Explicit allowlist: no ids, codes, keys or confirmation text reach the model. */
function toToolResult(receipt: ActionExecutionReceipt): ActionToolResult {
  return Object.freeze({
    status: receipt.status,
    summary: receipt.summary,
    ...(receipt.data === undefined ? {} : { data: receipt.data }),
    ...(receipt.link === undefined
      ? {}
      : { link: Object.freeze({ label: receipt.link.label, url: receipt.link.url }) }),
    instruction: INSTRUCTIONS[receipt.status],
  });
}

function toChips<THost>(
  receipts: readonly ActionExecutionReceipt[],
  view: CapabilityView<THost>,
  now: Date,
): readonly AppActionChip[] {
  const { locale } = view.options;
  const chips: AppActionChip[] = [];
  const links = new Set<string>();
  const add = (chip: Omit<AppActionChip, "id">) => {
    chips.push(Object.freeze({ id: `${chip.kind}:${chip.actionId}:${chips.length + 1}`, ...chip }));
  };
  for (const receipt of receipts) {
    const { actionId, link, confirmation } = receipt;
    const commerce =
      link?.commerce === true ||
      view.actions.some((action) => action.id === actionId && action.commerce === true);
    if (confirmation) {
      if (Date.parse(confirmation.expiresAt) <= now.getTime()) continue;
      const reference =
        confirmation.code === undefined
          ? { confirmationId: confirmation.confirmationId }
          : { code: confirmation.code };
      add({ kind: "confirm", label: confirmation.confirmLabel, actionId, ...reference, tone: "primary", commerce });
      add({ kind: "cancel", label: confirmation.cancelLabel, actionId, ...reference, tone: "secondary", commerce });
    } else if (link && !links.has(link.url)) {
      links.add(link.url);
      const isHandoff = receipt.status === "handoff" || receipt.status === "refused";
      add({
        kind: isHandoff ? "handoff" : "navigate",
        label: `${locale === "vi" ? "Mở" : "Open"} ${link.label}`,
        actionId,
        link,
        tone: isHandoff ? "primary" : "secondary",
        commerce,
      });
    }
  }
  return Object.freeze(chips);
}
