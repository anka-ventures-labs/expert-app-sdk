"use client";

import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  ChatMessage,
  ChatMessagePart,
  ExpertChatLabels,
  ExpertChatProps,
} from "./types.js";

const DEFAULT_LABELS: ExpertChatLabels = {
  title: "Conversation",
  transcript: "Conversation transcript",
  composer: "Message",
  placeholder: "Write a message…",
  send: "Send",
  retry: "Try again",
  streaming: "Replying…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  disconnected: "Connection lost",
  reconnect: "Reconnect",
  failed: "The reply could not be completed.",
};

const shellStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  height: "var(--expert-chat-viewport-height, 100dvh)",
  color: "var(--expert-chat-color, inherit)",
  background: "var(--expert-chat-background, transparent)",
  fontFamily: "var(--expert-chat-font, inherit)",
};

interface SafeUrl {
  readonly href: string;
  readonly external: boolean;
}

const RELATIVE_URL_ORIGIN = "https://expert-chat.invalid";
const FORBIDDEN_URL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\\]/u;
const FORBIDDEN_ENCODED_URL_CHARACTERS =
  /%(?:[01][0-9a-f]|2f|5c|7f|8[0-9a-f]|9[0-9a-f])/iu;
const ABSOLUTE_URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

function safeUrl(value: string): SafeUrl | null {
  if (FORBIDDEN_URL_CHARACTERS.test(value)) return null;

  try {
    if (ABSOLUTE_URL_SCHEME.test(value)) {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:"
        ? { href: url.toString(), external: true }
        : null;
    }

    if (FORBIDDEN_ENCODED_URL_CHARACTERS.test(value)) return null;
    const url = new URL(value, `${RELATIVE_URL_ORIGIN}/`);
    return url.origin === RELATIVE_URL_ORIGIN
      ? { href: value, external: false }
      : null;
  } catch {
    return null;
  }
}

export function shouldSubmitComposerKey(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode: number;
}): boolean {
  return event.key === "Enter" &&
    !event.shiftKey &&
    !event.isComposing &&
    event.keyCode !== 229;
}

function SafeLink({ url, children }: { readonly url: SafeUrl; readonly children: ReactNode }) {
  return url.external ? (
    <a href={url.href} rel="noreferrer noopener" target="_blank">
      {children}
    </a>
  ) : (
    <a href={url.href}>{children}</a>
  );
}

function defaultPart(part: ChatMessagePart): ReactNode {
  if (part.type === "text") {
    return <span style={{ whiteSpace: "pre-wrap" }}>{part.text}</span>;
  }
  if (part.type === "link") {
    const url = safeUrl(part.href);
    return url ? <SafeLink url={url}>{part.label}</SafeLink> : <span>{part.label}</span>;
  }
  if (part.type === "image") {
    const url = safeUrl(part.src);
    return url ? (
      <img
        alt={part.alt}
        loading="lazy"
        src={url.href}
        style={{ display: "block", maxWidth: "100%", height: "auto" }}
      />
    ) : null;
  }
  if (part.type === "attachment") {
    const url = safeUrl(part.url);
    if (!url) return <span>{part.label}</span>;
    return part.kind === "image" ? (
      <img
        alt={part.label}
        loading="lazy"
        src={url.href}
        style={{ display: "block", maxWidth: "100%", height: "auto" }}
      />
    ) : (
      <SafeLink url={url}>{part.label}</SafeLink>
    );
  }
  if (part.type === "host") return null;

  const url = part.href ? safeUrl(part.href) : null;
  return (
    <section
      aria-label={part.title}
      data-expert-chat-card=""
      style={{
        border: "1px solid var(--expert-chat-border, currentColor)",
        borderRadius: "var(--expert-chat-radius, 0.75rem)",
        padding: "0.875rem",
      }}
    >
      <strong>{part.title}</strong>
      {part.body ? <p>{part.body}</p> : null}
      {url && part.actionLabel ? (
        <SafeLink url={url}>{part.actionLabel}</SafeLink>
      ) : null}
    </section>
  );
}

export function shouldFollowTranscript(
  metrics: {
    readonly scrollHeight: number;
    readonly scrollTop: number;
    readonly clientHeight: number;
  },
  threshold = 96,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <=
    threshold;
}

function Message({
  message,
  labels,
  busy,
  onRetry,
  renderPart,
}: {
  readonly message: ChatMessage;
  readonly labels: ExpertChatLabels;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly renderPart: NonNullable<ExpertChatProps["renderMessagePart"]>;
}): ReactNode {
  return (
    <article
      aria-label={message.role === "user" ? labels.composer : labels.title}
      data-message-id={message.id}
      data-role={message.role}
      data-state={message.state}
      style={{
        alignSelf: message.role === "user" ? "flex-end" : "flex-start",
        maxWidth: "min(42rem, 92%)",
        borderRadius: "var(--expert-chat-radius, 0.75rem)",
        padding: "0.75rem 0.875rem",
        background:
          message.role === "user"
            ? "var(--expert-chat-user-background, color-mix(in srgb, currentColor 10%, transparent))"
            : "var(--expert-chat-assistant-background, transparent)",
      }}
    >
      {message.parts.map((part, index) => (
        <Fragment key={`${message.id}:${index}`}>
          {renderPart(part, message, index)}
        </Fragment>
      ))}
      {message.state === "streaming" ? (
        <span aria-label={labels.streaming} data-streaming-indicator="">
          {labels.streaming}
        </span>
      ) : null}
      {message.state === "failed" ? (
        <div role="alert">
          <p>{labels.failed}</p>
          <button disabled={busy} onClick={onRetry} type="button">
            {labels.retry}
          </button>
        </div>
      ) : null}
    </article>
  );
}

export function ExpertChat({
  controller,
  labels: labelOverrides,
  className,
  style,
  header,
  emptyState,
  onReconnect,
  focusPolicy = "immediate",
  followThreshold = 96,
  renderMessagePart,
}: ExpertChatProps): ReactNode {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const labels = { ...DEFAULT_LABELS, ...labelOverrides };
  const [draft, setDraft] = useState("");
  const composerId = useId();
  const shellRef = useRef<HTMLElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const followRef = useRef(true);
  const anchoredRef = useRef(false);
  const busy = state.pendingRequestId !== null;

  useEffect(() => {
    const shell = shellRef.current;
    const viewport = globalThis.window?.visualViewport;
    if (!shell || !viewport) return;
    const update = () => {
      shell.style.setProperty(
        "--expert-chat-viewport-height",
        `${Math.round(viewport.height)}px`,
      );
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      shell.style.removeProperty("--expert-chat-viewport-height");
    };
  }, []);

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    if (!anchoredRef.current || followRef.current) {
      transcript.scrollTop = transcript.scrollHeight;
      anchoredRef.current = true;
    }
  }, [state.messages]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    const content = contentRef.current;
    if (!transcript || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) transcript.scrollTop = transcript.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || busy) return;
    followRef.current = true;
    setDraft("");
    const submitted = controller.submit(text).catch(() => undefined);
    if (focusPolicy === "immediate") {
      inputRef.current?.focus({ preventScroll: true });
    } else if (focusPolicy === "after-settle") {
      void submitted.finally(() => inputRef.current?.focus({ preventScroll: true }));
    }
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!shouldSubmitComposerKey({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.nativeEvent.keyCode,
    })) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const connectionLabel = labels[state.connection];
  const partRenderer = renderMessagePart ??
    ((part: ChatMessagePart) => defaultPart(part));

  return (
    <section
      aria-label={labels.title}
      className={className}
      data-expert-chat=""
      ref={shellRef}
      style={{ ...shellStyle, ...style }}
    >
      <header>{header ?? <h2>{labels.title}</h2>}</header>
      <div
        aria-atomic="true"
        aria-live="polite"
        data-connection={state.connection}
        role="status"
      >
        {connectionLabel}
        {state.connection === "disconnected" && onReconnect ? (
          <button onClick={onReconnect} type="button">
            {labels.reconnect}
          </button>
        ) : null}
      </div>
      <div
        aria-busy={busy}
        aria-label={labels.transcript}
        aria-live="polite"
        data-transcript=""
        onScroll={(event) => {
          followRef.current = shouldFollowTranscript(
            event.currentTarget,
            followThreshold,
          );
        }}
        ref={transcriptRef}
        role="log"
        style={{
          display: "flex",
          flex: "1 1 auto",
          flexDirection: "column",
          gap: "0.75rem",
          minHeight: 0,
          overflowAnchor: "none",
          overflowY: "auto",
          padding: "1rem",
        }}
      >
        <div
          data-transcript-content=""
          ref={contentRef}
          style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}
        >
          {state.messages.length === 0 ? emptyState : null}
          {state.messages.map((message) => (
            <Message
              key={message.id}
              busy={busy}
              labels={labels}
              message={message}
              onRetry={() => {
                void controller.retry(message.id).catch(() => undefined);
              }}
              renderPart={partRenderer}
            />
          ))}
          {busy && (state.statusStage || state.statusPills.length > 0) ? (
            <div aria-live="polite" data-status-progress="" role="status">
              {state.statusStage ? (
                <span data-status-stage="">{state.statusStage}</span>
              ) : null}
              {state.statusPills.length > 0 ? (
                <div data-status-pills="">
                  {state.statusPills.map((pill) => (
                    <span
                      key={pill.id}
                      data-status-pill={pill.id}
                      data-tone={pill.tone ?? "neutral"}
                    >
                      {pill.label}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <form
        data-composer=""
        onSubmit={submit}
        style={{
          display: "flex",
          gap: "0.5rem",
          padding: "1rem",
          paddingBottom: "max(1rem, env(safe-area-inset-bottom))",
        }}
      >
        <label htmlFor={composerId}>{labels.composer}</label>
        <textarea
          id={composerId}
          disabled={busy}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={onComposerKeyDown}
          placeholder={labels.placeholder}
          ref={inputRef}
          rows={2}
          value={draft}
          style={{ flex: "1 1 auto", resize: "vertical" }}
        />
        <button disabled={busy || draft.trim().length === 0} type="submit">
          {labels.send}
        </button>
      </form>
    </section>
  );
}
