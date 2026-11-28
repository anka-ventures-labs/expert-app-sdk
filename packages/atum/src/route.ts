import {
  ATUM_PRIVATE_JSON_HEADERS,
  ATUM_SSE_HEADERS,
  AtumSseWriter,
  hasAtumProtocolVersion,
  parseTurnMemoryRequest,
  privateAtumJsonResponse,
  turnRequestErrorResponse,
  unauthorizedAtumResponse,
  unsupportedAtumProtocolResponse,
} from "@atum-platform/specialist-protocol/adapter";

import type {
  AtumAdapterErrorNotice,
  AtumAdapterErrorPhase,
  AtumPrivateTurnError,
  AtumPrivateTurnFailurePhase,
  AtumPrivateTurnOpenResult,
  AtumPrivateTurnPostHandler,
  AtumReadyPrivateTurn,
  AtumSavedMessage,
  CreateAtumPrivateTurnRouteOptions,
} from "./types.js";

const DEFAULT_BODY_BYTES = 64 * 1024;
const DEFAULT_DEADLINE_MS = 60_000;
const TRANSPORT_BUFFER_BYTES = 64 * 1024;

const PUBLIC_CODE = /^[a-z][a-z0-9_]{0,99}$/;
const FALLBACK_TURN_ERROR = Object.freeze({
  code: "turn_failed",
  retryable: true,
});
const DEADLINE_ERROR = Object.freeze({
  code: "turn_deadline_exceeded",
  retryable: true,
});
const RECEIPT_ERROR = Object.freeze({
  code: "turn_complete_failed",
  retryable: true,
});
const PERSIST_UNKNOWN_ERROR = Object.freeze({
  code: "turn_persist_unknown",
  retryable: true,
});

type TerminalOutcome =
  | Readonly<{ kind: "complete"; message: AtumSavedMessage }>
  | Readonly<{ kind: "error"; error: AtumPrivateTurnError }>;

class AtumDeadlineError extends Error {
  constructor() {
    super("The private turn deadline elapsed.");
    this.name = "AtumDeadlineError";
  }
}

class AtumPersistRejectedError extends Error {
  constructor() {
    super("The application did not confirm persistence.");
    this.name = "AtumPersistRejectedError";
  }
}

export function createAtumPrivateTurnRoute(
  options: CreateAtumPrivateTurnRouteOptions,
): AtumPrivateTurnPostHandler {
  const maxBodyBytes = positiveInteger(
    options.maxBodyBytes ?? DEFAULT_BODY_BYTES,
    "maxBodyBytes",
  );
  const deadlineMs = positiveInteger(
    options.deadlineMs ?? DEFAULT_DEADLINE_MS,
    "deadlineMs",
  );
  const notify = createNotifier(options.onError);

  return async function POST(request: Request): Promise<Response> {
    let enabled: boolean;
    try {
      enabled = await options.isEnabled();
    } catch {
      notify("enabled", "route_unavailable");
      return privateJson({ error: "route_unavailable" }, 503);
    }
    if (!enabled) return privateJson({ error: "not_found" }, 404);

    let authenticated: boolean;
    try {
      authenticated = await options.authenticate(request);
    } catch {
      notify("authenticate", "unauthorized");
      return withPrivateHeaders(unauthorizedAtumResponse());
    }
    if (!authenticated) {
      return withPrivateHeaders(unauthorizedAtumResponse());
    }

    if (!hasAtumProtocolVersion(request)) {
      return withPrivateHeaders(unsupportedAtumProtocolResponse());
    }

    let body: Uint8Array | null;
    try {
      body = await readBoundedBody(request, maxBodyBytes);
    } catch {
      return withPrivateHeaders(
        turnRequestErrorResponse({ error: "invalid_json" }),
      );
    }
    if (body === null) {
      return privateJson({ error: "payload_too_large" }, 413);
    }

    const parseRequest = requestWithBody(request, body);
    const parsed = await parseTurnMemoryRequest(parseRequest);
    if (!parsed.success) {
      if (parsed.error.error === "invalid_json") {
        return withPrivateHeaders(turnRequestErrorResponse(parsed.error));
      }
      return privateJson(parsed.error, 400);
    }
    if (parsed.data.message.attachments.length !== 0) {
      return privateJson({ error: "attachments_unsupported" }, 400);
    }

    const deadlineController = new AbortController();
    const deadlineCause = new AtumDeadlineError();
    const deadline = setTimeout(() => {
      deadlineController.abort(deadlineCause);
    }, deadlineMs);

    const openPromise = Promise.resolve().then(() =>
      options.open(parsed.data, deadlineController.signal)
    );
    let opened: AtumPrivateTurnOpenResult;
    try {
      opened = await withAbort(
        openPromise,
        deadlineController.signal,
      );
    } catch {
      const timedOut = deadlineController.signal.aborted;
      if (timedOut) {
        const lateCleanup = openPromise.then(async (late) => {
          if (late.kind === "ready") {
            await settleReadyFailure(
              late,
              "deadline",
              deadlineCause,
              notify,
            );
          }
        }).catch(() => undefined);
        try {
          options.retain(lateCleanup);
        } catch {
          notify("retain", "late_open_retain_failed");
        }
      }
      clearTimeout(deadline);
      const error = timedOut
        ? DEADLINE_ERROR
        : Object.freeze({ code: "turn_open_failed", retryable: true });
      notify(timedOut ? "deadline" : "open", error.code);
      return retainedOutcomeResponse(
        options,
        () => Promise.resolve({ kind: "error", error }),
        notify,
      );
    }

    if (deadlineController.signal.aborted) {
      const settlement = opened.kind === "ready"
        ? () => settleReadyFailure(opened, "deadline", deadlineCause, notify)
        : () => Promise.resolve<TerminalOutcome>({
            kind: "error",
            error: DEADLINE_ERROR,
          });
      clearTimeout(deadline);
      notify("deadline", DEADLINE_ERROR.code);
      return retainedOutcomeResponse(
        options,
        settlement,
        notify,
      );
    }

    let settlement: (
      transport: BoundedAtumTransport,
    ) => Promise<TerminalOutcome>;
    let retainFailure: (() => Promise<TerminalOutcome>) | undefined;
    switch (opened.kind) {
      case "ready":
        settlement = async (transport) => {
          let execution;
          try {
            execution = opened.startExecution();
          } catch (cause) {
            return settleReadyFailure(opened, "generation", cause, notify);
          }
          transport.setUnsubscribe(
            execution.subscribe((event) => transport.delta(event.delta)),
          );
          return settleReady(
            opened,
            execution,
            deadlineController.signal,
            notify,
            (continuation) => retainContinuation(options, continuation, notify),
          );
        };
        retainFailure = () =>
          settleReadyFailure(
            opened,
            "retain",
            new Error("Host lifetime retention failed."),
            notify,
          );
        break;
      case "replay":
      case "refusal":
        settlement = () =>
          settleSaved(
            opened.messageId,
            opened.text,
            opened.completeReceipt,
            deadlineController.signal,
            notify,
            (continuation) => retainContinuation(options, continuation, notify),
          );
        break;
      case "error": {
        const error = publicError(opened.error);
        notify("open", error.code);
        settlement = () => Promise.resolve({ kind: "error", error });
        break;
      }
    }

    const trackedSettlement = (transport: BoundedAtumTransport) =>
      settlement(transport).finally(() => clearTimeout(deadline));
    return retainedOutcomeResponse(
      options,
      trackedSettlement,
      notify,
      deadlineController,
      () => clearTimeout(deadline),
      retainFailure,
    );
  };
}

async function settleReady(
  opened: AtumReadyPrivateTurn,
  execution: ReturnType<AtumReadyPrivateTurn["startExecution"]>,
  signal: AbortSignal,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
  retain: (continuation: Promise<unknown>) => void,
): Promise<TerminalOutcome> {
  let completed;
  try {
    completed = await withAbort(execution.completed, signal);
  } catch (cause) {
    const phase = failurePhase("generation", signal);
    return settleReadyFailure(opened, phase, cause, notify);
  }

  let saved: AtumSavedMessage;
  let persisted: AtumSavedMessage | false;
  const persistence = Promise.resolve(opened.persist(completed));
  try {
    persisted = await withAbort(persistence, signal);
  } catch {
    if (signal.aborted) {
      retain(settleLatePersistence(opened, persistence, notify));
      notify("deadline", PERSIST_UNKNOWN_ERROR.code);
      return { kind: "error", error: PERSIST_UNKNOWN_ERROR };
    }
    notify("persist", PERSIST_UNKNOWN_ERROR.code);
    return { kind: "error", error: PERSIST_UNKNOWN_ERROR };
  }
  if (persisted === false || !isSavedMessage(persisted)) {
    return settleReadyFailure(
      opened,
      "persist",
      new AtumPersistRejectedError(),
      notify,
    );
  }
  saved = Object.freeze({
    messageId: persisted.messageId,
    text: persisted.text,
  });

  const receiptPromise = Promise.resolve(opened.completeReceipt(saved));
  try {
    const receipt = await withAbort(receiptPromise, signal);
    if (receipt === true && !signal.aborted) {
      return { kind: "complete", message: saved };
    }
  } catch {
    // A saved reply remains authoritative when receipt state is unknown.
    if (signal.aborted) {
      retain(settleLateReceipt(receiptPromise, notify, false));
    }
  }

  notify(signal.aborted ? "deadline" : "receipt", RECEIPT_ERROR.code);
  return { kind: "error", error: RECEIPT_ERROR };
}

async function settleReadyFailure(
  opened: AtumReadyPrivateTurn,
  phase: AtumPrivateTurnFailurePhase,
  cause: unknown,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
): Promise<TerminalOutcome> {
  try {
    const mapped = publicError(await opened.fail({ phase, cause }));
    notify(phase, mapped.code);
    return { kind: "error", error: mapped };
  } catch {
    notify("fail", FALLBACK_TURN_ERROR.code);
    return { kind: "error", error: FALLBACK_TURN_ERROR };
  }
}

async function settleSaved(
  messageId: string,
  text: string,
  completeReceipt: () => boolean | PromiseLike<boolean>,
  signal: AbortSignal,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
  retain: (continuation: Promise<unknown>) => void,
): Promise<TerminalOutcome> {
  const message = { messageId, text };
  if (!isSavedMessage(message)) {
    notify("receipt", RECEIPT_ERROR.code);
    return { kind: "error", error: RECEIPT_ERROR };
  }

  const receiptPromise = Promise.resolve(completeReceipt());
  try {
    const receipt = await withAbort(receiptPromise, signal);
    if (receipt === true && !signal.aborted) {
      return { kind: "complete", message };
    }
  } catch {
    // Replay/refusal receipts remain retryable and never enter compensation.
    if (signal.aborted) {
      retain(settleLateReceipt(receiptPromise, notify, false));
    }
  }

  notify(signal.aborted ? "deadline" : "receipt", RECEIPT_ERROR.code);
  return { kind: "error", error: RECEIPT_ERROR };
}

async function settleLatePersistence(
  opened: AtumReadyPrivateTurn,
  persistence: Promise<AtumSavedMessage | false>,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
): Promise<void> {
  let persisted: AtumSavedMessage | false;
  try {
    persisted = await persistence;
  } catch {
    notify("persist", PERSIST_UNKNOWN_ERROR.code);
    return;
  }
  if (persisted === false || !isSavedMessage(persisted)) {
    await settleReadyFailure(
      opened,
      "persist",
      new AtumPersistRejectedError(),
      notify,
    );
    return;
  }
  await settleLateReceipt(
    Promise.resolve(opened.completeReceipt(persisted)),
    notify,
  );
}

async function settleLateReceipt(
  receipt: Promise<boolean>,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
  notifyFailure = true,
): Promise<void> {
  try {
    if (await receipt) return;
  } catch {
    // The saved reply remains authoritative and can complete on replay.
  }
  if (notifyFailure) notify("receipt", RECEIPT_ERROR.code);
}

function retainContinuation(
  options: CreateAtumPrivateTurnRouteOptions,
  continuation: Promise<unknown>,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
): void {
  try {
    options.retain(continuation);
  } catch {
    notify("retain", "turn_continuation_retain_failed");
  }
}

async function retainedOutcomeResponse(
  options: CreateAtumPrivateTurnRouteOptions,
  settlement: (
    transport: BoundedAtumTransport,
  ) => Promise<TerminalOutcome>,
  notify: (phase: AtumAdapterErrorPhase, code: string) => void,
  deadlineController?: AbortController,
  cleanup?: () => void,
  retainFailure?: () => Promise<TerminalOutcome>,
): Promise<Response> {
  const transport = new BoundedAtumTransport(notify);
  const deferred = deferSettlement(() => settlement(transport));

  try {
    options.retain(deferred.promise);
  } catch {
    cleanup?.();
    deadlineController?.abort(new Error("Host lifetime retention failed."));
    notify("retain", "turn_retain_failed");
    transport.typing();
    const outcome = retainFailure
      ? await retainFailure()
      : {
          kind: "error" as const,
          error: { code: "turn_retain_failed", retryable: true },
        };
    transport.terminal(outcome);
    return transport.response;
  }

  transport.typing();
  deferred.start();
  void deferred.promise.then((outcome) => transport.terminal(outcome));
  return transport.response;
}

class BoundedAtumTransport {
  readonly response: Response;
  readonly #notify: (phase: AtumAdapterErrorPhase, code: string) => void;
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #writer: AtumSseWriter | undefined;
  #unsubscribe: (() => void) | undefined;
  #detached = false;
  #terminal = false;

  constructor(
    notify: (phase: AtumAdapterErrorPhase, code: string) => void,
  ) {
    this.#notify = notify;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
          this.#writer = new AtumSseWriter({
            enqueue: (chunk) => this.#enqueue(chunk),
          });
        },
        cancel: () => {
          this.#detach("transport_cancelled");
        },
      },
      {
        highWaterMark: TRANSPORT_BUFFER_BYTES,
        size: (chunk) => chunk.byteLength,
      },
    );
    this.response = new Response(stream, { headers: ATUM_SSE_HEADERS });
  }

  setUnsubscribe(unsubscribe: () => void): void {
    if (this.#detached || this.#terminal) {
      unsubscribe();
      return;
    }
    this.#unsubscribe = unsubscribe;
  }

  typing(): void {
    if (this.#detached || this.#terminal) return;
    try {
      this.#writer?.typing();
    } catch {
      this.#detach("transport_write_failed");
    }
  }

  delta(text: string): void {
    if (this.#detached || this.#terminal) return;
    try {
      this.#writer?.delta({ text });
    } catch {
      this.#detach("transport_write_failed");
    }
  }

  terminal(outcome: TerminalOutcome): void {
    if (this.#terminal) return;
    this.#terminal = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    if (this.#detached) return;

    try {
      if (outcome.kind === "complete") {
        this.#writer?.messageComplete({
          message_id: outcome.message.messageId,
          text: outcome.message.text,
        });
      } else {
        this.#writer?.error({
          code: outcome.error.code,
          retryable: outcome.error.retryable,
          message: outcome.error.retryable
            ? "The turn could not be completed. Please retry."
            : "The turn could not be completed.",
        });
      }
      if (!this.#detached) this.#controller?.close();
    } catch {
      this.#detach("transport_write_failed");
    }
  }

  #enqueue(chunk: Uint8Array): void {
    if (this.#detached) return;
    const desired = this.#controller?.desiredSize;
    if (
      this.#controller === undefined ||
      desired === null ||
      desired === undefined ||
      desired <= 0 ||
      chunk.byteLength > desired
    ) {
      this.#detach("transport_backpressure");
      return;
    }

    try {
      this.#controller.enqueue(chunk);
    } catch {
      this.#detach("transport_write_failed");
    }
  }

  #detach(code: string): void {
    if (this.#detached) return;
    this.#detached = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#notify("transport", code);
    try {
      this.#controller?.close();
    } catch {
      // A cancelled or already-closed consumer needs no further action.
    }
  }
}

function deferSettlement(settlement: () => Promise<TerminalOutcome>): {
  readonly promise: Promise<TerminalOutcome>;
  readonly start: () => void;
} {
  let start!: () => void;
  const gate = new Promise<void>((resolve) => {
    start = resolve;
  });
  return {
    promise: gate.then(settlement),
    start,
  };
}

async function withAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw signal.reason;

  let removeAbortListener = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });

  try {
    return await Promise.race([promise, aborted]);
  } finally {
    removeAbortListener();
  }
}

async function readBoundedBody(
  request: Request,
  maximum: number,
): Promise<Uint8Array | null> {
  const declaredLength = request.headers.get("content-length");
  if (/^\d+$/.test(declaredLength ?? "")) {
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maximum) {
      return null;
    }
  }

  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  while (true) {
    const item = await reader.read();
    if (item.done) break;
    length += item.value.byteLength;
    if (length > maximum) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(item.value);
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function requestWithBody(request: Request, body: Uint8Array): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const bodyCopy = new Uint8Array(body.byteLength);
  bodyCopy.set(body);
  return new Request(request.url, {
    method: "POST",
    headers,
    body: bodyCopy.buffer,
  });
}

function privateJson(body: unknown, status: number): Response {
  return privateAtumJsonResponse(body, { status });
}

function withPrivateHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ATUM_PRIVATE_JSON_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function failurePhase(
  otherwise: "generation" | "persist",
  signal: AbortSignal,
): AtumPrivateTurnFailurePhase {
  return signal.aborted ? "deadline" : otherwise;
}

function publicError(error: AtumPrivateTurnError): AtumPrivateTurnError {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof error.code === "string" &&
    PUBLIC_CODE.test(error.code) &&
    typeof error.retryable === "boolean"
  ) {
    return Object.freeze({ code: error.code, retryable: error.retryable });
  }
  return FALLBACK_TURN_ERROR;
}

function isSavedMessage(value: unknown): value is AtumSavedMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.messageId === "string" &&
    candidate.messageId.length > 0 &&
    typeof candidate.text === "string"
  );
}

function createNotifier(
  onError: CreateAtumPrivateTurnRouteOptions["onError"],
): (phase: AtumAdapterErrorPhase, code: string) => void {
  return (phase, code) => {
    if (onError === undefined) return;
    const notice: AtumAdapterErrorNotice = Object.freeze({ phase, code });
    try {
      onError(notice);
    } catch {
      // Diagnostics cannot change turn settlement or transport semantics.
    }
  };
}
