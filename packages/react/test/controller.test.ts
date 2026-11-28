import { describe, expect, it, vi } from "vitest";
import {
  ExpertChatControllerError,
  createExpertChatController,
  type ChatExecution,
  type ChatMessagePart,
  type ChatSubmission,
  type ChatTextDelta,
} from "../src/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function executionFixture() {
  const completion = deferred<{
    text?: string;
    parts?: readonly ChatMessagePart[];
  }>();
  const listeners = new Set<(event: ChatTextDelta) => void>();
  const execution: ChatExecution = {
    completed: completion.promise,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    completion,
    execution,
    emit(delta: string) {
      for (const listener of listeners) {
        listener({ type: "text-delta", delta });
      }
    },
    listenerCount: () => listeners.size,
  };
}

describe("createExpertChatController", () => {
  it("streams one request and retains the definitive completed text", async () => {
    const fixture = executionFixture();
    const send = vi.fn(() => fixture.execution);
    const controller = createExpertChatController({
      send,
      createRequestId: () => "request-1",
    });

    const pending = controller.submit("  hello  ");
    expect(send).toHaveBeenCalledWith({
      requestId: "request-1",
      text: "hello",
      parts: [{ type: "text", text: "hello" }],
      kind: "send",
    });
    expect(controller.getSnapshot().pendingRequestId).toBe("request-1");

    fixture.emit("partial");
    expect(controller.getSnapshot().messages[1]?.parts).toEqual([
      { type: "text", text: "partial" },
    ]);

    fixture.completion.resolve({ text: "final answer" });
    await pending;
    expect(controller.getSnapshot()).toMatchObject({
      pendingRequestId: null,
      messages: [
        { role: "user", state: "complete" },
        {
          role: "assistant",
          state: "complete",
          parts: [{ type: "text", text: "final answer" }],
        },
      ],
    });
    expect(fixture.listenerCount()).toBe(0);
  });

  it("marks a failed reply retryable and carries a new id plus retryOf", async () => {
    const first = executionFixture();
    const second = executionFixture();
    const submissions: ChatSubmission[] = [];
    const executions = [first.execution, second.execution];
    const requestIds = ["request-1", "request-2"];
    const controller = createExpertChatController({
      createRequestId: () => requestIds.shift()!,
      send(submission) {
        submissions.push(submission);
        return executions.shift()!;
      },
    });

    const firstRun = controller.submit("question");
    first.completion.reject(new Error("offline"));
    await firstRun;
    const failed = controller.getSnapshot().messages[1]!;
    expect(failed.state).toBe("failed");

    const retry = controller.retry(failed.id);
    expect(submissions[1]).toEqual({
      requestId: "request-2",
      text: "question",
      parts: [{ type: "text", text: "question" }],
      kind: "retry",
      retryOf: "request-1",
    });
    second.completion.resolve({ text: "recovered" });
    await retry;
    expect(controller.getSnapshot().messages).toHaveLength(2);
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      requestId: "request-2",
      state: "complete",
      parts: [{ type: "text", text: "recovered" }],
    });
  });

  it("refuses empty, concurrent and non-failed retry requests", async () => {
    const fixture = executionFixture();
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      send: () => fixture.execution,
    });

    await expect(controller.submit(" ")).rejects.toMatchObject({
      code: "empty_message",
    });
    const pending = controller.submit("hello");
    await expect(controller.submit("again")).rejects.toEqual(
      expect.objectContaining<Partial<ExpertChatControllerError>>({ code: "busy" }),
    );
    fixture.completion.resolve({ text: "done" });
    await pending;
    await expect(
      controller.retry("request-1:assistant"),
    ).rejects.toMatchObject({ code: "message_not_retryable" });
  });

  it("changes presentation connection state without cancelling execution", async () => {
    const fixture = executionFixture();
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      send: () => fixture.execution,
    });
    const pending = controller.submit("hello");
    controller.setConnection("disconnected");
    expect(controller.getSnapshot()).toMatchObject({
      connection: "disconnected",
      pendingRequestId: "request-1",
    });
    fixture.completion.resolve({ text: "saved answer" });
    await pending;
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      state: "complete",
      parts: [{ type: "text", text: "saved answer" }],
    });
  });

  it("supports attachment-only input and definitive host-rich completion", async () => {
    const fixture = executionFixture();
    const send = vi.fn(() => fixture.execution);
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      send,
    });
    const attachment = {
      type: "attachment",
      kind: "image",
      url: "https://example.com/input.png",
      label: "Uploaded chart",
    } as const;
    const pending = controller.submit([attachment]);
    expect(send).toHaveBeenCalledWith({
      requestId: "request-1",
      text: "",
      parts: [attachment],
      kind: "send",
    });

    fixture.emit("partial answer");
    fixture.completion.resolve({
      parts: [
        { type: "text", text: "final answer" },
        { type: "host", kind: "purchase", payload: { productId: "report" } },
      ],
    });
    await pending;
    expect(controller.getSnapshot().messages[1]?.parts).toEqual([
      { type: "text", text: "final answer" },
      { type: "host", kind: "purchase", payload: { productId: "report" } },
    ]);
  });

  it("retains initial non-text parts for text-only completion", async () => {
    const fixture = executionFixture();
    const initialCard = {
      type: "card",
      title: "Prepared report",
      href: "/reports/1",
      actionLabel: "Open",
    } as const;
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      send: () => ({ ...fixture.execution, initialParts: [initialCard] }),
    });

    const pending = controller.submit("question");
    fixture.completion.resolve({ text: "final answer" });
    await pending;

    expect(controller.getSnapshot().messages[1]?.parts).toEqual([
      { type: "text", text: "final answer" },
      initialCard,
    ]);
  });

  it("uses definitive completion parts without duplicating initial parts", async () => {
    const fixture = executionFixture();
    const hostPart = {
      type: "host",
      kind: "report",
      payload: { reportId: "report-1" },
    } as const;
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      send: () => ({ ...fixture.execution, initialParts: [hostPart] }),
    });

    const pending = controller.submit("question");
    fixture.completion.resolve({
      parts: [{ type: "text", text: "final answer" }, hostPart],
    });
    await pending;

    expect(controller.getSnapshot().messages[1]?.parts).toEqual([
      { type: "text", text: "final answer" },
      hostPart,
    ]);
  });

  it("allows repeated failed retries and never exposes raw failures in state", async () => {
    const first = executionFixture();
    const second = executionFixture();
    const third = executionFixture();
    const attempts = [first.execution, second.execution, third.execution];
    const errors: unknown[] = [];
    const ids = ["request-1", "request-2", "request-3"];
    const controller = createExpertChatController({
      createRequestId: () => ids.shift()!,
      send: () => attempts.shift()!,
      onError: (error) => errors.push(error),
    });

    const firstAttempt = controller.submit("question");
    first.completion.reject(new Error("first private failure"));
    await firstAttempt;
    const assistantId = controller.getSnapshot().messages[1]!.id;

    const secondAttempt = controller.retry(assistantId);
    second.completion.reject(new Error("second private failure"));
    await secondAttempt;
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      requestId: "request-2",
      state: "failed",
    });
    expect(controller.getSnapshot().messages[1]).not.toHaveProperty("error");

    const thirdAttempt = controller.retry(assistantId);
    third.completion.resolve({ text: "recovered" });
    await thirdAttempt;
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      requestId: "request-3",
      state: "complete",
      parts: [{ type: "text", text: "recovered" }],
    });
    expect(errors).toHaveLength(2);
  });

  it("clears busy state when subscription setup throws", async () => {
    const raw = new Error("private transport detail");
    const onError = vi.fn();
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      onError,
      send: () => ({
        completed: Promise.resolve({ text: "late answer" }),
        subscribe: () => {
          throw raw;
        },
      }),
    });

    await controller.submit("question");
    expect(controller.getSnapshot().pendingRequestId).toBeNull();
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      state: "failed",
    });
    expect(controller.getSnapshot().messages[1]).not.toHaveProperty("error");
    expect(onError).toHaveBeenCalledWith(
      raw,
      expect.objectContaining({ requestId: "request-1" }),
    );
  });

  it("rejects a missing subscription cleanup without wedging state", async () => {
    const onError = vi.fn();
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      onError,
      send: () => ({
        completed: Promise.resolve({ text: "late answer" }),
        subscribe: () => undefined as unknown as () => void,
      }),
    });

    await expect(controller.submit("question")).resolves.toBeUndefined();
    expect(controller.getSnapshot()).toMatchObject({
      pendingRequestId: null,
      messages: [{ role: "user" }, { role: "assistant", state: "failed" }],
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Chat execution subscribe() must return a cleanup function.",
      }),
      expect.objectContaining({ requestId: "request-1" }),
    );
  });

  it("clears active state before reporting a throwing cleanup", async () => {
    const fixture = executionFixture();
    const cleanupError = new Error("private cleanup failure");
    let controller: ReturnType<typeof createExpertChatController>;
    const onError = vi.fn(() => {
      expect(controller.getSnapshot().pendingRequestId).toBeNull();
    });
    controller = createExpertChatController({
      createRequestId: () => "request-1",
      onError,
      send: () => ({
        completed: fixture.execution.completed,
        subscribe: () => () => {
          throw cleanupError;
        },
      }),
    });

    const pending = controller.submit("question");
    fixture.completion.resolve({ text: "final answer" });
    await expect(pending).resolves.toBeUndefined();
    expect(controller.getSnapshot()).toMatchObject({
      pendingRequestId: null,
      messages: [{ role: "user" }, { role: "assistant", state: "complete" }],
    });
    expect(onError).toHaveBeenCalledWith(
      cleanupError,
      expect.objectContaining({ requestId: "request-1" }),
    );
  });

  it("clears busy state when send throws synchronously", async () => {
    const raw = new Error("private send failure");
    const onError = vi.fn();
    const controller = createExpertChatController({
      createRequestId: () => "request-1",
      onError,
      send: () => {
        throw raw;
      },
    });

    await controller.submit("question");
    expect(controller.getSnapshot()).toMatchObject({
      pendingRequestId: null,
      messages: [{ role: "user" }, { role: "assistant", state: "failed" }],
    });
    expect(controller.getSnapshot().messages[1]).not.toHaveProperty("error");
    expect(onError).toHaveBeenCalledOnce();
  });

  it("notifies subscribers only while they remain subscribed", () => {
    const controller = createExpertChatController({
      send: () => executionFixture().execution,
    });
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);
    controller.setConnection("reconnecting");
    unsubscribe();
    controller.setConnection("connected");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
