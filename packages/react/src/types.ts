import type { CSSProperties, ReactNode } from "react";

export type ChatMessagePart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "link";
      readonly href: string;
      readonly label: string;
    }
  | {
      readonly type: "image";
      readonly src: string;
      readonly alt: string;
    }
  | {
      readonly type: "card";
      readonly title: string;
      readonly body?: string;
      readonly href?: string;
      readonly actionLabel?: string;
    }
  | {
      readonly type: "attachment";
      readonly kind: "image" | "file";
      readonly url: string;
      readonly label: string;
      readonly mimeType?: string;
    }
  | {
      /** Opaque product state rendered only through `renderMessagePart`. */
      readonly type: "host";
      readonly kind: string;
      readonly payload: unknown;
    };

export type ChatMessageState = "complete" | "streaming" | "failed";

export interface ChatMessage {
  readonly id: string;
  readonly requestId: string;
  readonly role: "user" | "assistant";
  readonly state: ChatMessageState;
  readonly parts: readonly ChatMessagePart[];
  readonly replyToMessageId?: string;
  readonly error?: string;
}

export type ChatConnectionState =
  | "connected"
  | "reconnecting"
  | "disconnected";

export interface ChatState {
  readonly messages: readonly ChatMessage[];
  readonly connection: ChatConnectionState;
  readonly pendingRequestId: string | null;
}

export interface ChatSubmission {
  readonly requestId: string;
  readonly text: string;
  readonly parts: readonly ChatMessagePart[];
  readonly kind: "send" | "retry";
  readonly retryOf?: string;
}

export interface ChatTextDelta {
  readonly type: "text-delta";
  readonly delta: string;
}

export interface ChatExecution {
  readonly completed: PromiseLike<{
    readonly text?: string;
    readonly parts?: readonly ChatMessagePart[];
  }>;
  /** Optional non-text state known when execution starts. */
  readonly initialParts?: readonly ChatMessagePart[];
  subscribe(listener: (event: ChatTextDelta) => void): () => void;
}

export interface CreateExpertChatControllerOptions {
  readonly initialMessages?: readonly ChatMessage[];
  readonly send: (submission: ChatSubmission) => ChatExecution;
  readonly createRequestId?: () => string;
  readonly onError?: (error: unknown, submission: ChatSubmission) => void;
}

export interface ExpertChatController {
  getSnapshot(): ChatState;
  subscribe(listener: () => void): () => void;
  submit(input: string | readonly ChatMessagePart[]): Promise<void>;
  retry(messageId: string): Promise<void>;
  setConnection(connection: ChatConnectionState): void;
}

export interface ExpertChatLabels {
  readonly title: string;
  readonly transcript: string;
  readonly composer: string;
  readonly placeholder: string;
  readonly send: string;
  readonly retry: string;
  readonly streaming: string;
  readonly connected: string;
  readonly reconnecting: string;
  readonly disconnected: string;
  readonly reconnect: string;
  readonly failed: string;
}

export interface ExpertChatProps {
  readonly controller: ExpertChatController;
  readonly labels?: Partial<ExpertChatLabels>;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly header?: ReactNode;
  readonly emptyState?: ReactNode;
  readonly onReconnect?: () => void;
  readonly focusPolicy?: "immediate" | "after-settle" | "manual";
  readonly followThreshold?: number;
  readonly renderMessagePart?: (
    part: ChatMessagePart,
    message: ChatMessage,
    index: number,
  ) => ReactNode;
}

export type ExpertChatControllerErrorCode =
  | "busy"
  | "empty_message"
  | "message_not_retryable";

export class ExpertChatControllerError extends Error {
  readonly code: ExpertChatControllerErrorCode;

  constructor(code: ExpertChatControllerErrorCode, message: string) {
    super(message);
    this.name = "ExpertChatControllerError";
    this.code = code;
  }
}
