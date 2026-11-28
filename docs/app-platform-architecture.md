# Expert App SDK architecture

The SDK provides small TypeScript packages for running text turns, adapting
transports, and coordinating host-owned operations.

## Package boundaries

| Package | SDK responsibility | Host responsibility |
| --- | --- | --- |
| Runtime | Execute static skills, stream text, run bounded verification and repair, await usage handling | Authorize scope, construct context, call model providers, persist replies |
| Atum | Validate private text turns, stream protocol events, detach disconnected readers, classify settlement | Authenticate transport, resolve subjects, enforce consent, retain work, own claims and receipts |
| Commerce | Coordinate entitlement claims, execution, settlement, and compensation through typed results | Define pricing and entitlements, implement atomic persistence, reconcile uncertain operations |
| Workflows | Execute a fixed sequence of stages and replay committed checkpoints | Supply artifact storage, queues, leases, and publication |
| Telegram and Zalo | Format and plan delivery, classify receipts, and resume delivery from a matching accepted prefix | Select recipients, own credentials, and supply transport calls |
| React | Manage transcript, streaming and retry state and render accessible chat components | Own authentication, branding, persistence, and product-specific actions |

The Atum adapter declares the runtime and the protocol as peers. React declares
React as a peer. The runtime, commerce, workflows, Telegram and Zalo packages
have no runtime dependencies. The release verifier installs packed packages in
fresh consumer directories and checks that the core imports without Atum and
React imports without the core.

## Replay and uncertainty

An authorized host provides the scope and idempotency keys. A saved reply can
be replayed after a disconnect or an uncertain completion receipt. An uncertain
persistence, delivery or financial outcome requires authoritative
reconciliation before the host attempts the same side effect again. A committed
workflow checkpoint can resume from stored output.

The [starter](../examples/starter/README.md) demonstrates the web and Atum
boundaries. The [composition example](../examples/platform/README.md) combines
commerce and durable workflows using synthetic host ports.
