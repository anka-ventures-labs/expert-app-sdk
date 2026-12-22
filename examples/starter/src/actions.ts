import {
  readAtumActionReply,
  toAtumReplyMarkup,
} from "@anka-ventures/expert-atum/bot-api";
import type { OrdinaryPrivateScope } from "@anka-ventures/expert-runtime";
import {
  createActionConfirmationHandler,
  createAppActionExecutor,
  defineAppCapabilities,
  renderAppCapabilitiesPrompt,
  type ActionAuthorizationPhase,
  type ActionDecisionResult,
  type JsonObject,
  type ActionTurn,
  type ActionTurnSession,
  type AppCapabilities,
  type AppChannel,
  type PendingActionStore,
} from "@anka-ventures/expert-runtime/actions";
import { requestIsSameOrigin } from "@anka-ventures/expert-runtime/proxy";
import {
  createServerTruthGuard,
  guardOptionsFromCapabilities,
  honestFallback,
} from "@anka-ventures/expert-runtime/server-truth";

/** The app's own data. Each write is idempotent by `key`. */
export interface StarterNotebook {
  /** A version of this account's notes, for example a row version. */
  read(scope: OrdinaryPrivateScope): Promise<{ readonly notes: readonly string[]; readonly version: string }>;
  save(scope: OrdinaryPrivateScope, key: string, text: string): Promise<void>;
  /** Deletes all notes in one transaction, only if `version` is still current. */
  clear(scope: OrdinaryPrivateScope, key: string, version: string): Promise<boolean>;
}

interface Host {
  readonly notebook: StarterNotebook;
}

const NO_INPUT = { type: "object", properties: {}, additionalProperties: false } as const;

/** One action per tier: do it now, ask first, or hand over to the user. */
export const STARTER_CAPABILITIES: AppCapabilities<Host> = defineAppCapabilities<Host>({
  appName: "Reflection starter",
  routes: [
    {
      id: "notes",
      path: "/notes",
      label: "Ghi chú",
      description: "Ghi chú đã lưu",
      whenToSuggest: "người dùng hỏi ghi chú ở đâu",
      localized: {
        en: { label: "Notes", description: "Saved notes", whenToSuggest: "the user asks where their notes are" },
      },
    },
    {
      id: "privacy",
      path: "/privacy",
      label: "Quyền riêng tư",
      description: "Quản lý đồng ý",
      whenToSuggest: "người dùng muốn đổi đồng ý",
      localized: {
        en: { label: "Privacy", description: "Manage consent", whenToSuggest: "the user wants to change consent" },
      },
    },
  ],
  actions: [
    {
      id: "save_note",
      label: { vi: "Lưu ghi chú", en: "Save a note" },
      description: "Saves one private note.",
      whenToUse: "The user asks to save or remember a note.",
      effect: "create",
      policy: "execute_now",
      screen: "notes",
      input: {
        type: "object",
        properties: { text: { type: "string", minLength: 1, maxLength: 500 } },
        required: ["text"],
        additionalProperties: false,
      },
      claimPatterns: [/lưu (?:lại )?(?:một )?ghi chú/iu, /saved (?:the|your|a) note/iu],
      handler: async (input, { host, scope, idempotencyKey }) => {
        await host.notebook.save(scope, idempotencyKey, String(input.text));
        return { status: "ok", summary: { vi: "Đã lưu ghi chú.", en: "Note saved." } };
      },
    },
    {
      id: "clear_notes",
      label: { vi: "Xóa mọi ghi chú", en: "Delete all notes" },
      description: "Deletes every note of the user.",
      whenToUse: "The user asks to delete all their notes.",
      effect: "delete",
      policy: "confirm_first",
      screen: "notes",
      input: NO_INPUT,
      claimPatterns: [/xóa (?:mọi|tất cả|hết) ghi chú/iu, /deleted (?:all )?(?:of )?your notes/iu],
      prepare: async (_input, { host, scope }) => {
        const { notes, version } = await host.notebook.read(scope);
        return {
          summary: {
            title: { vi: "Xóa mọi ghi chú", en: "Delete all notes" },
            lines: [{ vi: `Sẽ xóa ${notes.length} ghi chú.`, en: `Notes to delete: ${notes.length}.` }],
          },
          fingerprint: version,
        };
      },
      handler: async (_input, { host, scope, idempotencyKey, expectedFingerprint }) =>
        (await host.notebook.clear(scope, idempotencyKey, expectedFingerprint))
          ? { status: "ok", summary: { vi: "Đã xóa mọi ghi chú.", en: "All notes deleted." } }
          : { status: "refused", reason: { vi: "Ghi chú đã thay đổi. Hãy yêu cầu lại.", en: "Your notes changed. Ask again." } },
    },
    {
      id: "allow_sharing",
      label: { vi: "Bật chia sẻ", en: "Turn on sharing" },
      description: "Opens the privacy page, where the user can turn sharing on.",
      whenToUse: "The user wants to turn sharing on.",
      effect: "opt_in",
      policy: "handoff_only",
      input: NO_INPUT,
      claimPatterns: [/bật chia sẻ/iu, /turned on sharing/iu],
      handoff: {
        screen: "privacy",
        reason: { vi: "Chỉ bạn mới có thể đồng ý.", en: "Only you can give consent." },
      },
    },
  ],
});

export interface StarterActionsConfig {
  /** Canonical https origin of the app. */
  readonly origin: string;
  readonly notebook: StarterNotebook;
  /** Durable in production: a confirmation must survive a restart. */
  readonly pendingStore: PendingActionStore;
  /**
   * Recheck at every write that this account may still act: the session or link
   * is current and the account is not suspended.
   */
  readonly authorize: (
    scope: OrdinaryPrivateScope, actionId: string, input: JsonObject, phase: ActionAuthorizationPhase,
    turn: StarterActionTurn,
  ) => boolean | Promise<boolean>;
}

export interface StarterActionTurn {
  /** From the app's own authentication. Never from the request body or the model. */
  readonly scope: OrdinaryPrivateScope;
  /** Changes with the session or link that authenticated the user. */
  readonly bindingRevision: string;
  /** Stable for one user message: the request id, or the bot update id. */
  readonly turnId: string;
  readonly channel: Extract<AppChannel, "web" | "atum_bot">;
  readonly locale: "vi" | "en";
}

/** Everything a turn needs to offer, run, confirm and report app actions. */
export function createStarterActions(config: StarterActionsConfig) {
  const executor = createAppActionExecutor<Host>({
    capabilities: STARTER_CAPABILITIES,
    origin: config.origin,
    pendingStore: config.pendingStore,
  });
  const guard = createServerTruthGuard(guardOptionsFromCapabilities(STARTER_CAPABILITIES));
  const host: Host = { notebook: config.notebook };
  const turnFor = (turn: StarterActionTurn): ActionTurn<Host> => ({
    ...turn,
    commerceFree: true,
    shared: false,
    authorize: (actionId, input, phase) => config.authorize(turn.scope, actionId, input, phase, turn),
    host,
  });

  return Object.freeze({
    /** Start of a turn. Give the model `prompt` and `session.tools`; run its calls with `session.execute`. */
    begin(turn: StarterActionTurn) {
      const session = executor.forTurn(turnFor(turn));
      return { session, prompt: renderAppCapabilitiesPrompt(session.view) };
    },

    /** End of a turn: the reply without any claim that no receipt proves. */
    async finish(session: ActionTurnSession<Host>, reply: string): Promise<string> {
      const { text } = await guard.guard({ text: reply, receipts: session.receipts });
      return text.trim() || honestFallback(session.view.options.locale);
    },

    /** Buttons for a bot reply. */
    atumButtons: (session: ActionTurnSession<Host>) =>
      toAtumReplyMarkup(session.chips(), { commerceFree: true }),

    /**
     * Call this first for each private bot text. Null means an ordinary message;
     * otherwise the button is handled and the model must not see the text.
     */
    async answerAtumReply(text: string, turn: StarterActionTurn): Promise<ActionDecisionResult | null> {
      const reply = readAtumActionReply(text);
      if (!reply) {
        // Quoted or malformed decisions must never fall through to model history.
        if (!/(?:^|[^a-z0-9])[0-9a-hjkmnp-tv-z]{16}(?![a-z0-9])/i.test(text)) return null;
        return { status: "refused", summary: honestFallback(turn.locale) };
      }
      return executor[reply.decision]({ ...turnFor(turn), ref: { code: reply.code } });
    },

    /** `POST` route behind the web confirm card. */
    confirmPost: (authenticate: (request: Request) => Promise<StarterActionTurn | null>) =>
      createActionConfirmationHandler<Host>({
        executor,
        isSameOrigin: (request) => requestIsSameOrigin(request, { configuredOrigin: config.origin }),
        authenticate: async (request) => {
          const turn = await authenticate(request);
          return turn && turnFor(turn);
        },
      }),
  });
}
