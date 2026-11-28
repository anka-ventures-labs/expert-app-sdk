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

