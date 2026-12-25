# Changelog

## Unreleased

- Keep navigation tools immutable across turns and cache only SDK-owned
  capability and consent snapshots. Host-defined registries still reflect
  changes to nested data. Reply checks preserve sentence boundaries for
  custom patterns and advance over Unicode characters on empty matches.
  Launch, lifecycle and nudge filters continue to accept sets from other
  JavaScript realms. Regression coverage runs in the runtime, consent,
  Atum and React test suites.

- **v0.3.0 App Capabilities, Actions & Side-Panel Context** (`@anka-ventures/expert-{runtime,commerce,console,consent,memory,react,workflows}@0.3.0`, `@anka-ventures/expert-atum@0.5.0`, `@anka-ventures/expert-atum-devkit@0.5.0`; `@atum-platform/app-protocol` stays at `0.4.0`, deprecated `telegram`/`zalo` at `0.1.0`). Follow [App capabilities and actions](docs/app-capabilities.md).
  - `@anka-ventures/expert-runtime`:
    - `./actions`: `defineAppCapabilities` describes screens and actions once. `renderAppCapabilitiesPrompt`, `toOpenAiTools` and the chips come from it, filtered per turn by channel, locale, commerce and shared rooms.
    - `createAppActionExecutor` runs `execute_now`, `confirm_first` and `handoff_only` actions with receipts, idempotency keys, one live proposal per binding, a stale check and no retry of an uncertain write. Consent, identity and payment can only be handed over. `createActionConfirmationHandler` is the web route. `PendingActionStore` is a host port; the in-memory store is for tests.
    - `./server-truth`: `createServerTruthGuard` removes leaked tool syntax and claims of actions or purchases that no receipt or ledger fact proves.
    - The navigation API of 0.2.0 is unchanged.
  - `@anka-ventures/expert-atum`:
    - `./actions` (also from `./bot-api`): `toAtumReplyMarkup`, `toAtumChatChips` and `readAtumActionReply`. The emitters throw on a commerce chip for a commerce-free surface.
    - `./panel-context`: a page in Atum's side panel shares the open item with `publishAtumPanelContext` / `clearAtumPanelContext`. `readAtumPanelContext` and the new optional `panelContext` of `createAtumTextWebhook` read it. Invalid context is dropped and the message is kept. It needs a platform with Bot API 1.7 and is a no-op elsewhere.
    - The runtime peer range now includes `^0.3.0`. There are still no runtime dependencies.
  - `@anka-ventures/expert-react`: `ExpertActionConfirmCard`, `ExpertActionReceipt` (alias `ExpertActionReceiptCard`), `useActionConfirmation` and `useAtumPanelContext`, tested on React 18.3.1 and 19.3.1. The panel publisher is copied from expert-atum at build time, so neither package depends on the other.
  - `@anka-ventures/expert-atum-devkit`: the mock platform adds `sendText` (with an optional panel context), `pressReply` and `panelContextAvailable`. New apps ask for the 0.5.0 adapter and the 0.4.0 protocol.
  - Release verification now runs an action through the packed runtime without Atum, server-renders the cards on both React versions, and bundles the browser entry points to prove that they need no Node module.

- Review fixes for the unified foundation
  - Launch checks the signed binding revision before reservation, honors a configured
    HTTPS Bot API origin and enforces previous-key expiry on every verification.
    Panel CSS cannot close the style element and hashes use browser line endings.
  - PayOS fulfillment requires a successful webhook or paid lookup, an exact positive
    order amount, matching currency and any expected payment-link ID. Mismatches
    require reconciliation. Pass the signed webhook data including its `code`.
    A referral grant the host declines returns `reward_unconfirmed` with its
    source reference for reconciliation.
  - A configured public origin takes precedence over the internal request URL.
    Enable `trustCloudflare` or `trustForwardedFor` only behind a proxy that replaces
    those headers. A primary session error stops resolution. Only a missing session
    permits fallback. Cookie SameSite values are checked at runtime.
  - OpenRouter `zeroRetention` requests `provider.zdr` and denies data collection.
    Set the account to ZDR only to exclude Safety Retention endpoints.
  - SVG rewrites use atomic replacement and refuse symlinked targets. Tests
    use an isolated starter installation. Release verification still
    tests both deprecated channels and exports only the nine active packages.

- **v0.2.0 Unified Foundation** (`@anka-ventures/expert-{runtime,commerce,console,consent,memory,react,workflows}@0.2.0`, `@anka-ventures/expert-atum@0.4.0`, `@anka-ventures/expert-atum-devkit@0.4.0`; deprecated `telegram`/`zalo` remain `0.1.0`):
  - **Consolidated referrals, console, OpenRouter & UI modules**:
    - Added `@anka-ventures/expert-console` (`computePnlReport`, `authorizeConsoleRequest`, `hasConsoleCapability`, `createSharedSnapshotCache`, formatters).
    - Added OpenRouter cost accounting (`parseOpenRouterAccounting`, `buildOpenRouterChatRequest`, `usdToIntegerVnd`) and app-navigation self-guidance (`defineAppNavigationMap`, `renderAppNavigationPrompt`) to `@anka-ventures/expert-runtime`.
    - Added referral attribution (`claimReferral`, `deriveReferralCode`, `buildReferralSummary`) and sales opportunity engine (`evaluateSalesOpportunity`, `renderSalesOpportunityPrompt`) to `@anka-ventures/expert-commerce`.
    - Added `ExpertMissionControl`, `ExpertNudgeBar`, `ExpertInlineActions`, and `ExpertVisualWalkthrough` to `@anka-ventures/expert-react` alongside `ExpertAppShell` and `ExpertSidebar`.
  - **Turnkey Atum v2 wire & panel subpaths in `@anka-ventures/expert-atum`** (zero npm deps; `./bot-api` remains browser-safe without Node built-ins):
    - `./bot-webhook`: authenticated bounded private text webhook (`createAtumTextWebhook`) isolated from browser imports.
    - `./launch`: Ed25519 key-ring loaders (`loadEd25519KeyRing`, `loadEd25519KeyRingFromEnv`, `assertDisjointKeyRings`), strict preserved-JSON frame parser (`parsePreservedJsonFrame`), `verifyAppLaunchV1Envelope`, `verifyPanelLaunchEnvelope`, `redeemAndAuthorizePanelLaunch` (with `binding_revision === 0` compatibility and `authorizeLaunch` rollback), and `buildLaunchFailureHtml`.
    - `./lifecycle`: `verifyLifecycleV2Envelope` (`claim.redeemed`, `link.unlinked`, strict `priorUnlinkVersions` enforcement for `link.unlinked` only), `evaluateLinkEpochFence`, `authenticateLifecycleBearer`, and `createAtumLifecycleHandler`.
    - `./claims`: `issueAccountClaim` (`atum.claims/1` and `atum.claims/2`), `validateRedemptionUriOrigin`, and `hashExternalAccountRef`.
    - `./panel-html`: `html` tagged-template escaper, SHA-256 `<style>` `buildPanelCsp`, `panelDataAttributes`, `renderPanelDocument`, and `assertNoCommerceWords`.
  - **Unified React shell, mobile viewport, and completion-only chat controller (`@anka-ventures/expert-react`)**:
    - Extended `ExpertAppShell` and `ExpertSidebar` with `embedded` and `commerceFree` modes plus `detectEmbeddedSurface`.
    - Exported `useMobileChatViewport`, `computeChatViewportHeight`, `computeKeyboardOpen`, and reference-counted `lockBodyScroll`.
    - Extended `createExpertChatController` with live `status` progress events (`statusStage` / `statusPills`) and `completionOnly` mode.
  - **PayOS & reverse-proxy helpers**:
    - Added `@anka-ventures/expert-commerce/payos`: zero-dep `computePayosWebhookSignature`, `verifyPayosWebhookSignature` (`timingSafeEqual`), `computePayosReceiptSha256`, `matchPayosAmountAndCurrency`, and `classifyPayosReconciliation`.
    - Added `@anka-ventures/expert-runtime/proxy`: `exactHttpsOrigin`, `exactOrigin`, `requestIsSameOrigin`, `resolveClientIp` (`cf-connecting-ip`), `buildSessionCookieHeader`, and `createDualSessionResolver`.
  - **Devkit S6 SVG ergonomics (`@anka-ventures/expert-atum-devkit`)**:
    - Added `atum-app look sanitize [files...] [--dir <app-dir>] [--check] [--json]`, `sanitizeLookPackSvg`, `diagnoseLookPackSvgDiff`, and actionable S6 diff diagnostics.

- Add **opt-in stale-chip refresh (Bot API 1.6)** (`@atum-platform/app-protocol@0.4.0`,
  `@anka-ventures/expert-atum@0.4.0`, `@anka-ventures/expert-atum-devkit@0.4.0`):
  - Import reviewed `@atum-platform/app-protocol@0.4.0` from platform commit
    `cfcb6f962b7a0768f29d87cc1d4d572a7f2626dd` into `release/app-protocol/` (454 tests in
    the isolated run). It adds the `chip_refresh` webhook update, the `reportBinding`
    method, `chip_refresh` in `allowed_updates` and `getCapabilities`, and
    `current_revision_source`. `BotApiUpdate` gains a third variant, so an exhaustive
    switch needs a new arm. No shipped vector changed. The pinned v1.6 fixtures live in
    `release/app-protocol/package/test/fixtures/bot-api-v1.6/`, are hashed in
    `reference.json`, and are not published. `verify.mjs` now records the source commit
    (`--source-commit`), refuses a packed `test/`, `scripts/` or `src/` path, and smoke
    tests the 1.6 schemas in the consumer.
  - `@anka-ventures/expert-atum` 0.4.0:
    - `setChatChips` exposes optional `currentRevisionSource` (`set` or `dismiss`)
      for a positive revision mismatch on the expected binding.
    - `readAtumChipRefresh(update)` decodes a hint to `{ updateId, chatId, reason,
      revision }`, or `null` for an unknown reason or a mixed envelope.
      `readAtumChipDismiss` now also returns `null` when `chip_refresh` is present.
    - `createAtumBotClient().setWebhook(url, { secretToken, allowedUpdates,
      maxConnections })` returns the subscription the platform accepted. It is the one
      operation that may send two requests: on exactly HTTP 400 `Bad Request: invalid
      parameters` for a request that included `chip_refresh`, it registers once more
      without `chip_refresh`. No other answer is retried.
    - `createAtumBotClient().reportBinding({ userId, state, reportId, reportSeq })`
      returns `{ applied, stale, duplicate, bindingRevision, linked, linkConfirmed }`, or
      `conflict` when the sequence number was reused for a different report.
  - `@anka-ventures/expert-atum-devkit` 0.4.0:
    - Keep each unsettled link transition in order across rapid relinks. A delayed
      acknowledgement in the mock clears only its own delivery fence. H9 checks
      `410` after unlink, `400` for invalid hints and zero chip writes on replay.
      It reports unavailable when a subscriber lacks a lifecycle endpoint.
    - `atum-app init` in registry mode now installs `^0.4.0` of the protocol and the
      adapter. A caret on 0.3.0 would exclude 0.4.0.
    - The mock platform keeps a real `setWebhook` registration (`getWebhookInfo`,
      `deleteWebhook`), advertises `chip_refresh` in `getCapabilities` only when
      subscribed, keeps a real chip revision in `setChatChips` (a wrong
      `expected_revision` is now answered `409 Conflict: revision_mismatch`; it used to
      be accepted), orders `reportBinding` reports (applied, stale, duplicate,
      `report_seq_conflict`), and adds a `refreshChips(chatId, reason)` driver with the
      hint fence. `chipRefreshAvailable: false` models a platform with the feature off.
      `OUTBOUND_MESSAGING_METHODS` is `OUTBOUND_REPLY_METHODS` without `setChatChips`.
    - New check **`H9`**, run only when the app registered a `chip_refresh`
      subscription: 2xx within 5 seconds for a chat the app reported as linked, `410` for
      a chat it never linked, no message, no `[]` on `never_set`, a harmless duplicate
      `update_id`, and a strictly increasing `report_seq` across link, unlink and relink.
      A subscribed app must pass it for attestation and handoff. For an unsubscribed app
      it is left out of the report, and the CLI prints `H9 skipped: app does not
      subscribe to chip_refresh`. `H9` cannot force a lookup failure, so the `503` answer
      is covered by the starter's unit test.
    - The starter handles `chip_refresh` before the message and dismissal handling
      (`200` verified link, `410` no link, `503` lookup failure or feature off), queues a
      binding report in the same store write as every link change, and registers the
      subscription at startup. All of it is off unless `ATUM_CHIP_REFRESH_ENABLED=1`.
  - `scripts/build-devkit-bootstrap.mjs` now packs into a per-run npm cache. Parallel
    bootstrap builds pack byte-identical archives, and npm 10 (Node 22) failed the
    second writer with `EEXIST` in the shared `~/.npm` cache. `verify.mjs` packs with a
    no-op script shell, as the bootstrap build already did: npm 10 ran `prepare`
    (`pnpm run build`) during `npm pack` despite `--ignore-scripts` and left pnpm files
    in the package directory. Node.js 24.21.0 stays the reference for the gzip digest.
  - Verified on Node.js 24.21.0 and 22.23.2: `npm run verify`,
    `node release/app-protocol/verify.mjs`, `npm run test:devkit`, and `atum:verify` on a
    fresh `init` with and without the subscription.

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
