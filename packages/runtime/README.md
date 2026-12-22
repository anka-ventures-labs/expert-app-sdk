# `@anka-ventures/expert-runtime`

An Atum-free text execution runtime for server applications.

```ts
import { createExpertRuntime, defineSkill } from "@anka-ventures/expert-runtime";

const runtime = createExpertRuntime({
  skills: [defineSkill({ id: "reflection" })],
  onUsage: async event => recordUsage(event),
});

const execution = runtime.run({
  skillId: "reflection",
  scope: {
    kind: "ordinary-private",
    appId: "my-app",
    accountId: authenticatedAccountId,
    conversationId,
  },
  signal,
  writer: () => createStreamingTextCall(),
});

const detach = execution.subscribe(event => sendDelta(event.delta));
const completed = await execution.completed;
detach();
await persist(completed.text);
```

`completed` resolves after the stream, optional verifier/one repair and every
awaited usage callback. Listener failures detach only that listener. Unsubscribing
does not cancel generation; caller cancellation travels through the supplied
AbortSignal.

Applications own authorization, prompts, model selection, persistence, tools,
retries, receipts and compensation. The runtime performs no database or network
operation by itself and never retries a turn or an effect.

## App capabilities and actions

`@anka-ventures/expert-runtime/actions` takes one registry of screens and
actions and makes the prompt, the model's tools, an executor and the buttons from
it. Each action is done at once, confirmed first, or handed over to the user.
`@anka-ventures/expert-runtime/server-truth` removes reply sentences that claim an
action or a purchase that no receipt proves.

```ts
import {
  createAppActionExecutor,
  defineAppCapabilities,
  renderAppCapabilitiesPrompt,
  toOpenAiTools,
} from "@anka-ventures/expert-runtime/actions";

const executor = createAppActionExecutor({ capabilities, origin, pendingStore });
const session = executor.forTurn(authenticatedTurn);
const prompt = renderAppCapabilitiesPrompt(session.view);
const tools = toOpenAiTools(session.tools);
```

The app supplies authorization, idempotent handlers and a durable store for
confirmations. Follow [App capabilities and actions](https://github.com/anka-ventures-labs/expert-app-sdk/blob/main/docs/app-capabilities.md).
`defineAppNavigationMap` and `renderAppNavigationPrompt` are unchanged.
