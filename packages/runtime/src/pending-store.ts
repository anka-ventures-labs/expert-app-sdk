import type { ActionExecutionReceipt } from "./action-executor.js";
import type { AppChannel, AppLocale, JsonObject } from "./capabilities.js";
import type { OrdinaryPrivateScope } from "./types.js";

export type PendingActionState =
  | "pending"
  | "executing"
  | "executed"
  | "failed"
  | "uncertain"
  | "cancelled"
  | "expired"
  | "superseded";

/** One proposal. Server-owned: no client grant, policy or payload may write any of it. */
export interface PendingActionRecord {
  /** 22 base64url characters from 16 random bytes. */
  readonly id: string;
  /** Bot channels only: 16 random Crockford base32 characters. */
  readonly code?: string;
  /** Server-owned binding generation, or the web session lineage. */
  readonly bindingRevision: string;
  readonly turnId: string;
  readonly scope: OrdinaryPrivateScope;
  readonly actionId: string;
  /** Validated when proposed. The only input a confirmation can run. */
  readonly input: JsonObject;
  /** SHA-256 of the canonical JSON of `input`. */
  readonly inputHash: string;
  /** Binds a pending decision to the original effect and input/output contract. */
  readonly contractHash: string;
  readonly fingerprint: string;
  readonly channel: AppChannel;
  readonly locale: AppLocale;
  readonly state: PendingActionState;
  readonly summary: {
    readonly title: string;
    readonly lines: readonly string[];
    readonly cost?: string;
  };
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly receipt?: ActionExecutionReceipt;
}

export type ActionBinding = {
  readonly scope: OrdinaryPrivateScope;
  readonly channel: AppChannel;
  readonly bindingRevision: string;
  /** Trusted update id for deduplicating bot misses across transport retries. */
  readonly decisionTurnId?: string;
};
export type ActionRef = { readonly id: string } | { readonly code: string };

/**
 * Host-owned storage. Every method compares the full binding and runs in one
 * transaction that is serialized per binding.
 */
export interface PendingActionStore {
  /**
   * Return this turn's row if it already has one. Otherwise return an
   * `executing` or `uncertain` row of the binding if there is one: it must be
   * resolved first. Otherwise supersede the pending row and insert.
   */
  propose(record: PendingActionRecord): Promise<PendingActionRecord>;
  /**
   * Atomic transition of a live pending row, or a read of its current state.
   * An unknown well-formed code is one miss; five misses cancel the live row.
   */
  decide(
    binding: ActionBinding,
    ref: ActionRef,
    decision: "confirm" | "cancel",
  ): Promise<{ readonly row: PendingActionRecord; readonly won: boolean } | null>;
  /** Compare-and-set from `executing` only. Reject when the row is in any other state. */
  settle(
    binding: ActionBinding,
    id: string,
    state: "executed" | "failed" | "uncertain" | "cancelled",
    receipt: ActionExecutionReceipt,
  ): Promise<void>;
}

/** Unambiguous: a separator inside a value cannot make two bindings equal. */
export function bindingKey(binding: ActionBinding): string {
  const { scope } = binding;
  return JSON.stringify([
    scope.kind,
    scope.appId,
    scope.accountId,
    scope.conversationId,
    binding.channel,
    binding.bindingRevision,
  ]);
}

const MAX_MISSES = 5;

/**
 * For tests and single-process development only. It forgets everything on
 * restart, so it cannot protect a real write. See docs/app-capabilities.md.
 */
export function createMemoryPendingActionStore(
  options: { readonly now?: () => Date } = {},
): PendingActionStore {
  const now = options.now ?? (() => new Date());
  interface Entry {
    row: PendingActionRecord;
    misses: number;
  }
  const bindings = new Map<string, Entry[]>();
  const missedUpdates = new Set<string>();

  const entriesOf = (binding: ActionBinding): Entry[] => {
    const key = bindingKey(binding);
    const existing = bindings.get(key);
    if (existing) return existing;
    const created: Entry[] = [];
    bindings.set(key, created);
    return created;
  };
  const move = (entry: Entry, patch: Partial<PendingActionRecord>) => {
    entry.row = Object.freeze({ ...entry.row, ...patch });
  };
  const expire = (entries: readonly Entry[]) => {
    const time = now().getTime();
    for (const entry of entries) {
      if (entry.row.state === "pending" && Date.parse(entry.row.expiresAt) <= time) {
        move(entry, { state: "expired" });
      }
    }
  };

  // Each method body runs without an await, so it is atomic in one process.
  return {
    async propose(record) {
      const entries = entriesOf(record);
      expire(entries);
      const sameTurn = entries.find((entry) => entry.row.turnId === record.turnId);
      if (sameTurn) return sameTurn.row;
      const unresolved = entries.find(
        (entry) => entry.row.state === "executing" || entry.row.state === "uncertain",
      );
      if (unresolved) return unresolved.row;
      if (
        entries.some(
          (entry) =>
            entry.row.id === record.id ||
            (record.code !== undefined && entry.row.code === record.code),
        )
      ) {
        throw new Error("Pending action reference collision");
      }
      for (const entry of entries) {
        if (entry.row.state === "pending") move(entry, { state: "superseded" });
      }
      const row = Object.freeze({ ...record, state: "pending" as const });
      entries.push({ row, misses: 0 });
      return row;
    },
    async decide(binding, ref, decision) {
      const entries = bindings.get(bindingKey(binding)) ?? [];
      expire(entries);
      const entry = entries.find((candidate) =>
        "id" in ref ? candidate.row.id === ref.id : candidate.row.code === ref.code,
      );
      if (!entry) {
        if ("code" in ref && binding.decisionTurnId !== undefined) {
          const key = JSON.stringify([bindingKey(binding), binding.decisionTurnId]);
          if (missedUpdates.has(key)) return null;
          missedUpdates.add(key);
        }
        const live = entries.find((candidate) => candidate.row.state === "pending");
        if (live && "code" in ref) {
          live.misses += 1;
          if (live.misses >= MAX_MISSES) move(live, { state: "cancelled" });
        }
        return null;
      }
      if (entry.row.state !== "pending") return { row: entry.row, won: false };
      move(entry, { state: decision === "confirm" ? "executing" : "cancelled" });
      return { row: entry.row, won: true };
    },
    async settle(binding, id, state, receipt) {
      const entry = (bindings.get(bindingKey(binding)) ?? []).find(
        (candidate) => candidate.row.id === id,
      );
      if (!entry || entry.row.state !== "executing") {
        throw new Error("Pending action is not executing");
      }
      move(entry, { state, receipt });
    },
  };
}
