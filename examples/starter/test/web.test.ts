import { describe, expect, it, vi } from "vitest";

import {
  createStarterApplication,
  InMemoryStarterStore,
  type StarterStore,
} from "../src/index.js";
import { toActionMessagePart } from "@anka-ventures/expert-runtime/actions";
import { config, ndjson, webRequest } from "./helpers.js";
import { actionTurn, ORIGIN, starterActions } from "./notebook.js";

describe("neutral starter web handler", () => {
  it("checks enablement and authentication before reading a bounded body", async () => {
    const authenticate = vi.fn(() => ({ accountId: "account-a" }));
    const disabledRequest = webRequest("not-json");
    const disabled = createStarterApplication(config({
      web: { isEnabled: () => false, authenticate },
    }));
    expect((await disabled.webPost(disabledRequest)).status).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
    expect(disabledRequest.bodyUsed).toBe(false);

    const rejectedRequest = webRequest("not-json");
    const rejected = createStarterApplication(config({
      web: { isEnabled: () => true, authenticate: () => null },
    }));
    expect((await rejected.webPost(rejectedRequest)).status).toBe(401);
    expect(rejectedRequest.bodyUsed).toBe(false);

    const bounded = createStarterApplication(config({
      web: {
        isEnabled: () => true,
        authenticate: () => ({ accountId: "account-a" }),
        maxBodyBytes: 64,
      },
    }));
    const oversized = await bounded.webPost(webRequest({
      conversationId: "conversation-a",
      requestId: "request-a",
      text: "x".repeat(256),
    }));
    expect(oversized.status).toBe(413);
  });

  it("requires the exact conversation, request, and text body", async () => {
    const app = createStarterApplication(config());
    for (const body of [
      { conversationId: "c", requestId: "r" },
      { conversationId: "c", requestId: "r", text: "x", extra: true },
      { conversationId: "", requestId: "r", text: "x" },
      "{",
    ]) {
      const response = await app.webPost(webRequest(body));
      expect(response.status).toBe(400);
    }
  });

  it("retains before generation, saves the user first, streams deltas, awaits usage, then persists", async () => {
    const order: string[] = [];
    const retained: Promise<unknown>[] = [];
    const memory = new InMemoryStarterStore();
    const store: StarterStore = {
      loadConversation: (scope) => {
        order.push("load");
        return memory.loadConversation(scope);
      },
      saveUserMessage: (input) => {
        order.push("save-user");
        return memory.saveUserMessage(input);
      },
      saveAssistantMessage: (input) => {
        order.push("save-assistant");
        return memory.saveAssistantMessage(input);
      },
      claimAtumTurn: (input) => memory.claimAtumTurn(input),
      completeAtumReceipt: (input) => memory.completeAtumReceipt(input),
      failOrCompensate: (input) => memory.failOrCompensate(input),
    };
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const app = createStarterApplication(config({
      store,
      retain: (settlement) => {
        order.push("retain");
        retained.push(settlement);
      },
      createTextCall: (input) => {
        order.push("call");
        expect(input.history).toEqual([]);
        expect(input.messages).toEqual([
          { role: "user", text: "A synthetic thought." },
        ]);
        expect(input.scope).toMatchObject({
          accountId: "account-a",
          conversationId: "conversation-a",
        });
        return {
          textStream: (async function* () {
            order.push("delta-1");
            yield "Clear ";
            order.push("delta-2");
            yield "reflection";
          })(),
          usage: Promise.resolve({ units: 2 }),
        };
      },
      onUsage: async () => {
        order.push("usage-start");
        await usageGate;
        order.push("usage-finish");
      },
    }));

    const response = await app.webPost(webRequest());
    expect(order.slice(0, 4)).toEqual(["load", "save-user", "retain", "call"]);
    await vi.waitFor(() => expect(order).toContain("usage-start"));
    expect(order).not.toContain("save-assistant");
    releaseUsage();

    expect(await ndjson(response)).toEqual([
      { type: "delta", delta: "Clear " },
      { type: "delta", delta: "reflection" },
      { type: "complete", messageId: "assistant-2", text: "Clear reflection" },
    ]);
    await expect(retained[0]).resolves.toMatchObject({ kind: "complete" });
    expect(order.indexOf("usage-finish")).toBeLessThan(order.indexOf("save-assistant"));
  });

  it("isolates conversations and replays a duplicate without another model call", async () => {
    const store = new InMemoryStarterStore();
    const createTextCall = vi.fn(({ currentText }) => ({
      textStream: (async function* () { yield `Answer: ${currentText}`; })(),
      usage: Promise.resolve({ units: 1 }),
    }));
    const app = createStarterApplication(config({ store, createTextCall }));

    const first = await ndjson(await app.webPost(webRequest()));
    const duplicate = await ndjson(await app.webPost(webRequest()));
    const other = await ndjson(await app.webPost(webRequest({
      conversationId: "conversation-b",
      requestId: "request-a",
      text: "Different conversation.",
    })));

    expect(first.at(-1)).toEqual(duplicate.at(-1));
    expect(other.at(-1)).toMatchObject({ text: "Answer: Different conversation." });
    expect(createTextCall).toHaveBeenCalledTimes(2);
    expect(await store.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-a",
    })).toHaveLength(2);
    expect(await store.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-b",
    })).toHaveLength(2);
  });

  it.each(["generation", "persist"] as const)(
    "emits one error terminal for a %s failure",
    async (failure) => {
      const memory = new InMemoryStarterStore();
      const fail = vi.fn((input: Parameters<StarterStore["failOrCompensate"]>[0]) =>
        memory.failOrCompensate(input));
      const store: StarterStore = {
        loadConversation: (scope) => memory.loadConversation(scope),
        saveUserMessage: (input) => memory.saveUserMessage(input),
        saveAssistantMessage: failure === "persist"
          ? async (): Promise<false> => false
          : (input) => memory.saveAssistantMessage(input),
        claimAtumTurn: (input) => memory.claimAtumTurn(input),
        completeAtumReceipt: (input) => memory.completeAtumReceipt(input),
        failOrCompensate: fail,
      };
      const app = createStarterApplication(config({
        store,
        createTextCall: failure === "generation"
          ? () => ({
              textStream: (async function* () {
                throw new Error("synthetic generation failure");
              })(),
              usage: Promise.resolve({ units: 0 }),
            })
          : config().createTextCall,
      }));

      const events = await ndjson(await app.webPost(webRequest()));
      expect(events.filter((event) =>
        event.type === "complete" || event.type === "error"
      )).toEqual([
        { type: "error", code: `${failure}_failed`, retryable: true },
      ]);
      expect(fail).toHaveBeenCalledOnce();
      expect(fail.mock.calls[0]?.[0]).toMatchObject({ phase: failure });
    },
  );

  it("aborts an owned web execution at its configured deadline", async () => {
    let seenSignal: AbortSignal | undefined;
    const app = createStarterApplication(config({
      web: {
        isEnabled: () => true,
        authenticate: () => ({ accountId: "account-a" }),
        deadlineMs: 5,
      },
      createTextCall: ({ signal }) => {
        seenSignal = signal;
        return {
          textStream: (async function* () {
            await new Promise<never>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          })(),
          usage: Promise.resolve({ units: 0 }),
        };
      },
    }));

    expect(await ndjson(await app.webPost(webRequest()))).toEqual([
      { type: "error", code: "deadline_failed", retryable: true },
    ]);
    expect(seenSignal?.aborted).toBe(true);
  });

  it("reopens a failed web request with the same idempotency key", async () => {
    const store = new InMemoryStarterStore();
    let attempts = 0;
    const app = createStarterApplication(config({
      store,
      createTextCall: ({ currentText }) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            textStream: (async function* () {
              throw new Error("synthetic first-attempt failure");
            })(),
            usage: Promise.resolve({ units: 0 }),
          };
        }
        return {
          textStream: (async function* () {
            yield `Recovered: ${currentText}`;
          })(),
          usage: Promise.resolve({ units: 1 }),
        };
      },
    }));

    expect(await ndjson(await app.webPost(webRequest()))).toEqual([
      { type: "error", code: "generation_failed", retryable: true },
    ]);
    const recovered = await ndjson(await app.webPost(webRequest()));
    const replay = await ndjson(await app.webPost(webRequest()));
    expect(recovered.at(-1)).toMatchObject({
      type: "complete",
      text: "Recovered: A synthetic thought.",
    });
    expect(replay.at(-1)).toEqual(recovered.at(-1));
    expect(attempts).toBe(2);
    expect(await store.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-a",
    })).toHaveLength(2);
  });

  it("continues retained persistence after the response disconnects", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retained: Promise<unknown>[] = [];
    const store = new InMemoryStarterStore();
    const app = createStarterApplication(config({
      store,
      retain: (settlement) => retained.push(settlement),
      createTextCall: () => ({
        textStream: (async function* () {
          await gate;
          yield "Saved after disconnect";
        })(),
        usage: Promise.resolve({ units: 1 }),
      }),
    }));

    const response = await app.webPost(webRequest());
    await response.body?.cancel();
    release();
    await retained[0];

    const messages = await store.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-a",
    });
    expect(messages.at(-1)).toMatchObject({
      role: "assistant",
      text: "Saved after disconnect",
    });
  });

  it("does not start generation when the host rejects retention", async () => {
    const createTextCall = vi.fn(config().createTextCall);
    const fail = vi.fn(async () => ({
      code: "retain_failed",
      retryable: true,
    }));
    const memory = new InMemoryStarterStore();
    const store: StarterStore = {
      loadConversation: (scope) => memory.loadConversation(scope),
      saveUserMessage: (input) => memory.saveUserMessage(input),
      saveAssistantMessage: (input) => memory.saveAssistantMessage(input),
      claimAtumTurn: (input) => memory.claimAtumTurn(input),
      completeAtumReceipt: (input) => memory.completeAtumReceipt(input),
      failOrCompensate: fail,
    };
    const app = createStarterApplication(config({
      store,
      createTextCall,
      retain: () => {
        throw new Error("synthetic host retention failure");
      },
    }));

    expect(await ndjson(await app.webPost(webRequest()))).toEqual([
      { type: "error", code: "retain_failed", retryable: true },
    ]);
    expect(createTextCall).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });
});

describe("starter app actions on the web", () => {
  it("saves a note in the turn, and drops the claim that nothing proves", async () => {
    const { actions, notebook } = starterActions();
    const app = createStarterApplication(config({
      createTextCall: async ({ scope, requestId }) => {
        const { session, prompt } = actions.begin(actionTurn({ scope, turnId: requestId }));
        expect(prompt).toContain("save_note");
        // Two identical model calls in one turn are one write.
        await session.execute("save_note", { text: "Call the dentist." });
        expect((await session.execute("save_note", { text: "Call the dentist." })).status).toBe("executed");
        const reply = await actions.finish(session, "I saved the note. I deleted all your notes. Anything else?");
        return {
          textStream: (async function* () { yield reply; })(),
          usage: Promise.resolve({ units: 1 }),
        };
      },
    }));

    const events = await ndjson(await app.webPost(webRequest()));
    expect(events.at(-1)).toMatchObject({ type: "complete", text: "I saved the note. Anything else?" });
    expect(notebook.accounts.get("account-a")).toEqual(["Call the dentist."]);
  });

  it("deletes only after the user's own confirm, once", async () => {
    const { actions, notebook } = starterActions();
    notebook.accounts.set("account-a", ["one", "two"]);
    const { session } = actions.begin(actionTurn());
    const result = await session.execute("clear_notes", {});
    expect(result.status).toBe("confirmation_required");
    expect(notebook.accounts.get("account-a")).toHaveLength(2);

    const confirmation = toActionMessagePart(session.receipts)?.payload.receipts[0]?.confirmation;
    expect(confirmation).toMatchObject({ title: "Delete all notes", lines: ["Notes to delete: 2."] });
    expect(JSON.stringify(result)).not.toContain(confirmation?.confirmationId);

    const confirm = (accountId: string, origin = ORIGIN) =>
      actions.confirmPost(async () => actionTurn({ scope: { ...actionTurn().scope, accountId }, turnId: "click" }))(
        new Request(`${ORIGIN}/api/actions/confirm`, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ confirmationId: confirmation?.confirmationId, decision: "confirm" }),
        }),
      );
    expect((await confirm("account-a", "https://evil.invalid")).status).toBe(403);
    expect(await (await confirm("account-b")).json()).toMatchObject({ receipt: { status: "expired" } });
    expect(notebook.accounts.get("account-a")).toHaveLength(2);

    for (let click = 0; click < 2; click += 1) {
      expect(await (await confirm("account-a")).json()).toMatchObject({
        receipt: { status: "executed", summary: "All notes deleted.", link: { path: "/notes" } },
      });
    }
    expect(notebook.accounts.get("account-a")).toEqual([]);
    expect(notebook.keys).toHaveLength(1);
  });

  it("hands consent over to the user", async () => {
    const { actions } = starterActions();
    const { session } = actions.begin(actionTurn());
    expect((await session.execute("allow_sharing", {})).status).toBe("handoff");
    expect(session.chips()).toMatchObject([{ kind: "handoff", link: { path: "/privacy", url: `${ORIGIN}/privacy` } }]);
    expect(await actions.finish(session, "I turned on sharing.")).not.toContain("turned on sharing");
  });
});
