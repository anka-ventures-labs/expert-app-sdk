import { createHash } from "node:crypto";

import {
  createAtumPrivateTurnRoute,
  type AtumPrivateTurnOpenResult,
  type CreateAtumPrivateTurnRouteOptions,
} from "@anka-ventures/expert-atum";
import {
  createExpertRuntime,
  defineSkill,
  type CompletedText,
  type ExpertExecution,
  type OrdinaryPrivateScope,
} from "@anka-ventures/expert-runtime";

import type {
  StarterApplication,
  StarterApplicationConfig,
  StarterAtumCallContext,
  StarterDiagnosticNotice,
  StarterMessage,
  StarterSavedAssistant,
  StarterSurface,
  StarterTextMessage,
  StarterTurnError,
} from "./types.js";

const DEFAULT_WEB_BODY_BYTES = 16 * 1024;
const DEFAULT_WEB_DEADLINE_MS = 60_000;
const WEB_STREAM_BUFFER_BYTES = 64 * 1024;
const MAX_ID_LENGTH = 512;
const MAX_TEXT_LENGTH = 32_000;

export const REFLECTION_SKILL = defineSkill({ id: "reflection" });

export const REFLECTION_SYSTEM = [
  "You are a neutral reflection assistant.",
  "Help the user examine the supplied conversation clearly and concisely.",
  "Do not claim access to facts or capabilities outside the supplied text.",
].join(" ");

type WebTerminal =
  | Readonly<{ kind: "complete"; message: StarterSavedAssistant }>
  | Readonly<{ kind: "error"; error: StarterTurnError }>;

interface WebRequestBody {
  readonly conversationId: string;
  readonly requestId: string;
  readonly text: string;
}

export function createStarterApplication<TUsage>(
  config: StarterApplicationConfig<TUsage>,
): StarterApplication {
  assertOpaqueId(config.appId, "appId");
  const maxWebBodyBytes = positiveInteger(
    config.web.maxBodyBytes ?? DEFAULT_WEB_BODY_BYTES,
    "web.maxBodyBytes",
  );
  const webDeadlineMs = positiveInteger(
    config.web.deadlineMs ?? DEFAULT_WEB_DEADLINE_MS,
    "web.deadlineMs",
  );
  const notify = createNotifier(config.onDiagnostic);
  const runtime = createExpertRuntime<TUsage>({
    skills: [REFLECTION_SKILL],
    onUsage: config.onUsage,
  });

  const startReflection = (input: {
    readonly scope: OrdinaryPrivateScope;
    readonly requestId: string;
    readonly surface: StarterSurface;
    readonly history: readonly StarterMessage[];
    readonly currentText: string;
    readonly signal: AbortSignal;
    readonly atum?: StarterAtumCallContext;
  }): ExpertExecution => {
    const history = Object.freeze(
      input.history.map((message) => Object.freeze({ ...message })),
    );
    const messages: readonly StarterTextMessage[] = Object.freeze([
      ...history.map(({ role, text }) => Object.freeze({ role, text })),
      Object.freeze({ role: "user" as const, text: input.currentText }),
    ]);
    return runtime.run({
      skillId: REFLECTION_SKILL.id,
      scope: input.scope,
      signal: input.signal,
      writer: () => config.createTextCall({
        scope: input.scope,
        requestId: input.requestId,
        surface: input.surface,
        system: REFLECTION_SYSTEM,
        messages,
        history,
        currentText: input.currentText,
        signal: input.signal,
        ...(input.atum === undefined ? {} : { atum: input.atum }),
      }),
    });
  };

  const webPost = createWebPostHandler(
    config,
    maxWebBodyBytes,
    webDeadlineMs,
    startReflection,
    notify,
  );

  const atumOptions = {
    isEnabled: config.atum.isEnabled,
    authenticate: config.atum.authenticateTransport,
    retain: config.retain,
    open: async (
      turn: Parameters<CreateAtumPrivateTurnRouteOptions["open"]>[0],
      signal: AbortSignal,
    ): Promise<AtumPrivateTurnOpenResult> => {
      const resolved = await config.atum.resolveSubject(
        {
          turnId: turn.turn_id,
          conversationId: turn.conversation_id,
          subjectId: turn.subject.subject_id,
          installationId: turn.subject.installation_id,
        },
        signal,
      );
      if (resolved === null || !isOpaqueId(resolved.accountId)) {
        return {
          kind: "error",
          error: { code: "subject_not_linked", retryable: false },
        };
      }

      const scope = privateScope(
        config.appId,
        resolved.accountId,
        turn.conversation_id,
      );
      const claimed = await config.store.claimAtumTurn({
        scope,
        turnId: turn.turn_id,
        requestFingerprint: atumFingerprint(turn, false),
        activeFingerprint: atumFingerprint(turn, true),
      });
      if (claimed.kind === "error") {
        return { kind: "error", error: claimed.error };
      }
      if (claimed.kind === "replay") {
        return {
          kind: "replay",
          ...claimed.message,
          completeReceipt: () => config.store.completeAtumReceipt({
            scope,
            turnId: turn.turn_id,
            message: claimed.message,
          }),
        };
      }

      let history: readonly StarterMessage[];
      try {
        history = await config.store.loadConversation(scope);
        const user = await config.store.saveUserMessage({
          surface: "atum",
          scope,
          requestId: turn.turn_id,
          text: turn.message.text,
        });
        if (user.kind === "duplicate" && user.assistant !== null) {
          return {
            kind: "replay",
            ...user.assistant,
            completeReceipt: () => config.store.completeAtumReceipt({
              scope,
              turnId: turn.turn_id,
              message: user.assistant as StarterSavedAssistant,
            }),
          };
        }
        if (user.kind === "duplicate") {
          history = history.filter(
            (message) => message.messageId !== user.message.messageId,
          );
        }
      } catch (cause) {
        const error = await failSafely(
          config,
          {
            surface: "atum",
            scope,
            requestId: turn.turn_id,
            phase: "open",
            cause,
          },
          notify,
        );
        return { kind: "error", error };
      }

      return {
        kind: "ready",
        startExecution: () => startReflection({
          scope,
          requestId: turn.turn_id,
          surface: "atum",
          history,
          currentText: turn.message.text,
          signal,
          atum: freezeAtumContext(turn),
        }),
        persist: async (completed: CompletedText) => config.store.saveAssistantMessage({
          surface: "atum",
          scope,
          requestId: turn.turn_id,
          text: completed.text,
        }),
        completeReceipt: (saved) => config.store.completeAtumReceipt({
          scope,
          turnId: turn.turn_id,
          message: saved,
        }),
        fail: (failure) => config.store.failOrCompensate({
          surface: "atum",
          scope,
          requestId: turn.turn_id,
          phase: failure.phase,
          cause: failure.cause,
        }),
      };
    },
    onError: (notice: { readonly phase: StarterDiagnosticNotice["phase"]; readonly code: string }) => {
      notify("atum", notice.phase, notice.code);
    },
    ...(config.atum.deadlineMs === undefined
      ? {}
      : { deadlineMs: config.atum.deadlineMs }),
    ...(config.atum.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: config.atum.maxBodyBytes }),
  } satisfies Parameters<typeof createAtumPrivateTurnRoute>[0];

  return Object.freeze({
    webPost,
    atumPost: createAtumPrivateTurnRoute(atumOptions),
  });
}

function createWebPostHandler<TUsage>(
  config: StarterApplicationConfig<TUsage>,
  maxBodyBytes: number,
  deadlineMs: number,
  startReflection: (input: {
    readonly scope: OrdinaryPrivateScope;
    readonly requestId: string;
    readonly surface: StarterSurface;
    readonly history: readonly StarterMessage[];
    readonly currentText: string;
    readonly signal: AbortSignal;
    readonly atum?: StarterAtumCallContext;
  }) => ExpertExecution,
  notify: (surface: StarterSurface, phase: StarterDiagnosticNotice["phase"], code: string) => void,
): StarterApplication["webPost"] {
  return async (request) => {
    let enabled: boolean;
    try {
      enabled = await config.web.isEnabled();
    } catch {
      notify("web", "enabled", "route_unavailable");
      return privateJson({ error: "route_unavailable" }, 503);
    }
    if (!enabled) return privateJson({ error: "not_found" }, 404);

    let identity;
    try {
      identity = await config.web.authenticate(request);
    } catch {
      notify("web", "authenticate", "unauthorized");
      return privateJson({ error: "unauthorized" }, 401);
    }
    if (identity === null || !isOpaqueId(identity.accountId)) {
      return privateJson({ error: "unauthorized" }, 401);
    }

    if (!isJsonRequest(request)) {
      return privateJson({ error: "unsupported_media_type" }, 415);
    }

    const body = await readWebBody(request, maxBodyBytes);
    if (body.kind === "too-large") {
      return privateJson({ error: "payload_too_large" }, 413);
    }
    if (body.kind === "invalid") {
      return privateJson({ error: "invalid_request" }, 400);
    }

    const scope = privateScope(
      config.appId,
      identity.accountId,
      body.value.conversationId,
    );
    let history: readonly StarterMessage[];
    let savedUser;
    try {
      history = await config.store.loadConversation(scope);
      savedUser = await config.store.saveUserMessage({
        surface: "web",
        scope,
        requestId: body.value.requestId,
        text: body.value.text,
      });
    } catch {
      notify("web", "open", "turn_open_failed");
      return terminalWebResponse({
        kind: "error",
        error: { code: "turn_open_failed", retryable: true },
      }, 500);
    }

    if (savedUser.kind === "duplicate") {
      if (savedUser.assistant !== null) {
        return terminalWebResponse({
          kind: "complete",
          message: savedUser.assistant,
        });
      }
      return terminalWebResponse({
        kind: "error",
        error: { code: "request_in_progress", retryable: true },
      }, 409);
    }

    const transport = new WebTransport((code) => {
      notify("web", "transport", code);
    });
    const deadlineController = new AbortController();
    const deadline = setTimeout(() => {
      deadlineController.abort(new Error("Web turn deadline elapsed."));
    }, deadlineMs);
    const signal = deadlineController.signal;
    const deferred = deferWebSettlement(async () => {
      let phase: "generation" | "persist" = "generation";
      try {
        const execution = startReflection({
          scope,
          requestId: body.value.requestId,
          surface: "web",
          history,
          currentText: body.value.text,
          signal,
        });
        transport.setUnsubscribe(
          execution.subscribe((event) => transport.delta(event.delta)),
        );
        const completed = await execution.completed;
        phase = "persist";
        const saved = await config.store.saveAssistantMessage({
          surface: "web",
          scope,
          requestId: body.value.requestId,
          text: completed.text,
        });
        if (saved === false) throw new Error("Assistant persistence was rejected.");
        return { kind: "complete", message: saved };
      } catch (cause) {
        return {
          kind: "error",
          error: await failSafely(
            config,
            {
              surface: "web",
              scope,
              requestId: body.value.requestId,
              phase: signal.aborted ? "deadline" : phase,
              cause,
            },
            notify,
          ),
        };
      }
    });

    try {
      config.retain(deferred.promise);
    } catch (cause) {
      clearTimeout(deadline);
      deadlineController.abort(new Error("Host lifetime retention failed."));
      const error = await failSafely(
        config,
        {
          surface: "web",
          scope,
          requestId: body.value.requestId,
          phase: "retain",
          cause,
        },
        notify,
      );
      transport.terminal({ kind: "error", error });
      return transport.response;
    }

    deferred.start();
    void deferred.promise.then((outcome) => transport.terminal(outcome)).finally(() => {
      clearTimeout(deadline);
    });
    return transport.response;
  };
}

function freezeAtumContext(
  turn: Parameters<CreateAtumPrivateTurnRouteOptions["open"]>[0],
): StarterAtumCallContext {
  return Object.freeze({
    locale: turn.subject.locale,
    displayName: turn.subject.display_name,
    capabilities: Object.freeze({
      version: turn.context.capabilities.version,
      enabled: Object.freeze([...turn.context.capabilities.enabled]),
    }),
    memory: Object.freeze({
      state: turn.context.memory.state,
      context_id: turn.context.memory.context_id,
      entries: Object.freeze(
        turn.context.memory.entries.map((entry) => Object.freeze({
          ...entry,
          source: Object.freeze({ ...entry.source }),
        })),
      ),
    }),
  });
}

function atumFingerprint(
  turn: Parameters<CreateAtumPrivateTurnRouteOptions["open"]>[0],
  includeMemory: boolean,
): string {
  const stable = [
    turn.profile,
    turn.turn_id,
    turn.conversation_id,
    turn.subject.subject_id,
    turn.subject.installation_id,
    turn.message.text,
    turn.context.channel,
    turn.context.client,
    turn.context.capabilities.version,
    [...turn.context.capabilities.enabled].sort(),
    turn.context.handoff,
  ];
  const payload = includeMemory ? [stable, turn.context.memory] : stable;
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

async function failSafely<TUsage>(
  config: StarterApplicationConfig<TUsage>,
  input: Parameters<StarterApplicationConfig<TUsage>["store"]["failOrCompensate"]>[0],
  notify: (surface: StarterSurface, phase: StarterDiagnosticNotice["phase"], code: string) => void,
): Promise<StarterTurnError> {
  try {
    const error = publicTurnError(await config.store.failOrCompensate(input));
    notify(input.surface, input.phase, error.code);
    return error;
  } catch {
    notify(input.surface, "fail", "turn_failed");
    return { code: "turn_failed", retryable: true };
  }
}

class WebTransport {
  readonly response: Response;
  readonly #onDetach: (code: string) => void;
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #unsubscribe: (() => void) | undefined;
  #detached = false;
  #terminal = false;

  constructor(onDetach: (code: string) => void) {
    this.#onDetach = onDetach;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        cancel: () => this.#detach("transport_cancelled"),
      },
      {
        highWaterMark: WEB_STREAM_BUFFER_BYTES,
        size: (chunk) => chunk.byteLength,
      },
    );
    this.response = new Response(stream, {
      headers: {
        "cache-control": "no-store, private",
        "content-type": "application/x-ndjson; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    });
  }

  setUnsubscribe(unsubscribe: () => void): void {
    if (this.#detached || this.#terminal) unsubscribe();
    else this.#unsubscribe = unsubscribe;
  }

  delta(delta: string): void {
    this.#send({ type: "delta", delta });
  }

  terminal(outcome: WebTerminal): void {
    if (this.#terminal) return;
    this.#terminal = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    if (this.#detached) return;
    if (outcome.kind === "complete") {
      this.#send({
        type: "complete",
        messageId: outcome.message.messageId,
        text: outcome.message.text,
      }, true);
    } else {
      this.#send({
        type: "error",
        code: outcome.error.code,
        retryable: outcome.error.retryable,
      }, true);
    }
    if (!this.#detached) this.#controller?.close();
  }

  #send(value: unknown, terminal = false): void {
    if (this.#detached || (this.#terminal && !terminal)) return;
    const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
    const desired = this.#controller?.desiredSize;
    if (
      this.#controller === undefined ||
      desired === null ||
      desired === undefined ||
      desired <= 0 ||
      bytes.byteLength > desired
    ) {
      this.#detach("transport_backpressure");
      return;
    }
    try {
      this.#controller.enqueue(bytes);
    } catch {
      this.#detach("transport_write_failed");
    }
  }

  #detach(code: string): void {
    if (this.#detached) return;
    this.#detached = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#onDetach(code);
    try {
      this.#controller?.close();
    } catch {
      // A cancelled response is already closed.
    }
  }
}

function deferWebSettlement(settle: () => Promise<WebTerminal>): {
  readonly promise: Promise<WebTerminal>;
  readonly start: () => void;
} {
  let start!: () => void;
  const gate = new Promise<void>((resolve) => {
    start = resolve;
  });
  return { promise: gate.then(settle), start };
}

function terminalWebResponse(outcome: WebTerminal, status = 200): Response {
  const body = outcome.kind === "complete"
    ? {
        type: "complete",
        messageId: outcome.message.messageId,
        text: outcome.message.text,
      }
    : {
        type: "error",
        code: outcome.error.code,
        retryable: outcome.error.retryable,
      };
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "application/x-ndjson; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readWebBody(
  request: Request,
  maximum: number,
): Promise<
  | Readonly<{ kind: "ok"; value: WebRequestBody }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "too-large" }>
> {
  const declared = request.headers.get("content-length");
  if (/^\d+$/.test(declared ?? "") && Number(declared) > maximum) {
    return { kind: "too-large" };
  }
  if (request.body === null) return { kind: "invalid" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    let item;
    try {
      item = await reader.read();
    } catch {
      return { kind: "invalid" };
    }
    if (item.done) break;
    length += item.value.byteLength;
    if (length > maximum) {
      void reader.cancel().catch(() => undefined);
      return { kind: "too-large" };
    }
    chunks.push(item.value);
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const validated = validateWebBody(parsed);
    return validated === null
      ? { kind: "invalid" }
      : { kind: "ok", value: validated };
  } catch {
    return { kind: "invalid" };
  }
}

function validateWebBody(value: unknown): WebRequestBody | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).sort().join(",") !==
      "conversationId,requestId,text" ||
    !isOpaqueId(candidate.conversationId) ||
    !isOpaqueId(candidate.requestId) ||
    typeof candidate.text !== "string" ||
    candidate.text.length === 0 ||
    candidate.text.length > MAX_TEXT_LENGTH
  ) {
    return null;
  }
  return {
    conversationId: candidate.conversationId,
    requestId: candidate.requestId,
    text: candidate.text,
  };
}

function privateScope(
  appId: string,
  accountId: string,
  conversationId: string,
): OrdinaryPrivateScope {
  assertOpaqueId(accountId, "accountId");
  assertOpaqueId(conversationId, "conversationId");
  return Object.freeze({
    kind: "ordinary-private",
    appId,
    accountId,
    conversationId,
  });
}

function createNotifier(
  diagnostic: StarterApplicationConfig<unknown>["onDiagnostic"],
): (
  surface: StarterSurface,
  phase: StarterDiagnosticNotice["phase"],
  code: string,
) => void {
  return (surface, phase, code) => {
    if (diagnostic === undefined) return;
    try {
      diagnostic(Object.freeze({ surface, phase, code }));
    } catch {
      // Diagnostics never select application behavior.
    }
  };
}

function publicTurnError(error: StarterTurnError): StarterTurnError {
  if (
    typeof error.code === "string" &&
    /^[a-z][a-z0-9_]{0,99}$/.test(error.code) &&
    typeof error.retryable === "boolean"
  ) {
    return Object.freeze({ code: error.code, retryable: error.retryable });
  }
  return Object.freeze({ code: "turn_failed", retryable: true });
}

function isJsonRequest(request: Request): boolean {
  return /^application\/json(?:\s*;|$)/i.test(
    request.headers.get("content-type") ?? "",
  );
}

function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function assertOpaqueId(value: unknown, name: string): asserts value is string {
  if (!isOpaqueId(value)) {
    throw new TypeError(`${name} must be a non-empty opaque string.`);
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function privateJson(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "x-content-type-options": "nosniff",
    },
  });
}
