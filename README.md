# Expert App SDK

Build a TypeScript specialist for the Atum ecosystem. Stream answers from
your chosen model, enforce app consent, and use grant-scoped shared memory.
Use the text runtime on its own or add packages for chat UI, durable workflows
and commerce.

**0.1 is an early release. APIs may change in breaking ways.**

## Install

Use Node.js 20.9 or newer and an ESM project. Install the core runtime from npm.

```sh
npm install @anka-ventures/expert-runtime
```

For an Atum integration, also install the adapter.

```sh
npm install @anka-ventures/expert-atum
```

## Run a text turn

Save this as `demo.mjs` and run `node demo.mjs`. It uses a local stream so you
can try it without model credentials.

```js
import { createExpertRuntime, defineSkill } from "@anka-ventures/expert-runtime";

const runtime = createExpertRuntime({
  skills: [defineSkill({ id: "answer" })],
  onUsage: async ({ usage }) => {
    console.log("Usage", usage);
  },
});

const turn = runtime.run({
  skillId: "answer",
  scope: {
    kind: "ordinary-private",
    appId: "demo",
    accountId: "demo-account",
    conversationId: "demo-conversation",
  },
  writer: () => ({
    textStream: (async function* () {
      yield "Hello from ";
      yield "your expert app.";
    })(),
    usage: Promise.resolve({ calls: 1 }),
  }),
});

const { text } = await turn.completed;
console.log(text);
```

In your server, build the scope after authentication and authorization. Pass
your model's stream and usage promise to the writer. Subscribe to deltas for
live output, and persist the final text after `completed` resolves.

## Connect to Atum

For private bot messages, rich cards, composer chips, panel launches and native
intake, see the [Atum app integration guide](docs/atum-app-integration.md) and
the [Bot API client](packages/atum/README.md#private-bot-api-conversations-unreleased).

Mount `createAtumPrivateTurnRoute` as a POST handler and register the endpoint
with your Atum installation. Provide callbacks that authenticate the Atum
transport, map its subject to an authorized application account, claim or
replay the turn, and retain settlement after the response disconnects. The
adapter parses ordinary-private text turns and streams Atum events over SSE.
Compose the app-purpose guard from [expert-consent](packages/consent/README.md)
at admission. Use [expert-memory](packages/memory/README.md) for consent-fenced
local notes and attributed, turn-scoped shared memory. Atum owns cross-app
grants and introductions. Your application owns the notice, storage, model
calls and retry decisions.

The [starter example](examples/starter/README.md) shows a web handler and an
Atum handler that share one runtime. It includes a local test harness with a
synthetic model stream.

The [consent and memory example](examples/atum-memory/README.md) combines
runtime, Atum, consent and memory using synthetic ports.
[Building a full expert app](docs/building-a-full-expert-app.md) walks through
the specialist, companion web chat and durable reports.

## Packages

| Package | Use it for |
| --- | --- |
| [`@anka-ventures/expert-runtime`](packages/runtime/README.md) | Static skills, streaming text, optional verification and one repair, and awaited usage handling |
| [`@anka-ventures/expert-atum`](packages/atum/README.md) | Atum private text turns, SSE, and saved-reply replay |
| [`@anka-ventures/expert-consent`](packages/consent/README.md) | Versioned app notices, atomic consent receipts, and turn and delayed-effect guards |
| [`@anka-ventures/expert-memory`](packages/memory/README.md) | Consent-fenced local notes, attributed Atum memory and deliberate promotion |
| [`@anka-ventures/expert-react`](packages/react/README.md) | Headless chat state and themeable components for React 18 and 19 |
| [`@anka-ventures/expert-workflows`](packages/workflows/README.md) | Finite artifact stages, durable checkpoints, and replay |
| [`@anka-ventures/expert-commerce`](packages/commerce/README.md) | Host-owned entitlement, settlement, compensation, and reconciliation |
| [`@anka-ventures/expert-telegram`](packages/telegram/README.md) | **Deprecated.** Telegram reply formatting, delivery plans, and receipt classification. No further releases |
| [`@anka-ventures/expert-zalo`](packages/zalo/README.md) | **Deprecated.** Zalo reply formatting, delivery plans, and receipt classification. No further releases |

The Telegram and Zalo packages are deprecated: the SDK is aimed at apps built for
the Atum ecosystem, which reach people through Atum rather than a chat channel.
Version 0.1.0 stays installable but gets no new releases.

The public Atum Bot API wire contract, `@atum-platform/app-protocol`, is
released from [`release/app-protocol`](docs/releasing-app-protocol.md).

See the [architecture](docs/app-platform-architecture.md) for package and host
responsibilities and [CONTRIBUTING.md](CONTRIBUTING.md) for source verification.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
