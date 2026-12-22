import {
  ExpertChatControllerError,
  type ChatExecution,
  type ChatMessage,
  type ChatMessagePart,
  type ChatState,
  type ChatSubmission,
  type CreateExpertChatControllerOptions,
  type ExpertChatController,
} from "./types.js";

function defaultRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ??
    `request-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function partsText(parts: readonly ChatMessagePart[]): string {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function appendText(
  parts: readonly ChatMessagePart[],
  delta: string,
): readonly ChatMessagePart[] {
  const textIndex = parts.findIndex((part) => part.type === "text");
  if (textIndex === -1) return [{ type: "text", text: delta }, ...parts];
  return parts.map((part, index) =>
    index === textIndex && part.type === "text"
      ? { ...part, text: `${part.text}${delta}` }
      : part,
  );
}

function withoutError(message: ChatMessage): Omit<ChatMessage, "error"> {
  const { error: _error, ...retained } = message;
  return retained;
}

function notifyError(
  options: CreateExpertChatControllerOptions,
  error: unknown,
  submission: ChatSubmission,
): void {
  try {
    options.onError?.(error, submission);
  } catch {
    // Diagnostics are best effort and cannot wedge presentation state.
  }
}

function normalizeSubmission(
  input: string | readonly ChatMessagePart[],
): { readonly text: string; readonly parts: readonly ChatMessagePart[] } {
  const parts = typeof input === "string"
    ? [{ type: "text", text: input.trim() } as const]
    : [...input];
  const text = partsText(parts).trim();
  if (parts.length === 0 || (text.length === 0 && parts.every((part) => part.type === "text"))) {
    throw new ExpertChatControllerError(
      "empty_message",
      "A chat message must contain text or an attachment.",
    );
  }
  return { text, parts };
}

export function createExpertChatController(
  options: CreateExpertChatControllerOptions,
): ExpertChatController {
  let state: ChatState = {
    messages: [...(options.initialMessages ?? [])],
    connection: "connected",
    pendingRequestId: null,
    statusStage: null,
    statusPills: [],
  };
  const listeners = new Set<() => void>();
  let activeToken: symbol | null = null;

  const publish = (next: ChatState): void => {
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const replaceMessage = (
    messageId: string,
    update: (message: ChatMessage) => ChatMessage,
  ): void => {
    publish({
      ...state,
      messages: state.messages.map((message) =>
        message.id === messageId ? update(message) : message,
      ),
    });
  };

  const fail = (
    token: symbol,
    assistantId: string,
    submission: ChatSubmission,
    error: unknown,
  ): void => {
    if (activeToken !== token) return;
    replaceMessage(assistantId, (message) => ({
      ...withoutError(message),
      state: "failed",
    }));
    activeToken = null;
    publish({
      ...state,
      pendingRequestId: null,
      statusStage: null,
      statusPills: [],
    });
    notifyError(options, error, submission);
  };

  const execute = async (
    submission: ChatSubmission,
    assistantId: string,
  ): Promise<void> => {
    const token = Symbol(submission.requestId);
    activeToken = token;
    publish({
      ...state,
      pendingRequestId: submission.requestId,
      statusStage: null,
      statusPills: [],
    });

    let execution: ChatExecution;
    let initialNonTextParts: readonly ChatMessagePart[] = [];
    try {
      execution = options.send(submission);
      initialNonTextParts = execution.initialParts?.filter(
        (part) => part.type !== "text",
      ) ?? [];
      if (initialNonTextParts.length > 0) {
        replaceMessage(assistantId, (message) => ({
          ...message,
          parts: [...message.parts, ...initialNonTextParts],
        }));
      }
    } catch (error) {
      fail(token, assistantId, submission, error);
      return;
    }

    let unsubscribe: () => void = () => undefined;
    try {
      if (typeof execution.subscribe === "function") {
        const cleanup = execution.subscribe((event) => {
          if (activeToken !== token) return;
          if (event.type === "status") {
            publish({
              ...state,
              statusStage:
                event.stage !== undefined ? event.stage : state.statusStage,
              statusPills:
                event.pills !== undefined ? [...event.pills] : state.statusPills,
            });
            return;
          }
          if (event.type === "text-delta" && !options.completionOnly) {
            replaceMessage(assistantId, (message) => ({
              ...message,
              parts: appendText(message.parts, event.delta),
            }));
          }
        });
        if (typeof cleanup !== "function") {
          throw new TypeError("Chat execution subscribe() must return a cleanup function.");
        }
        unsubscribe = cleanup;
      } else if (!options.completionOnly) {
        throw new TypeError("Chat execution must provide subscribe() unless completionOnly is true.");
      }
    } catch (error) {
      void Promise.resolve(execution.completed).catch(() => undefined);
      fail(token, assistantId, submission, error);
      return;
    }

    try {
      const completed = await execution.completed;
      if (activeToken !== token) return;
      const completedParts = completed.parts && completed.parts.length > 0
        ? completed.parts
        : [
            {
              type: "text",
              text: completed.text ?? partsText(
                state.messages.find((message) => message.id === assistantId)?.parts ?? [],
              ),
            } as const,
            ...initialNonTextParts,
          ];
      replaceMessage(assistantId, (message) => ({
        ...withoutError(message),
        state: "complete",
        parts: [...completedParts],
      }));
    } catch (error) {
      fail(token, assistantId, submission, error);
    } finally {
      if (activeToken === token) {
        activeToken = null;
        publish({
          ...state,
          pendingRequestId: null,
          statusStage: null,
          statusPills: [],
        });
      }
      try {
        unsubscribe();
      } catch (error) {
        notifyError(options, error, submission);
      }
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async submit(input) {
      const normalized = normalizeSubmission(input);
      if (state.pendingRequestId !== null) {
        throw new ExpertChatControllerError(
          "busy",
          "Another chat request is still running.",
        );
      }

      const requestId = (options.createRequestId ?? defaultRequestId)();
      const userId = `${requestId}:user`;
      const assistantId = `${requestId}:assistant`;
      publish({
        ...state,
        messages: [
          ...state.messages,
          {
            id: userId,
            requestId,
            role: "user",
            state: "complete",
            parts: normalized.parts,
          },
          {
            id: assistantId,
            requestId,
            replyToMessageId: userId,
            role: "assistant",
            state: "streaming",
            parts: [{ type: "text", text: "" }],
          },
        ],
      });
      await execute(
        {
          requestId,
          text: normalized.text,
          parts: normalized.parts,
          kind: "send",
        },
        assistantId,
      );
    },
    async retry(messageId) {
      if (state.pendingRequestId !== null) {
        throw new ExpertChatControllerError(
          "busy",
          "Another chat request is still running.",
        );
      }
      const failedIndex = state.messages.findIndex(
        (message) =>
          message.id === messageId &&
          message.role === "assistant" &&
          message.state === "failed",
      );
      const failed = state.messages[failedIndex];
      const user = failed
        ? state.messages.find((message) =>
            message.role === "user" &&
            (message.id === failed.replyToMessageId ||
              (!failed.replyToMessageId && message.requestId === failed.requestId)),
          )
        : undefined;
      if (!failed || !user) {
        throw new ExpertChatControllerError(
          "message_not_retryable",
          "Only a failed assistant reply with its user message can be retried.",
        );
      }

      const previousRequestId = failed.requestId;
      const requestId = (options.createRequestId ?? defaultRequestId)();
      replaceMessage(messageId, (message) => ({
        ...withoutError(message),
        requestId,
        state: "streaming",
        parts: [
          { type: "text", text: "" },
          ...message.parts.filter((part) => part.type !== "text"),
        ],
      }));
      await execute(
        {
          requestId,
          text: partsText(user.parts),
          parts: user.parts,
          kind: "retry",
          retryOf: previousRequestId,
        },
        messageId,
      );
    },
    setConnection(connection) {
      if (state.connection === connection) return;
      publish({ ...state, connection });
    },
  };
}
