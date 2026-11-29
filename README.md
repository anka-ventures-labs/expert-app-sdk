# Expert App SDK

Build a TypeScript application that streams answers from your chosen AI model
and can serve as a specialist in Atum. Use the text runtime on its own or add
packages for chat UI, channels, durable workflows and commerce.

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

Mount `createAtumPrivateTurnRoute` as a POST handler and register the endpoint
with your Atum installation. Provide callbacks that authenticate the Atum
transport, map its subject to an authorized application account, claim or
replay the turn, and retain settlement after the response disconnects. The
adapter parses ordinary-private text turns and streams Atum events over SSE.
Your application owns consent, storage, model calls, and retry decisions.

The [starter example](examples/starter/README.md) shows a web handler and an
Atum handler that share one runtime. It includes a local test harness with a
synthetic model stream.

[Building a full expert app](docs/building-a-full-expert-app.md) walks through a
Vietnamese expert chat app with web, Telegram, Zalo, paid reports, and consent.

## Packages

| Package | Use it for |
| --- | --- |
| [`@anka-ventures/expert-runtime`](packages/runtime/README.md) | Static skills, streaming text, optional verification and one repair, and awaited usage handling |
| [`@anka-ventures/expert-atum`](packages/atum/README.md) | Atum private text turns, SSE, and saved-reply replay |
| [`@anka-ventures/expert-react`](packages/react/README.md) | Headless chat state and themeable components for React 18 and 19 |
| [`@anka-ventures/expert-workflows`](packages/workflows/README.md) | Finite artifact stages, durable checkpoints, and replay |
| [`@anka-ventures/expert-commerce`](packages/commerce/README.md) | Host-owned entitlement, settlement, compensation, and reconciliation |
| [`@anka-ventures/expert-telegram`](packages/telegram/README.md) | Telegram reply formatting, delivery plans, and receipt classification |
| [`@anka-ventures/expert-zalo`](packages/zalo/README.md) | Zalo reply formatting, delivery plans, and receipt classification |

See the [architecture](docs/app-platform-architecture.md) for package and host
responsibilities and [CONTRIBUTING.md](CONTRIBUTING.md) for source verification.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
