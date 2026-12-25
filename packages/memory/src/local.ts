import {
  captureConsent,
  checkPurposeConsent,
  recheckConsent,
} from "@anka-ventures/expert-consent";
import type {
  ConsentCheckpoint,
  ConsentReader,
  ConsentScope,
  PurposeRegistry,
} from "@anka-ventures/expert-consent";

export interface ExchangeMessage {
  readonly id: string;
  /** Set by the host from the authenticated ingress path. */
  readonly origin:
    | "user_text"
    | "user_correction"
    | "assistant"
    | "tool"
    | "forwarded"
    | "derived";
  readonly text: string;
}

export type UserMemoryMessage = ExchangeMessage & {
  readonly origin: "user_text" | "user_correction";
};

export interface MemoryExchange {
  readonly id: string;
  readonly state: "pending" | "committed" | "failed";
  /** Unique, increasing commit order for the app/account, assigned by the host. */
  readonly commitOrder: number;
  /** Server-assigned ISO timestamp for the committed exchange. */
  readonly committedAt: string;
  readonly messages: readonly ExchangeMessage[];
}

export interface MemoryProvenance {
  readonly exchangeId: string;
  readonly messageId: string;
  readonly origin: UserMemoryMessage["origin"];
  readonly commitOrder: number;
  readonly committedAt: string;
}

export interface LocalMemoryNote {
  readonly id: string;
  /** A host-owned, single-valued fact key scoped to this app and account. */
  readonly slot: string;
  readonly content: string;
  readonly provenance: MemoryProvenance;
  readonly invalidation?: Readonly<{ invalidAt: string; replacedBy: string }>;
}

export interface MemoryProposal {
  /** Stable scoped id for this proposal, including retries. */
  readonly id: string;
  readonly slot: string;
  readonly content: string;
  readonly messageId: string;
  readonly evidenceQuote: string;
  /** The active note taken to contradict this proposal. */
  readonly contradicts?: string;
}

type Awaitable<T> = T | PromiseLike<T>;

export interface LocalMemoryTransaction<
  P extends string,
> extends ConsentReader<P> {
  /** Hide exchanges fenced off by erasure while retaining chat history as needed. */
  loadExchange(exchangeId: string): Awaitable<MemoryExchange | undefined>;
  /** Includes invalidated notes, so old jobs cannot revive superseded data. */
  listSlot(slot: string): Awaitable<readonly LocalMemoryNote[]>;
  /** Includes invalidated notes, for idempotency across slots. */
  findNote(id: string): Awaitable<LocalMemoryNote | undefined>;
  /** Host-ranked candidates in descending priority, bounded by host policy. */
  listCandidates(): Awaitable<readonly LocalMemoryNote[]>;
  /** Insert with a unique scoped id and update the replaced note atomically. */
  apply(
    change: Readonly<{ insert: LocalMemoryNote; invalidateId?: string }>,
  ): Awaitable<void>;
  /** Erase all scoped notes, including invalidated ones, and fence previously committed exchanges. */
  eraseNotes(): Awaitable<void>;
}

export interface LocalMemoryStorage<P extends string> {
  /** One app/account transaction, serialized with consent changes and all memory writes. */
  transact<T>(
    scope: ConsentScope,
    work: (tx: LocalMemoryTransaction<P>) => Awaitable<T>,
  ): Promise<T>;
}

export interface MemoryBudget {
  readonly maxNotes: number;
  /** UTF-8 bytes of selected note content. Budget serialization overhead separately. */
  readonly maxContentBytes: number;
}

export type MemoryWriteResult =
  | { readonly kind: "saved"; readonly note: LocalMemoryNote }
  | { readonly kind: "duplicate" }
  | { readonly kind: "denied" }
  | {
      readonly kind: "skipped";
      readonly reason:
        | "inadmissible"
        | "conflict"
        | "stale"
        | "protected_correction"
        | "idempotency_conflict";
    };

export interface ExtractionCheckpoint<P extends string> {
  readonly scope: ConsentScope;
  readonly exchangeId: string;
  readonly consent: ConsentCheckpoint<P>;
}

export type ExtractionAdmission<P extends string> =
  | {
      readonly kind: "admitted";
      readonly checkpoint: ExtractionCheckpoint<P>;
      readonly messages: readonly UserMemoryMessage[];
    }
  | { readonly kind: "denied" | "inadmissible" };

const UTF8_ENCODER = new TextEncoder();
const EVIDENCE_CHAR_RE = /[\p{L}\p{N}]/gu;
const MULTI_WS_RE = /\s+/gu;

function normalize(text: string): string {
  return text.normalize("NFC").trim().replace(MULTI_WS_RE, " ");
}

function eligibleMessages(
  exchange: MemoryExchange | undefined,
  effectiveAt: string,
): readonly UserMemoryMessage[] {
  if (
    exchange?.state !== "committed" ||
    !Number.isSafeInteger(exchange.commitOrder) ||
    exchange.commitOrder < 1 ||
    !(Date.parse(exchange.committedAt) >= Date.parse(effectiveAt))
  )
    return [];
  return exchange.messages.filter(
    (message): message is UserMemoryMessage =>
      (message.origin === "user_text" ||
        message.origin === "user_correction") &&
      !!message.text.trim(),
  );
}

/** Pure selection over authorized, ranked notes. */
export function selectMemory(
  notes: readonly LocalMemoryNote[],
  budget: MemoryBudget,
): LocalMemoryNote[] {
  if (
    !Number.isSafeInteger(budget.maxNotes) ||
    budget.maxNotes < 0 ||
    !Number.isSafeInteger(budget.maxContentBytes) ||
    budget.maxContentBytes < 0
  ) {
    throw new RangeError("Expected nonnegative integer memory budgets.");
  }
  const selected: LocalMemoryNote[] = [];
  let remaining = budget.maxContentBytes;
  const slots = new Set<string>();
  for (const note of notes) {
    if (selected.length === budget.maxNotes) break;
    if (note.invalidation || slots.has(note.slot)) continue;
    const bytes = UTF8_ENCODER.encode(note.content).byteLength;
    if (bytes > remaining) continue;
    selected.push(note);
    slots.add(note.slot);
    remaining -= bytes;
  }
  return selected;
}

export function createLocalMemory<P extends string>(
  options: Readonly<{
    storage: LocalMemoryStorage<P>;
    registry: PurposeRegistry<NoInfer<P>>;
    purpose: NoInfer<P>;
    /** Minimum Unicode letters and numbers in the normalized quote. Defaults to eight. */
    minEvidenceQuoteLength?: number;
    /** Bounded, synchronous check that normalized content follows from its quote. */
    ground?: (content: string, quote: string) => boolean;
  }>,
) {
  const {
    storage,
    registry,
    purpose,
    minEvidenceQuoteLength = 8,
    ground,
  } = options;
  if (
    !Number.isSafeInteger(minEvidenceQuoteLength) ||
    minEvidenceQuoteLength < 1
  ) {
    throw new RangeError("Expected a positive integer evidence quote length.");
  }
  return {
    admitExtraction(
      scope: ConsentScope,
      exchangeId: string,
    ): Promise<ExtractionAdmission<P>> {
      return storage.transact(scope, async (tx) => {
        const checkpoint = await captureConsent(tx, registry, purpose);
        if (!checkpoint) return { kind: "denied" };
        const messages = eligibleMessages(
          await tx.loadExchange(exchangeId),
          checkpoint.effectiveAt,
        );
        return messages.length
          ? {
              kind: "admitted",
              checkpoint: {
                scope: { appId: scope.appId, accountId: scope.accountId },
                exchangeId,
                consent: checkpoint,
              },
              messages,
            }
          : { kind: "inadmissible" };
      });
    },

    write(
      scope: ConsentScope,
      exchangeId: string,
      checkpoint: ExtractionCheckpoint<NoInfer<P>>,
      proposal: MemoryProposal,
    ): Promise<MemoryWriteResult> {
      return storage.transact(scope, async (tx) => {
        if (
          checkpoint.exchangeId !== exchangeId ||
          checkpoint.scope.appId !== scope.appId ||
          checkpoint.scope.accountId !== scope.accountId ||
          checkpoint.consent.purpose !== purpose ||
          !(await recheckConsent(tx, registry, checkpoint.consent))
        ) {
          return { kind: "denied" };
        }
        const exchange = await tx.loadExchange(exchangeId);
        const message = eligibleMessages(
          exchange,
          checkpoint.consent.effectiveAt,
        ).find(({ id }) => id === proposal.messageId);
        const quote = normalize(proposal.evidenceQuote);
        const content = normalize(proposal.content);
        if (
          !exchange ||
          !message ||
          (quote.match(EVIDENCE_CHAR_RE)?.length ?? 0) < minEvidenceQuoteLength ||
          !content ||
          !proposal.id.trim() ||
          !proposal.slot.trim() ||
          !normalize(message.text).includes(quote) ||
          (ground !== undefined && ground(content, quote) !== true)
        ) {
          return { kind: "skipped", reason: "inadmissible" };
        }

        const previous = await tx.findNote(proposal.id);
        if (previous) {
          const same =
            previous.slot === proposal.slot &&
            previous.content === content &&
            previous.provenance.exchangeId === exchangeId &&
            previous.provenance.messageId === message.id;
          return same
            ? { kind: "duplicate" }
            : { kind: "skipped", reason: "idempotency_conflict" };
        }

        const notes = await tx.listSlot(proposal.slot);
        const active = notes.find((note) => !note.invalidation);
        const correction = message.origin === "user_correction";
        const equalContent = !!active && normalize(active.content) === content;
        if (
          equalContent &&
          (!correction || active.provenance.origin === "user_correction")
        ) {
          return { kind: "duplicate" };
        }
        if (
          notes.some(
            (note) => note.provenance.commitOrder >= exchange.commitOrder,
          )
        ) {
          return { kind: "skipped", reason: "stale" };
        }
        if (!correction && active?.provenance.origin === "user_correction") {
          return { kind: "skipped", reason: "protected_correction" };
        }
        if (
          (!equalContent || proposal.contradicts !== undefined) &&
          active?.id !== proposal.contradicts
        ) {
          return { kind: "skipped", reason: "conflict" };
        }

        const note: LocalMemoryNote = {
          id: proposal.id,
          slot: proposal.slot,
          content,
          provenance: {
            exchangeId,
            messageId: message.id,
            origin: message.origin,
            commitOrder: exchange.commitOrder,
            committedAt: exchange.committedAt,
          },
        };
        await tx.apply(
          active ? { insert: note, invalidateId: active.id } : { insert: note },
        );
        return { kind: "saved", note };
      });
    },

    /** Call from an authenticated, explicit user erasure flow. */
    eraseMemory(scope: ConsentScope): Promise<void> {
      return storage.transact(scope, (tx) => tx.eraseNotes());
    },

    read(
      scope: ConsentScope,
      budget: MemoryBudget,
    ): Promise<
      | { readonly kind: "denied" }
      | {
          readonly kind: "selected";
          readonly notes: readonly LocalMemoryNote[];
        }
    > {
      return storage.transact(scope, async (tx) => {
        const consent = await checkPurposeConsent(tx, registry, purpose);
        if (consent.state !== "current") return { kind: "denied" };
        return {
          kind: "selected",
          notes: selectMemory(await tx.listCandidates(), budget),
        };
      });
    },
  };
}
