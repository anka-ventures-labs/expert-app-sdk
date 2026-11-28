import { describe, expect, it, vi } from "vitest";

import { createStarterApplication, InMemoryStarterStore } from "../src/index.js";
import { config, ndjson, webRequest } from "./helpers.js";

describe("starter application isolation", () => {
  it("isolates accounts that reuse conversation and request ids in one store", async () => {
    const store = new InMemoryStarterStore();
    const createTextCall = vi.fn(config().createTextCall);
    const app = createStarterApplication(config({
      store,
      web: {
        isEnabled: () => true,
        authenticate: (request) => ({
          accountId: request.headers.get("x-test-account") ?? "missing",
        }),
      },
      createTextCall,
    }));
    const requestFor = (accountId: string) => {
      const request = webRequest();
      request.headers.set("x-test-account", accountId);
      return request;
    };

    await ndjson(await app.webPost(requestFor("account-a")));
    await ndjson(await app.webPost(requestFor("account-b")));

    expect(createTextCall).toHaveBeenCalledTimes(2);
    expect(createTextCall.mock.calls.map(([input]) => input.scope.accountId)).toEqual([
      "account-a",
      "account-b",
    ]);
  });

  it("does not share store, listeners, usage, or authentication across instances", async () => {
    const usageA = vi.fn(async () => undefined);
    const usageB = vi.fn(async () => undefined);
    const authA = vi.fn(() => ({ accountId: "account-a" }));
    const authB = vi.fn(() => ({ accountId: "account-b" }));
    const callsA = vi.fn(config().createTextCall);
    const callsB = vi.fn(config().createTextCall);
    const storeA = new InMemoryStarterStore();
    const storeB = new InMemoryStarterStore();
    const appA = createStarterApplication(config({
      store: storeA,
      web: { isEnabled: () => true, authenticate: authA },
      createTextCall: callsA,
      onUsage: usageA,
    }));
    const appB = createStarterApplication(config({
      store: storeB,
      web: { isEnabled: () => true, authenticate: authB },
      createTextCall: callsB,
      onUsage: usageB,
    }));

    await ndjson(await appA.webPost(webRequest()));
    await ndjson(await appB.webPost(webRequest()));

    expect(authA).toHaveBeenCalledOnce();
    expect(authB).toHaveBeenCalledOnce();
    expect(callsA).toHaveBeenCalledOnce();
    expect(callsB).toHaveBeenCalledOnce();
    expect(usageA).toHaveBeenCalledOnce();
    expect(usageB).toHaveBeenCalledOnce();
    expect(callsA.mock.calls[0]![0].scope.accountId).toBe("account-a");
    expect(callsB.mock.calls[0]![0].scope.accountId).toBe("account-b");
    expect(await storeA.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-b",
      conversationId: "conversation-a",
    })).toEqual([]);
    expect(await storeB.loadConversation({
      kind: "ordinary-private",
      appId: "starter-test",
      accountId: "account-a",
      conversationId: "conversation-a",
    })).toEqual([]);
  });
});
