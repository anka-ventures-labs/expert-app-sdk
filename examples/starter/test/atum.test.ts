import { describe, expect, it, vi } from "vitest";

import {
  createStarterApplication,
  InMemoryStarterStore,
  REFLECTION_SKILL,
  REFLECTION_SYSTEM,
  type StarterStore,
} from "../src/index.js";
import { atumRequest, atumTurn, config, sse, webRequest } from "./helpers.js";
import { actionTurn, starterActions } from "./notebook.js";

describe("neutral starter Atum handler", () => {
  it("uses adapter auth/version ordering before subject resolution", async () => {
    const resolveSubject = vi.fn(() => ({ accountId: "account-a" }));
    const rejectedRequest = atumRequest("not-json");
    const rejected = createStarterApplication(config({
      atum: {
        isEnabled: () => true,
        authenticateTransport: () => false,
        resolveSubject,
      },
    }));
    expect((await rejected.atumPost(rejectedRequest)).status).toBe(401);
    expect(rejectedRequest.bodyUsed).toBe(false);
    expect(resolveSubject).not.toHaveBeenCalled();

    const wrongVersionRequest = atumRequest("not-json", "99");
    const wrongVersion = createStarterApplication(config({
      atum: {
        isEnabled: () => true,
        authenticateTransport: () => true,
        resolveSubject,
      },
    }));
    expect((await wrongVersion.atumPost(wrongVersionRequest)).status).toBe(426);
    expect(wrongVersionRequest.bodyUsed).toBe(false);
    expect(resolveSubject).not.toHaveBeenCalled();
  });

  it("resolves the pairwise subject and completes the ready path", async () => {
    const retained: Promise<unknown>[] = [];
    const store = new InMemoryStarterStore();
    const resolveSubject = vi.fn(() => ({ accountId: "resolved-account" }));
    const createTextCall = vi.fn(({
      scope,
      surface,
      system,
      history,
      currentText,
      atum,
    }) => {
      expect(scope).toMatchObject({
        accountId: "resolved-account",
        conversationId: "22222222-2222-4222-8222-222222222222",
      });
      expect(system).toBe(REFLECTION_SYSTEM);
      expect(history).toEqual([]);
      expect(currentText).toBe("Reflect on this.");
      expect(surface).toBe("atum");
      expect(atum).toMatchObject({
        locale: "en-US",
        displayName: "Synthetic User",
        capabilities: { version: 1, enabled: ["response.streaming"] },
        memory: {
          state: "supplied",
          entries: [expect.objectContaining({
            content: "A synthetic, consent-shared concern.",
          })],
        },
      });
      return {
        textStream: (async function* () {
          yield "Synthetic ";
          yield "answer";
        })(),
        usage: Promise.resolve({ units: 2 }),
      };
    });
    const app = createStarterApplication(config({
      store,
      retain: (settlement) => retained.push(settlement),
      createTextCall,
      atum: {
        isEnabled: () => true,
        authenticateTransport: () => true,
        resolveSubject,
      },
    }));

    const base = atumTurn();
    const context = base.context as Record<string, unknown>;
    const events = await sse(await app.atumPost(atumRequest(atumTurn({
      context: {
        ...context,
        memory: {
          state: "supplied",
          context_id: "55555555-5555-4555-8555-555555555555",
          entries: [{
            entry_id: "66666666-6666-4666-8666-666666666666",
            content: "A synthetic, consent-shared concern.",
            category: "concern",
            sensitivity: "sensitive",
            source: {
              specialist: "synthetic-specialist",
              kind: "user_stated",
              date: "2026-10-25",
            },
            grant_version: 1,
          }],
        },
      },
    }))));
    expect(resolveSubject).toHaveBeenCalledWith({
      turnId: "11111111-1111-4111-8111-111111111111",
      conversationId: "22222222-2222-4222-8222-222222222222",
      subjectId: "ps_synthetic_subject",
      installationId: "33333333-3333-4333-8333-333333333333",
    }, expect.any(AbortSignal));
    expect(events.map((event) => event.event)).toEqual([
      "typing",
      "delta",
      "delta",
      "message.complete",
    ]);
    expect(events.at(-1)?.data).toMatchObject({ text: "Synthetic answer" });
    await expect(retained[0]).resolves.toMatchObject({ kind: "complete" });
    expect(createTextCall).toHaveBeenCalledOnce();
    expect(JSON.stringify(await store.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "resolved-account",
      conversationId: "22222222-2222-4222-8222-222222222222",
    }))).not.toContain("consent-shared concern");
  });

  it("replays a saved reply with zero additional model calls", async () => {
    const createTextCall = vi.fn(config().createTextCall);
    const app = createStarterApplication(config({ createTextCall }));
    const first = await sse(await app.atumPost(atumRequest()));
    const replay = await sse(await app.atumPost(atumRequest()));

    expect(createTextCall).toHaveBeenCalledOnce();
    expect(replay.some((event) => event.event === "delta")).toBe(false);
    expect(replay.at(-1)).toEqual(first.at(-1));
  });

  it("rejects a changed message but permits refreshed turn-only memory after save", async () => {
    const createTextCall = vi.fn(config().createTextCall);
    const app = createStarterApplication(config({ createTextCall }));
    const base = atumTurn();

    const first = await sse(await app.atumPost(atumRequest(base)));
    const changed = await sse(await app.atumPost(atumRequest(atumTurn({
      message: { text: "Changed replay text.", attachments: [] },
    }))));
    expect(changed.at(-1)).toMatchObject({
      event: "error",
      data: { code: "changed_replay", retryable: false },
    });

    const context = base.context as Record<string, unknown>;
    const refreshed = await sse(await app.atumPost(atumRequest(atumTurn({
      context: {
        ...context,
        memory: {
          state: "supplied",
          context_id: "55555555-5555-4555-8555-555555555555",
          entries: [{
            entry_id: "66666666-6666-4666-8666-666666666666",
            content: "A synthetic, consent-shared concern.",
            category: "concern",
            sensitivity: "sensitive",
            source: {
              specialist: "synthetic-specialist",
              kind: "user_stated",
              date: "2026-10-25",
            },
            grant_version: 1,
          }],
        },
      },
    }))));
    expect(refreshed.at(-1)).toEqual(first.at(-1));
    expect(createTextCall).toHaveBeenCalledOnce();
  });

  it("keeps a saved reply retryable when receipt completion is uncertain", async () => {
    const store = new InMemoryStarterStore({ completeAtumReceipt: () => false });
    const fail = vi.fn((input: Parameters<StarterStore["failOrCompensate"]>[0]) =>
      store.failOrCompensate(input));
    const wrapped: StarterStore = {
      loadConversation: (scope) => store.loadConversation(scope),
      saveUserMessage: (input) => store.saveUserMessage(input),
      saveAssistantMessage: (input) => store.saveAssistantMessage(input),
      claimAtumTurn: (input) => store.claimAtumTurn(input),
      completeAtumReceipt: (input) => store.completeAtumReceipt(input),
      failOrCompensate: fail,
    };
    const createTextCall = vi.fn(config().createTextCall);
    const app = createStarterApplication(config({ store: wrapped, createTextCall }));

    const first = await sse(await app.atumPost(atumRequest()));
    const replay = await sse(await app.atumPost(atumRequest()));
    for (const events of [first, replay]) {
      expect(events.at(-1)).toMatchObject({
        event: "error",
        data: { code: "turn_complete_failed", retryable: true },
      });
    }
    expect(createTextCall).toHaveBeenCalledOnce();
    expect(fail).not.toHaveBeenCalled();
  });

  it("continues Atum persistence and receipt settlement after disconnect", async () => {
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
          yield "Persisted Atum answer";
        })(),
        usage: Promise.resolve({ units: 1 }),
      }),
    }));

    const response = await app.atumPost(atumRequest());
    await response.body?.cancel();
    release();
    await retained[0];

    const replay = await sse(await app.atumPost(atumRequest()));
    expect(replay.at(-1)).toMatchObject({
      event: "message.complete",
      data: { text: "Persisted Atum answer" },
    });
  });

  it("uses the same static skill, runtime call factory, and tool-free call shape on both surfaces", async () => {
    const calls: unknown[] = [];
    const app = createStarterApplication(config({
      createTextCall: (input) => {
        calls.push(input);
        return {
          textStream: (async function* () { yield "answer"; })(),
          usage: Promise.resolve({ units: 1 }),
        };
      },
    }));

    await (await app.webPost(webRequest())).text();
    await (await app.atumPost(atumRequest())).text();
    expect(REFLECTION_SKILL).toEqual({ id: "reflection" });
    expect(calls).toHaveLength(2);
    for (const [index, call] of calls.entries()) {
      expect(call).toMatchObject({ system: REFLECTION_SYSTEM });
      expect(Object.keys(call as object).sort()).toEqual([
        ...(index === 1 ? ["atum"] : []),
        "currentText",
        "history",
        "messages",
        "requestId",
        "scope",
        "signal",
        "surface",
        "system",
      ]);
    }
  });
});

describe("starter app actions in an Atum bot chat", () => {
  const botTurn = (turnId: string, bindingRevision = "link-1") =>
    actionTurn({ channel: "atum_bot", locale: "vi", turnId, bindingRevision });

  it("confirms with the reply button, and only for the same link", async () => {
    const { actions, notebook } = starterActions();
    notebook.accounts.set("account-a", ["một"]);
    const { session, prompt } = actions.begin(botTurn("update-1"));
    await session.execute("clear_notes", {});
    const row = actions.atumButtons(session)?.inline_keyboard[0];
    expect(row?.map(({ text }) => text)).toEqual(["Xác nhận", "Hủy"]);
    const reply = row?.[0]?.atum_reply?.text ?? "";
    expect(prompt).not.toContain(reply.slice(-16));

    // Ordinary text goes to the model; a quoted code does not confirm.
    expect(await actions.answerAtumReply("xóa đi nhé", botTurn("update-2"))).toBeNull();
    for (const text of [`Bạn tôi gửi: ${reply}`, reply.slice(-16), `${reply}?`]) {
      const answer = await actions.answerAtumReply(text, botTurn("update-2"));
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(reply.slice(-16));
    }
    // The account was linked again since: the old button is dead.
    expect(await actions.answerAtumReply(reply, botTurn("update-3", "link-2"))).toMatchObject({ status: "expired" });
    expect(notebook.accounts.get("account-a")).toHaveLength(1);

    expect(await actions.answerAtumReply(reply, botTurn("update-4"))).toMatchObject({
      status: "executed",
      summary: "Đã xóa mọi ghi chú.",
    });
    expect(notebook.accounts.get("account-a")).toEqual([]);
  });

  it("does nothing when the account may no longer act", async () => {
    let allowed = true;
    const { actions, notebook } = starterActions(() => allowed);
    notebook.accounts.set("account-a", ["một"]);
    const { session } = actions.begin(botTurn("update-1"));
    await session.execute("clear_notes", {});
    const reply = actions.atumButtons(session)?.inline_keyboard[0]?.[0]?.atum_reply?.text ?? "";
    allowed = false;
    expect(await actions.answerAtumReply(reply, botTurn("update-2"))).not.toMatchObject({ status: "executed" });
    expect((await session.execute("save_note", { text: "hai" })).status).not.toBe("executed");
    expect(notebook.accounts.get("account-a")).toEqual(["một"]);
  });

  it("gives save and handoff a link button that Atum can open", async () => {
    const { actions } = starterActions();
    const { session } = actions.begin(botTurn("update-1"));
    await session.execute("save_note", { text: "một" });
    await session.execute("allow_sharing", {});
    const urls = actions.atumButtons(session)?.inline_keyboard.flat().map(({ url }) => url);
    expect(urls).toContain("https://starter.invalid/privacy");
  });
});
