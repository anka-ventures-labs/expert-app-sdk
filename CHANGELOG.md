# Changelog

## Unreleased

- Add `@anka-ventures/expert-atum-devkit` (`packages/atum-devkit`, bin `atum-app`)
  for Slice S1 (**partial: static checks, webhook and unauthenticated behaviour only**):
  `init`, `verify` (L1 checks + explicit `unavailable: needs app-protocol >= 0.2.0`
  for L2), `handoff` (explicitly blocked in S1), `doctor` (including `--use-registry`
  with hash-verified owned-file cleanup), plain `node:http` starter template under
  `dist/template/`, and standalone 3-archive pre-npm bootstrap script
  `scripts/build-devkit-bootstrap.mjs`.

- Add an isolated release path for `@atum-platform/app-protocol` 0.1.0 in
  `release/app-protocol`. It checks the packed archive against the reviewed
  archive and publishes from `main` by manual dispatch with GitHub OIDC and
  provenance. See [releasing the app protocol](docs/releasing-app-protocol.md).

- Add the server-side `expert-atum/bot-api` entry point for rich private replies,
  photos, typing renewal, revisioned composer chips and navigation hints. The
  specialist turn entry point and package peers are compatible with 0.1.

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
