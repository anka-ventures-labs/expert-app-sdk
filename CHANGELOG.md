# Changelog

## Unreleased

- Add the server-side `expert-atum/bot-api` entry point for rich private replies,
  photos, typing renewal, revisioned composer chips and navigation hints. The
  specialist turn entry point is compatible with 0.1.
- Build the Bot API client on the public `@atum-platform/app-protocol`
  contract, a new peer of `@anka-ventures/expert-atum`. The client covers all
  14 Bot API methods with types derived from the contract's schemas. It also
  adds `baseUrl` and per-call timeouts. The default endpoint, 5-second timeout,
  request bytes and 0.1 call signatures are unchanged.
- Outcomes now carry typed detail. `rejected` adds a reason from the
  contract's rejection table (or `unspecified`), the raw status, `error_code`
  and description, and any revisions. `unknown` adds a cause: `transport`,
  `timeout`, `unconfirmed_response` or `idempotency_conflict`. A refusal the
  table marks as not definite is now `unknown` rather than `rejected`; this
  applies to a repeated link completion. The client never retries.
- Validate full Bot API replies against the public response schemas. Malformed
  results and errors remain uncertain. The packed consumer verifies an exact
  successful request for every method, including both chip revisions.
- Replay the contract's behavioural vectors in the unit tests and the packed
  release check. `EXPERT_SDK_APP_PROTOCOL_SPEC` injects an app-protocol
  archive alongside `EXPERT_SDK_PROTOCOL_SPEC`. `npm run contracts:install`
  installs both archives into the workspace and checks their hashes.

- Deprecate `@anka-ventures/expert-telegram` and `@anka-ventures/expert-zalo`.
  The SDK is aimed at Atum ecosystem apps; 0.1.0 stays installable, with no
  further releases. They are marked deprecated on npm.

## 0.1.0

- Introduce a standalone text runtime with skills, streaming progress,
  verification, bounded repair and awaited usage handling.
- Add an Atum adapter for ordinary-private text turns, SSE and saved-reply replay.
- Add commerce and durable workflow packages for host-owned entitlement
  accounting, checkpointed execution and reconciliation.
- Add Telegram and Zalo reply planning, receipt classification and delivery
  resume, plus a React chat controller and accessible components.
- Include a web and Atum starter and a commerce/workflow composition example.
- Add app-purpose consent and consent-fenced local and Atum shared memory,
  with a synthetic specialist composition.
- License the nine public packages under Apache-2.0.
