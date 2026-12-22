"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactElement,
} from "react";

/** `kind` of the host message part made by `toActionMessagePart` in expert-runtime. */
export const EXPERT_ACTION_PART_KIND = "expert.action";

export type ActionConfirmationState =
  | "idle"
  | "submitting"
  | "executed"
  | "cancelled"
  | "expired"
  | "refused"
  | "stale"
  | "failed"
  | "uncertain"
  | "offline";

export interface ActionResultLink {
  readonly label: string;
  /** Same-origin path. Anything else is not rendered. */
  readonly path: string;
}

export interface ActionConfirmationResult {
  /**
   * The receipt status from the server. Resolve with `"offline"` only when the
   * request is known not to have left the device.
   */
  readonly status: string;
  readonly summary: string;
  readonly link?: ActionResultLink;
}

/** Reject on a lost or unreadable response: the card then says the result is unknown. */
export type ActionConfirmationSubmit = (
  confirmationId: string,
  decision: "confirm" | "cancel",
) => Promise<ActionConfirmationResult>;

export interface UseActionConfirmationOptions {
  readonly confirmationId: string;
  readonly expiresAt: string;
  readonly submit: ActionConfirmationSubmit;
}

export interface UseActionConfirmationResult {
  readonly state: ActionConfirmationState;
  readonly summary: string | null;
  readonly link: ActionResultLink | null;
  confirm(): void;
  cancel(): void;
}

const SETTLED: ReadonlySet<string> = new Set<ActionConfirmationState>([
  "executed",
  "cancelled",
  "expired",
  "refused",
  "stale",
  "failed",
  "uncertain",
  "offline",
]);
/** The longest delay a browser timer can hold. */
const MAX_TIMER_MS = 2_147_483_647;

function settledState(status: unknown): ActionConfirmationState {
  if (typeof status === "string" && SETTLED.has(status)) return status as ActionConfirmationState;
  // The server ended the request without doing it.
  if (status === "needs_input" || status === "handoff") return "refused";
  return "uncertain";
}

/** NaN counts as past: a card without a readable deadline must not stay live. */
function hasPassed(expiresAt: string): boolean {
  return !(Date.parse(expiresAt) > Date.now());
}

interface Outcome {
  readonly id: string;
  readonly state: ActionConfirmationState;
  readonly summary: string | null;
  readonly link: ActionResultLink | null;
}

function outcome(
  id: string,
  state: ActionConfirmationState,
  summary: string | null = null,
  link: ActionResultLink | null = null,
): Outcome {
  return { id, state, summary, link };
}

/**
 * State for one confirmation. The server owns the real state: this only makes
 * sure one click sends one request, and never turns a lost answer into success
 * or failure.
 */
export function useActionConfirmation({
  confirmationId,
  expiresAt,
  submit,
}: UseActionConfirmationOptions): UseActionConfirmationResult {
  const [stored, setStored] = useState<Outcome>(() => outcome(confirmationId, "idle"));
  // A new confirmation in the same place starts over, without showing the old result.
  const current = stored.id === confirmationId ? stored : outcome(confirmationId, "idle");
  /** Set before anything async, so a second click in the same tick is ignored. */
  const locked = useRef<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = current.state === "idle" || current.state === "offline";
  useEffect(() => {
    if (!open) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (locked.current === confirmationId) return;
      if (hasPassed(expiresAt)) {
        locked.current = confirmationId;
        setStored(outcome(confirmationId, "expired"));
        return;
      }
      timer = setTimeout(check, Math.min(Date.parse(expiresAt) - Date.now(), MAX_TIMER_MS));
    };
    check();
    return () => clearTimeout(timer);
  }, [confirmationId, expiresAt, open]);

  const decide = useCallback(
    (decision: "confirm" | "cancel") => {
      if (locked.current === confirmationId) return;
      locked.current = confirmationId;
      if (hasPassed(expiresAt)) {
        setStored(outcome(confirmationId, "expired"));
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        locked.current = null;
        setStored(outcome(confirmationId, "offline"));
        return;
      }
      setStored(outcome(confirmationId, "submitting"));
      const finish = (next: Outcome) => {
        if (next.state === "offline" && locked.current === confirmationId) locked.current = null;
        if (mounted.current) {
          setStored((previous) => (previous.id === confirmationId ? next : previous));
        }
      };
      let request: Promise<ActionConfirmationResult>;
      try {
        request = Promise.resolve(submit(confirmationId, decision));
      } catch (error) {
        request = Promise.reject(error);
      }
      request.then(
        (result) =>
          finish(
            outcome(
              confirmationId,
              settledState(result?.status),
              typeof result?.summary === "string" && result.summary !== "" ? result.summary : null,
              result?.link ?? null,
            ),
          ),
        () => finish(outcome(confirmationId, "uncertain")),
      );
    },
    [confirmationId, expiresAt, submit],
  );

  const confirm = useCallback(() => decide("confirm"), [decide]);
  const cancel = useCallback(() => decide("cancel"), [decide]);
  return { state: current.state, summary: current.summary, link: current.link, confirm, cancel };
}

const DEFAULT_LABELS: Readonly<Record<ActionConfirmationState, string>> = {
  idle: "Waiting for your confirmation",
  submitting: "Working…",
  executed: "Done.",
  cancelled: "Cancelled. Nothing was changed.",
  expired: "This request expired. Ask again.",
  refused: "This could not be done.",
  stale: "Something changed since this was proposed. Ask again.",
  failed: "It did not go through. Nothing was changed.",
  uncertain: "We could not confirm the result. Check the linked screen before trying again.",
  offline: "You are offline. Nothing was sent.",
};

const cardStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 10,
  marginTop: 10,
  padding: 14,
  borderRadius: 14,
  border: "1px solid var(--expert-action-border, rgba(127, 127, 127, 0.35))",
  background: "var(--expert-action-card-bg, transparent)",
  color: "var(--expert-action-fg, inherit)",
  fontSize: 14,
  lineHeight: 1.45,
  overflowWrap: "anywhere",
};
const receiptStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "baseline",
  gap: "4px 10px",
  marginTop: 8,
  fontSize: 13.5,
  lineHeight: 1.45,
  color: "var(--expert-action-fg, inherit)",
  overflowWrap: "anywhere",
};
const buttonStyle: CSSProperties = {
  minHeight: 44,
  padding: "8px 18px",
  borderRadius: 999,
  font: "inherit",
  fontWeight: 600,
};

const BUTTON_TONE: Readonly<Record<"confirm" | "cancel", CSSProperties>> = {
  confirm: {
    border: "1px solid transparent",
    background: "var(--expert-action-primary-bg, #F6C445)",
    color: "var(--expert-action-primary-fg, #1B2952)",
  },
  cancel: {
    border: "1px solid var(--expert-action-border, rgba(127, 127, 127, 0.35))",
    background: "var(--expert-action-bg, transparent)",
    color: "var(--expert-action-fg, inherit)",
  },
};

/** A plain path on this origin. `//host` and `/\host` leave it. */
function isLocalPath(path: unknown): path is string {
  return typeof path === "string" && /^\/(?![/\\])[^\\\s]*$/u.test(path);
}

function ActionLink({
  link,
  onNavigate,
}: {
  readonly link: ActionResultLink;
  readonly onNavigate: ((path: string) => void) | undefined;
}): ReactElement | null {
  if (!isLocalPath(link.path)) return null;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // Leave "open in a new tab" to the browser.
    if (!onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(link.path);
  };
  return (
    <a
      href={link.path}
      onClick={onClick}
      style={{ color: "var(--expert-action-link, inherit)", fontWeight: 600, textDecoration: "underline" }}
    >
      {link.label}
    </a>
  );
}

export interface ExpertActionConfirmCardProps {
  readonly confirmation: {
    readonly confirmationId: string;
    readonly expiresAt: string;
    readonly title: string;
    readonly lines: readonly string[];
    readonly cost?: string;
    readonly confirmLabel: string;
    readonly cancelLabel: string;
  };
  readonly submit: ActionConfirmationSubmit;
  readonly onNavigate?: (path: string) => void;
  /** Text per state. A summary from the server is shown instead when there is one. */
  readonly labels?: Partial<Record<ActionConfirmationState, string>>;
  readonly className?: string;
}

function timeLeft(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Null until mounted, so server and client markup match. */
function useTimeLeft(expiresAt: string, active: boolean): string | null {
  const [left, setLeft] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return undefined;
    const update = () => {
      const milliseconds = Date.parse(expiresAt) - Date.now();
      setLeft(Number.isFinite(milliseconds) ? timeLeft(milliseconds) : null);
    };
    update();
    const timer = setInterval(update, 1_000);
    return () => clearInterval(timer);
  }, [expiresAt, active]);
  return active ? left : null;
}

/** Shows exactly what the server proposed, and asks the user to decide. */
export function ExpertActionConfirmCard({
  confirmation,
  submit,
  onNavigate,
  labels,
  className,
}: ExpertActionConfirmCardProps): ReactElement {
  const { confirmationId, expiresAt, title, lines, cost, confirmLabel, cancelLabel } = confirmation;
  const { state, summary, link, confirm, cancel } = useActionConfirmation({
    confirmationId,
    expiresAt,
    submit,
  });
  const busy = state === "submitting";
  const undecided = busy || state === "idle" || state === "offline";
  const remaining = useTimeLeft(expiresAt, state === "idle" || state === "offline");
  const text = summary ?? labels?.[state] ?? DEFAULT_LABELS[state];
  const button = (decision: "confirm" | "cancel", label: string, onClick: () => void) => (
    <button
      type="button"
      data-action-decision={decision}
      disabled={busy}
      onClick={onClick}
      style={{ ...buttonStyle, ...BUTTON_TONE[decision], cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}
    >
      {label}
    </button>
  );
  return (
    <div
      className={className}
      style={cardStyle}
      role="group"
      aria-label={title}
      aria-busy={busy}
      data-action-state={state}
    >
      <div style={{ fontWeight: 700 }}>{title}</div>
      {undecided ? (
        <>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {lines.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          {cost === undefined ? null : <div style={{ fontWeight: 600 }}>{cost}</div>}
        </>
      ) : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", opacity: undecided ? 0.8 : 1 }}>
        <span aria-live="polite">{text}</span>
        {remaining === null ? null : <span aria-hidden="true">{remaining}</span>}
        {!undecided && link ? <ActionLink link={link} onNavigate={onNavigate} /> : null}
      </div>
      {undecided ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {button("confirm", confirmLabel, confirm)}
          {button("cancel", cancelLabel, cancel)}
        </div>
      ) : null}
    </div>
  );
}

export interface ExpertActionReceiptProps {
  readonly status: string;
  readonly summary: string;
  readonly link?: ActionResultLink;
  readonly onNavigate?: (path: string) => void;
  readonly className?: string;
}

/** One line for an action that already has a result, with its verified link. */
export function ExpertActionReceipt({
  status,
  summary,
  link,
  onNavigate,
  className,
}: ExpertActionReceiptProps): ReactElement {
  return (
    <div className={className} style={receiptStyle} role="status" data-action-state={status}>
      <span aria-hidden="true">{status === "executed" ? "✓" : "•"}</span>
      <span>{summary}</span>
      {link ? <ActionLink link={link} onNavigate={onNavigate} /> : null}
    </div>
  );
}

/** The same component under the name that matches {@link ExpertActionConfirmCard}. */
export const ExpertActionReceiptCard = ExpertActionReceipt;
