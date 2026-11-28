import type { StarterApplicationConfig } from "../src/index.js";
import { InMemoryStarterStore } from "../src/index.js";

export interface TestUsage {
  readonly units: number;
}

export function config(
  overrides: Partial<StarterApplicationConfig<TestUsage>> = {},
): StarterApplicationConfig<TestUsage> {
  return {
    appId: "starter-test",
    store: new InMemoryStarterStore(),
    web: {
      isEnabled: () => true,
      authenticate: () => ({ accountId: "account-a" }),
    },
    atum: {
      isEnabled: () => true,
      authenticateTransport: () => true,
      resolveSubject: () => ({ accountId: "account-a" }),
    },
    createTextCall: ({ currentText }) => ({
      textStream: (async function* () {
        yield `Reflected: ${currentText}`;
      })(),
      usage: Promise.resolve({ units: 1 }),
    }),
    onUsage: async () => undefined,
    retain: () => undefined,
    ...overrides,
  };
}

export function webRequest(
  body: unknown = {
    conversationId: "conversation-a",
    requestId: "request-a",
    text: "A synthetic thought.",
  },
): Request {
  return new Request("https://starter.invalid/api/chat", {
    method: "POST",
    headers: {
      authorization: "Bearer synthetic",
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export function atumRequest(
  body: unknown = atumTurn(),
  version = "0",
): Request {
  return new Request("https://starter.invalid/api/atum/turn", {
    method: "POST",
    headers: {
      authorization: "Bearer synthetic",
      "atum-protocol-version": version,
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export function atumTurn(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile: "atum.turn-memory/1",
    turn_id: "11111111-1111-4111-8111-111111111111",
    conversation_id: "22222222-2222-4222-8222-222222222222",
    subject: {
      subject_id: "ps_synthetic_subject",
      installation_id: "33333333-3333-4333-8333-333333333333",
      locale: "en-US",
      display_name: "Synthetic User",
    },
    message: { text: "Reflect on this.", attachments: [] },
    context: {
      channel: "atum",
      client: "web",
      capabilities: { version: 1, enabled: ["response.streaming"] },
      memory: {
        state: "not_supplied",
        context_id: "44444444-4444-4444-8444-444444444444",
        entries: [],
      },
      handoff: null,
    },
    ...overrides,
  };
}

export async function ndjson(response: Response): Promise<Array<Record<string, unknown>>> {
  return (await response.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function sse(response: Response): Promise<Array<{
  readonly event: string;
  readonly data: Record<string, unknown>;
}>> {
  return (await response.text())
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const lines = frame.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
      if (event === undefined || data === undefined) {
        throw new Error(`Invalid synthetic SSE frame: ${frame}`);
      }
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}
