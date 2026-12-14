# Changelog

## Unreleased

- Complete **Plug-and-Play Platform Wave C · Slices C1b + C3** and **Light + Dark
  Mode Look Pack starter & guidance** (`@atum-platform/app-protocol@0.3.0`,
  `@anka-ventures/expert-atum@0.3.0`, `@anka-ventures/expert-atum-devkit@0.3.0`):
  - Import reviewed `@atum-platform/app-protocol@0.3.0` (440 tests, `AppSubmissionV2Schema`,
    `AppSubmissionBundleV2Schema`, `AppIntake*` schemas, `chat.tokens_dark`, and pinned
    `manifest-submission-v2.json`, `app-submission-v2.json`, and `app-intake-v1.json`
    vectors) into `release/app-protocol/`, update `release/app-protocol/verify.mjs`
    (ESM + CJS + TS smoke for 0.3.0 contracts and `https://app.example` example audience),
    `.github/workflows/ci.yml`, and `docs/releasing-app-protocol.md`.
  - Make `@anka-ventures/expert-atum-devkit` version-aware across `/1` and `/2`:
    - `atum-app init` writes `atum.app-submission/2` projects by default, enforces the
      `/2` lowercase alphanumeric slug rule, and offers `--profile account-linking` and
      `--profile chat-only` while preserving `/1` projects unchanged (`--submission-version 1`).
    - `atum-app handoff` emits strict `atum.app-submission-bundle/2` bundles with hashed
      icon + look assets, uncompressed `source.tar`, canonical `submission.json`, and
      verified `bundle_id` in `MANIFEST.json`.
    - `atum-app verify --attest-local --bundle <dir>` (Phase (a)) recomputes `bundle_id`,
      `submission_digest`, and every file hash without a git checkout; `atum-app verify
      --live-probe --bundle <dir> --url <origin>` (Phase (b)) verifies health `revision` +
      `declarations_sha256` parity, surface routes, authorize redirect origin, and
      unauthorized lifecycle/webhook rejections through DNS/TLS/bounds-guarded fetch
      (`src/net/guarded-fetch.ts`), which also replaces all direct `fetch` calls in
      `verify.ts` and `checks/http.ts`.
    - Add `atum-app submit [--resume] [--predecessor-version <id>] [--supersedes-submission <id>]`,
      `atum-app verify-domain`, and `atum-app status [id] [--json]` plus mock platform
      intake and claim creation routes in `mock-atum.ts`.
  - Upgrade starter template:
    - Constant-time lifecycle bearer check (`ATUM_LIFECYCLE_BEARER` +
      `ATUM_LIFECYCLE_PRIOR_BEARERS`, `401 lifecycle_bearer_invalid`, fail-closed startup
      for linking apps) and exact two-key lifecycle receipts (`{ event_id, outcome:
      "applied" | "replayed" }`), enforced by updated Check `H8`.
    - Add `account-linking` authorize + return handlers calling
      `POST /api/platform/identity/claims` with `ATUM_CLAIM_BEARER`; omit all linking/lifecycle
      handlers and credentials from `chat-only`.
    - Add `declarations_sha256` to `/healthz` and `/api/atum/health` and optional
      restart-safe file-backed store (`ATUM_STORE_PATH`, atomic write-and-rename).
  - Add paired light + dark Look Pack (`accent.dark: "#2563eb"` + `chat.tokens_dark`)
    to starter `atum/look/submission.json` and document paired light + dark Look Packs
    as optional but encouraged (with `chat.tokens_dark` fallback and Desktop Connect-button
    contrast rules) in `AGENTS.md`, `docs/atum-app-integration.md`, and
    `packages/atum-devkit/README.md`.

- Document the standard Account, Settings and About side-panel surfaces
  (`surface.manage` and `presentation.about`) in [AGENTS.md](AGENTS.md) and
  [the Atum app integration guide](docs/atum-app-integration.md), covering the
  ownership split between Atum and the app, URL validation rules and manifest
  emission requirements (`atum.app-manage/1` and `atum.app-catalog/1` v1.2).
  Documentation only, with no package code changes.

- Complete **Slice S2** for `@atum-platform/app-protocol@0.2.0`,
  `@anka-ventures/expert-atum@0.2.0` (`/bot-api`), and `@anka-ventures/expert-atum-devkit@0.2.0`:
  - Export reviewed `@atum-platform/app-protocol@0.2.0` (105 tests, `@noble/hashes@1.8.0` +
    `zod@4.6.6`, signed launch v1/v2 & lifecycle v2 verifiers, surface/about/manage/panel/
    look/submission/report schemas, and all 9 pinned vector files) into `release/app-protocol/`.
  - Add `redeemLaunch` (preserving `503` pending-signature `retry_after` metadata before
    generic failure handling) and `authorizeLaunch` to `createAtumBotClient` in
    `@anka-ventures/expert-atum/bot-api`, verified against `vectors/app-launch-v2-exchange.json`.
  - Upgrade `@anka-ventures/expert-atum-devkit` and its starter template to full L2:
    open v1/v2 launch (strict 6-step order), lifecycle v2, and protected/reviewed/manage
    pages; full static (`S1`–`S10`, `S11` `platform_side`) and runtime (`H1`–`H8`) checks
    against dual-transport loopback mock platform; strict `AppConformanceReportSchema`
    reports; `atum-app verify --attest` (`atum.app-conformance-evidence/1`); and
    `atum-app handoff` emitting verified `atum/submission/` bundles.

- Add `@anka-ventures/expert-atum-devkit` (`packages/atum-devkit`, bin `atum-app`)
  for Slice S1 (initial scaffold, L1 verification, `doctor --use-registry`, and
  standalone 3-archive pre-npm bootstrap script `scripts/build-devkit-bootstrap.mjs`).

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
