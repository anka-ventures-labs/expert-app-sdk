import {
  createMemoryPendingActionStore,
} from "@anka-ventures/expert-runtime/actions";
import {
  createStarterActions,
  type StarterActionTurn,
  type StarterNotebook,
} from "../src/index.js";

export const ORIGIN = "https://starter.invalid";

/** In-memory notes for one process, with every write recorded by its key. */
export class TestNotebook implements StarterNotebook {
  readonly accounts = new Map<string, string[]>();
  readonly keys: string[] = [];

  #notes(accountId: string): string[] {
    const notes = this.accounts.get(accountId) ?? [];
    this.accounts.set(accountId, notes);
    return notes;
  }

  async read(scope: { readonly accountId: string }) {
    const notes = this.#notes(scope.accountId);
    return { notes: [...notes], version: `v${notes.length}` };
  }

  async save(scope: { readonly accountId: string }, key: string, text: string) {
    if (this.keys.includes(key)) return;
    this.keys.push(key);
    this.#notes(scope.accountId).push(text);
  }

  async clear(scope: { readonly accountId: string }, key: string, version: string) {
    if (this.keys.includes(key)) return true;
    const notes = this.#notes(scope.accountId);
    if (version !== `v${notes.length}`) return false;
    this.keys.push(key);
    notes.length = 0;
    return true;
  }
}

export function starterActions(authorize: () => boolean = () => true) {
  const notebook = new TestNotebook();
  const actions = createStarterActions({
    origin: ORIGIN,
    notebook,
    pendingStore: createMemoryPendingActionStore(),
    authorize,
  });
  return { notebook, actions };
}

export function actionTurn(overrides: Partial<StarterActionTurn> = {}): StarterActionTurn {
  return {
    scope: {
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-a",
    },
    bindingRevision: "session-1",
    turnId: "request-a",
    channel: "web",
    locale: "en",
    ...overrides,
  };
}
