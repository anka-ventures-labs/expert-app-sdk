# Expert App SDK architecture

The SDK provides composable TypeScript packages for Atum specialists and
their companion surfaces. Packages use host-owned authorization and storage.

## Package boundaries

| Package | SDK responsibility | Host responsibility |
| --- | --- | --- |
| Runtime | Execute static skills, stream text, run bounded verification and repair, await usage handling, OpenRouter cost accounting, app-navigation self-guidance, and reverse-proxy / dual-session helpers (`/proxy`) | Authorize scope, construct context, call model providers, persist replies, supply session stores |
| Atum | Validate private text turns, stream protocol events, detach disconnected readers, classify settlement, send private Bot API 1.6 messages and revisioned chips (`/bot-api`), authenticate private text webhooks (`/bot-webhook`), verify Ed25519 v1/v2 launch (`/launch`) and v2 lifecycle (`/lifecycle`) envelopes, issue outbound claims (`/claims`), and render strict-CSP zero-JS panel HTML (`/panel-html`) | Authenticate transport, resolve subjects, enforce consent, retain work, own bindings, sessions, claims, and receipts |
| Consent | Evaluate purpose and notice state, append typed receipts and withdrawal intents, guard turns and delayed effects | Verify explicit evidence, render notices, serialize writes, and execute withdrawal intents |
| Memory | Filter extraction evidence, fence local reads and writes, invalidate contradictions, attribute and promote Atum memory | Own local transactions, extraction and ranking, resolve permitted subjects, and supply the promotion transport |
| Commerce | Coordinate entitlement claims, execution, settlement, reconciliation, referral attribution, sales opportunity evaluation, and zero-dep PayOS HMAC verification/reconciliation (`/payos`) | Define pricing and entitlements, implement atomic persistence, reconcile uncertain operations, hold payment credentials |
| Console | Compute integer-VND P&L unit economics, enforce staff capability RBAC, and coalesce shared Mission Control snapshots | Own staff authentication, database queries, and staff access audit storage |
| Workflows | Execute a fixed sequence of stages and replay committed checkpoints | Supply artifact storage, queues, leases, and publication |
| Telegram and Zalo | **Deprecated (0.1.0).** Format and plan delivery, classify receipts, and resume delivery from a matching accepted prefix | Select recipients, own credentials, and supply transport calls |
| React | Manage streaming and completion-only transcript + live status progress, embedded/commerce-free app shell and sidebar, mobile viewport keyboard/scroll lock, contextual nudges, inline actions, walkthroughs, and Mission Control UI | Own authentication, branding, persistence, and product-specific actions |
| Devkit (development-only) | Scaffold a plain `node:http` Atum starter, manage pre-npm bootstrap archives, canonicalize Look Pack SVGs (`atum-app look sanitize`), run full L2 local conformance (`atum-app verify` / `--attest`), and build verified submission bundles (`atum-app handoff`) | Own production deployment, secrets, registration approval, and independent conformance evidence |

The Atum adapter declares the runtime and the protocol as peers. Consent
declares the runtime as a peer. Memory declares consent and the protocol as
peers. React declares React as a peer. The runtime, commerce, console,
workflows, Telegram and Zalo packages have no external runtime dependencies.
The release verifier installs packed packages in fresh consumer directories
and checks runtime (including `/proxy`) and consent without Atum, React
without the core, `@anka-ventures/expert-atum/bot-api` with Node built-ins
blocked, and memory + full workspace packages with their peers.

## Consent and memory ownership

Atum authenticates its app-facing relationships and owns cross-app memory
grants, introductions and shared-memory sensitivity. The adapter validates
the authenticated Turn with the protocol parser before calling the host.
Shared-memory entries are attributed and used only for that Turn.

The host resolves the Atum subject to an app account and uses
[expert-consent](../packages/consent/README.md) to check current required
purposes before running a turn. Atum installation is consent only when the
app notice explicitly says so and the host has evidence for that choice.
The host implements one serialization boundary for consent changes, withdrawal
intents and [local memory](../packages/memory/README.md) effects. Authoritative
committed user messages supply evidence for local notes. Atum shared memory
stays out of the local store and background extraction inputs. A separate,
deliberate promotion uses the host-injected transport and Atum validates the
app version, subject binding and sensitivity floor.

## Replay and uncertainty

An authorized host provides the scope and idempotency keys. A saved reply can
be replayed after a disconnect or an uncertain completion receipt. An uncertain
persistence, delivery or financial outcome requires authoritative
reconciliation before the host attempts the same side effect again. A committed
workflow checkpoint can resume from stored output.

The [starter](../examples/starter/README.md) demonstrates the web and Atum
boundaries. The [Atum memory example](../examples/atum-memory/README.md)
composes the turn adapter with the runtime, consent and memory.
The [composition example](../examples/platform/README.md) combines
commerce and durable workflows using synthetic host ports.
