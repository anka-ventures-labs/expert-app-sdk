import type {
  ConsentReceipt,
  ConsentScope,
  ConsentTransaction,
  WithdrawalEffect,
} from "@anka-ventures/expert-consent";
import type {
  LocalMemoryNote,
  LocalMemoryTransaction,
  MemoryExchange,
} from "@anka-ventures/expert-memory";

export type Purpose = "answer" | "memory";

interface SavedReply {
  readonly messageId: string;
  readonly text: string;
}

export type DemoTransaction = ConsentTransaction<Purpose> &
  LocalMemoryTransaction<Purpose> & {
    claim(turnId: string): SavedReply | "busy" | "claimed";
    release(turnId: string): void;
    commit(turnId: string, userText: string, reply: SavedReply): void;
  };

interface AccountState {
  receipts: ConsentReceipt<Purpose>[];
  outbox: { receiptId: string; effect: WithdrawalEffect }[];
  exchanges: Map<string, MemoryExchange>;
  erasedThrough: number;
  notes: Map<string, LocalMemoryNote>;
  turns: Map<string, SavedReply | "busy">;
}

/** In-process fixture with rollback and serialized decisions; use a database in a deployed app. */
export function createDemoHost() {
  const accounts = new Map<string, AccountState>();
  let tail: Promise<unknown> = Promise.resolve();

  return {
    transact<T>(
      scope: ConsentScope,
      work: (tx: DemoTransaction) => T | PromiseLike<T>,
    ): Promise<T> {
      const key = JSON.stringify([scope.appId, scope.accountId]);
      const transaction = tail.then(async () => {
        const state: AccountState = structuredClone(
          accounts.get(key) ?? {
            receipts: [],
            outbox: [],
            exchanges: new Map(),
            erasedThrough: 0,
            notes: new Map(),
            turns: new Map(),
          },
        );
        const result = await work({
          latest: (purposes) => {
            const allowed = new Set(purposes);
            return new Map(
              state.receipts
                .filter(({ purpose }) => allowed.has(purpose))
                .map((receipt) => [receipt.purpose, receipt]),
            );
          },
          findReceipt: (id) =>
            state.receipts.find((receipt) => receipt.id === id),
          append: (receipt, effects) => {
            state.receipts.push(receipt);
            for (const effect of effects)
              state.outbox.push({ receiptId: receipt.id, effect });
          },
          loadExchange: (id) => {
            const exchange = state.exchanges.get(id);
            return exchange && exchange.commitOrder > state.erasedThrough
              ? exchange
              : undefined;
          },
          findNote: (id) => state.notes.get(id),
          listSlot: (slot) =>
            Array.from(state.notes.values()).filter(
              (note) => note.slot === slot,
            ),
          listCandidates: () => Array.from(state.notes.values()).reverse(),
          apply: ({ insert, invalidateId }) => {
            if (invalidateId !== undefined) {
              const previous = state.notes.get(invalidateId);
              if (!previous) throw new Error("Missing note to invalidate.");
              state.notes.set(invalidateId, {
                ...previous,
                invalidation: {
                  invalidAt: insert.provenance.committedAt,
                  replacedBy: insert.id,
                },
              });
            }
            state.notes.set(insert.id, insert);
          },
          eraseNotes: () => {
            state.notes.clear();
            state.erasedThrough = state.exchanges.size;
          },
          claim: (id) => {
            const existing = state.turns.get(id);
            if (existing) return existing;
            state.turns.set(id, "busy");
            return "claimed";
          },
          release: (id) => state.turns.delete(id),
          commit: (id, userText, reply) => {
            state.turns.set(id, reply);
            state.exchanges.set(id, {
              id,
              state: "committed",
              commitOrder: state.exchanges.size + 1,
              committedAt: new Date().toISOString(),
              messages: [
                { id: "user", origin: "user_text", text: userText },
                { id: "reply", origin: "assistant", text: reply.text },
              ],
            });
          },
        });
        accounts.set(key, state);
        return structuredClone(result);
      });
      tail = transaction.catch(() => undefined);
      return transaction;
    },
  };
}
