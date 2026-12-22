import type {
  AtumPrivateTurnFailurePhase,
  CreateAtumPrivateTurnRouteOptions,
} from "@anka-ventures/expert-atum";
import type {
  MaybePromise,
  OrdinaryPrivateScope,
  TextCall,
  UsageEvent,
} from "@anka-ventures/expert-runtime";

export type StarterAtumTurnRequest = Parameters<
  CreateAtumPrivateTurnRouteOptions["open"]
>[0];

export type StarterSurface = "web" | "atum";

export interface StarterMessage {
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface StarterSavedAssistant {
  readonly messageId: string;
  readonly text: string;
}

export interface StarterTurnError {
  /** Stable, sanitized code suitable for a private client response. */
  readonly code: string;
  readonly retryable: boolean;
}

export type StarterUserSaveResult =
  | Readonly<{ kind: "saved"; message: StarterMessage }>
  | Readonly<{
      kind: "duplicate";
      message: StarterMessage;
      assistant: StarterSavedAssistant | null;
    }>;

export type StarterAtumClaimResult =
  | Readonly<{ kind: "ready" }>
  | Readonly<{ kind: "replay"; message: StarterSavedAssistant }>
  | Readonly<{ kind: "error"; error: StarterTurnError }>;

export interface StarterStore {
  loadConversation(
    scope: OrdinaryPrivateScope,
  ): MaybePromise<readonly StarterMessage[]>;
  saveUserMessage(input: {
    readonly surface: StarterSurface;
    readonly scope: OrdinaryPrivateScope;
    readonly requestId: string;
    readonly text: string;
  }): MaybePromise<StarterUserSaveResult>;
  saveAssistantMessage(input: {
    readonly surface: StarterSurface;
    readonly scope: OrdinaryPrivateScope;
    readonly requestId: string;
    readonly text: string;
  }): MaybePromise<StarterSavedAssistant | false>;
  claimAtumTurn(input: {
    readonly scope: OrdinaryPrivateScope;
    readonly turnId: string;
    /** Stable identity/message digest; must match for every replay. */
    readonly requestFingerprint: string;
    /** Includes turn-only context; must match while execution is active. */
    readonly activeFingerprint: string;
  }): MaybePromise<StarterAtumClaimResult>;
  completeAtumReceipt(input: {
    readonly scope: OrdinaryPrivateScope;
    readonly turnId: string;
    readonly message: StarterSavedAssistant;
  }): MaybePromise<boolean>;
  /** Records failure and performs any app-owned compensation. */
  failOrCompensate(input: {
    readonly surface: StarterSurface;
    readonly scope: OrdinaryPrivateScope;
    readonly requestId: string;
    readonly phase: AtumPrivateTurnFailurePhase | "open";
    readonly cause: unknown;
  }): MaybePromise<StarterTurnError>;
}

export interface StarterTextMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface StarterTextCallInput {
  readonly scope: OrdinaryPrivateScope;
  /** Stable for this user message. Use it as the `turnId` of its app actions. */
  readonly requestId: string;
  readonly surface: StarterSurface;
  readonly system: string;
  readonly messages: readonly StarterTextMessage[];
  readonly history: readonly StarterMessage[];
  readonly currentText: string;
  readonly signal: AbortSignal;
  /** Current-turn presentation and consent-shared context; never persist it. */
  readonly atum?: StarterAtumCallContext;
}

export interface StarterAtumCallContext {
  readonly locale: string;
  readonly displayName: string;
  readonly capabilities: Readonly<{
    version: StarterAtumTurnRequest["context"]["capabilities"]["version"];
    enabled: readonly StarterAtumTurnRequest["context"]["capabilities"]["enabled"][number][];
  }>;
  readonly memory: Readonly<{
    state: StarterAtumTurnRequest["context"]["memory"]["state"];
    context_id: string;
    entries: readonly Readonly<
      StarterAtumTurnRequest["context"]["memory"]["entries"][number]
    >[];
  }>;
}

export interface StarterWebIdentity {
  readonly accountId: string;
}

export interface StarterAtumIdentity {
  readonly accountId: string;
}

export interface StarterAtumSubjectInput {
  readonly turnId: string;
  readonly conversationId: string;
  readonly subjectId: string;
  readonly installationId: string;
}

export type StarterDiagnosticPhase =
  | "enabled"
  | "authenticate"
  | "body"
  | "open"
  | "generation"
  | "persist"
  | "receipt"
  | "deadline"
  | "retain"
  | "transport"
  | "fail";

export interface StarterDiagnosticNotice {
  readonly surface: StarterSurface;
  readonly phase: StarterDiagnosticPhase;
  /** Stable code only. Causes, identities, text, and credentials are omitted. */
  readonly code: string;
}

export interface StarterApplicationConfig<TUsage> {
  readonly appId: string;
  readonly store: StarterStore;
  readonly web: {
    readonly isEnabled: () => MaybePromise<boolean>;
    readonly authenticate: (
      request: Request,
    ) => MaybePromise<StarterWebIdentity | null>;
    readonly maxBodyBytes?: number;
    readonly deadlineMs?: number;
  };
  readonly atum: {
    readonly isEnabled: () => MaybePromise<boolean>;
    readonly authenticateTransport: (
      request: Request,
    ) => MaybePromise<boolean>;
    readonly resolveSubject: (
      subject: StarterAtumSubjectInput,
      signal: AbortSignal,
    ) => MaybePromise<StarterAtumIdentity | null>;
    readonly deadlineMs?: number;
    readonly maxBodyBytes?: number;
  };
  readonly createTextCall: (
    input: StarterTextCallInput,
  ) => MaybePromise<TextCall<TUsage>>;
  readonly onUsage: (event: UsageEvent<TUsage>) => MaybePromise<void>;
  /** Host lifetime hook, for example Next.js `after` or `waitUntil`. */
  readonly retain: (settlement: Promise<unknown>) => void;
  readonly onDiagnostic?: (notice: StarterDiagnosticNotice) => void;
}

export interface StarterApplication {
  readonly webPost: (request: Request) => Promise<Response>;
  readonly atumPost: (request: Request) => Promise<Response>;
}
