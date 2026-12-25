import type { InlineActionChip } from "./app-navigation.js";
import type { ActionExecutionReceipt, ActionReceiptStatus, AppActionChip } from "./action-executor.js";
import type { ActionInputProperty, ActionInputSchema } from "./action-schema.js";
import {
  isRegisteredView,
  requiredScreenParams,
  type ActionPolicy,
  type AppScreenDefinition,
  type CapabilityView,
} from "./capabilities.js";

export interface AppToolDefinition {
  readonly name: string;
  /** Description, when to use it, and one fixed sentence for the tier. */
  readonly description: string;
  readonly inputSchema: ActionInputSchema;
  readonly policy: ActionPolicy;
}

const TIER_SENTENCE: Readonly<Record<ActionPolicy, string>> = {
  execute_now: "Runs now. It is done only if the result status is \"executed\".",
  confirm_first:
    "Only creates a request. Nothing happens until the user presses Confirm, so never say it is done.",
  handoff_only: "You cannot do this. It returns a button that opens the page where the user does it.",
};

const MAX_LINK_VALUE_LENGTH = 200;
const EMPTY_TOOLS: readonly AppToolDefinition[] = Object.freeze([]);
const VIEW_TOOLS_CACHE = new WeakMap<object, readonly AppToolDefinition[]>();
const TOOL_MAP_CACHE = new WeakMap<readonly AppToolDefinition[], ReadonlyMap<string, AppToolDefinition>>();

/** Flat, explicitly named arguments. `buildAppLink` checks them again per screen. */
function navigationSchema(screens: readonly AppScreenDefinition[]): ActionInputSchema {
  const values = new Map<string, Set<string> | null>();
  const users = new Map<string, string[]>();
  const recordField = (name: string, allowed: readonly string[] | RegExp | null, screenId: string, required: boolean) => {
    const known = values.get(name);
    if (!Array.isArray(allowed) || known === null) values.set(name, null);
    else {
      const set = known ?? new Set<string>();
      for (const item of allowed as readonly string[]) set.add(item);
      values.set(name, set);
    }
    const list = users.get(name);
    const note = `${screenId} (${required ? "required" : "optional"})`;
    if (list) list.push(note);
    else users.set(name, [note]);
  };
  for (const screen of screens) {
    const required = new Set(requiredScreenParams(screen));
    if (screen.params) {
      for (const name of Object.keys(screen.params)) recordField(name, null, screen.id, required.has(name));
    }
    if (screen.query) {
      for (const [name, allowed] of Object.entries(screen.query)) recordField(name, allowed, screen.id, required.has(name));
    }
  }
  const properties: Record<string, ActionInputProperty> = {
    screen: {
      type: "string",
      description: "Id of the screen to open.",
      enum: screens.map((screen) => screen.id),
    },
  };
  for (const [name, allowed] of values) {
    const description = `Only for screen: ${(users.get(name) ?? []).join(", ")}.`;
    properties[name] =
      allowed === null
        ? { type: "string", description, minLength: 1, maxLength: MAX_LINK_VALUE_LENGTH }
        : { type: "string", description, enum: [...allowed] };
  }
  for (const property of Object.values(properties)) {
    if (property.type === "string" && property.enum) Object.freeze(property.enum);
    Object.freeze(property);
  }
  return Object.freeze({
    type: "object", properties: Object.freeze(properties), required: Object.freeze(["screen"]), additionalProperties: false,
  });
}

/** The tools of one view. A shared room gets none. */
export function toAppToolDefinitions<THost>(
  view: CapabilityView<THost>,
): readonly AppToolDefinition[] {
  if (view.options.shared) return EMPTY_TOOLS;
  const cached = VIEW_TOOLS_CACHE.get(view);
  if (cached) return cached;
  const tools: AppToolDefinition[] = view.actions.map((action) =>
    Object.freeze({
      name: action.id,
      description: `${action.description} When to use: ${action.whenToUse} ${TIER_SENTENCE[action.policy]}`,
      inputSchema: action.input,
      policy: action.policy,
    }),
  );
  if (view.screens.length > 0) {
    tools.push(
      Object.freeze({
        name: view.navigateToolName,
        description:
          "Gives the user a verified button that opens one screen of this app. When to use: the user asks where something is, or needs a screen to continue. It opens nothing by itself.",
        inputSchema: navigationSchema(view.screens),
        policy: "execute_now",
      }),
    );
  }
  const frozen = Object.freeze(tools);
  if (isRegisteredView(view)) VIEW_TOOLS_CACHE.set(view, frozen);
  return frozen;
}

/** Internal cached tool-name lookup map for frozen tool lists. */
export function getToolLookupMap(
  tools: readonly AppToolDefinition[],
): ReadonlyMap<string, AppToolDefinition> {
  const cached = TOOL_MAP_CACHE.get(tools);
  if (cached) return cached;
  const map = new Map<string, AppToolDefinition>();
  for (const tool of tools) map.set(tool.name, tool);
  if (Object.isFrozen(tools)) TOOL_MAP_CACHE.set(tools, map);
  return map;
}

/** OpenAI and OpenRouter function tools. A pure shape mapping with no SDK import. */
export function toOpenAiTools(definitions: readonly AppToolDefinition[]): readonly {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: ActionInputSchema;
  };
}[] {
  return definitions.map(({ name, description, inputSchema }) => ({
    type: "function",
    function: { name, description, parameters: inputSchema },
  }));
}

/** Chips for `ExpertInlineActions`. Confirm and cancel belong to the confirm card. */
export function toInlineActionChips(
  chips: readonly AppActionChip[],
): readonly InlineActionChip[] {
  const out: InlineActionChip[] = [];
  for (const chip of chips) {
    if (chip.link && (chip.kind === "navigate" || chip.kind === "handoff")) {
      out.push({
        id: chip.id,
        kind: chip.kind === "handoff" && chip.commerce ? "offer" : "navigate",
        label: chip.label,
        href: chip.link.path,
        tone: chip.tone,
      });
    }
  }
  return out;
}

export const EXPERT_ACTION_PART_KIND = "expert.action";

export interface ExpertActionPartPayload {
  readonly receipts: readonly {
    readonly receiptId: string;
    readonly actionId: string;
    readonly status: ActionReceiptStatus;
    readonly summary: string;
    readonly link?: { readonly label: string; readonly path: string };
    readonly confirmation?: Omit<NonNullable<ActionExecutionReceipt["confirmation"]>, "code">;
  }[];
}

/**
 * The UI part for a turn's receipts, or null when there are none. It is an
 * explicit allowlist: no `data`, idempotency key or bot code. Never build model
 * history from it, because it carries the confirmation id.
 */
export function toActionMessagePart(receipts: readonly ActionExecutionReceipt[]): {
  readonly type: "host";
  readonly kind: typeof EXPERT_ACTION_PART_KIND;
  readonly payload: ExpertActionPartPayload;
} | null {
  if (receipts.length === 0) return null;
  return {
    type: "host",
    kind: EXPERT_ACTION_PART_KIND,
    payload: {
      receipts: receipts.map(({ receiptId, actionId, status, summary, link, confirmation }) => ({
        receiptId,
        actionId,
        status,
        summary,
        ...(link === undefined ? {} : { link: { label: link.label, path: link.path } }),
        ...(confirmation === undefined
          ? {}
          : {
              confirmation: {
                confirmationId: confirmation.confirmationId,
                expiresAt: confirmation.expiresAt,
                title: confirmation.title,
                lines: confirmation.lines,
                ...(confirmation.cost === undefined ? {} : { cost: confirmation.cost }),
                confirmLabel: confirmation.confirmLabel,
                cancelLabel: confirmation.cancelLabel,
              },
            }),
      })),
    },
  };
}
