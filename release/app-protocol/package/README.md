# Atum App Protocol

`@atum-platform/app-protocol` is the public contract between Atum and an app
that integrates with the Atum platform. It holds the public wire schemas,
original-byte Ed25519 verifiers for signed launch and lifecycle envelopes,
surface/panel/manage/about/look-pack/submission validators, frozen behavioural
vectors, and the rejection-reason table. It contains no client or platform
internals; the Expert App SDK builds on this package.

## Install

Use Node.js 20.9 or later with ESM or CommonJS. Runtime dependencies are `zod`
and `@noble/hashes` (used for Look Pack and submission SHA-256 digests). Before
registry publication, install the reviewed archive locally.

```sh
npm install ./atum-platform-app-protocol-0.4.0.tgz
```

After publication, use `npm install @atum-platform/app-protocol`.

## What it contains

- **Bot API wire (`atum.bot-api/1.1` to `1.5`).** Request and response schemas
  for all 14 methods (`BotApiMethodRequestSchemas`, `BotApiMethodResponseSchemas`),
  the webhook `Update` (message, photo, chip dismiss), the error envelope
  (`BotApiErrorSchema`), the idempotency key, buttons and cards, chat chips,
  static starter chips, capabilities, the start parameter and the shared glyph
  vocabulary.
- **Signed launch v1 & v2 verifiers (`atum.app-launch/1`, `atum.app-launch/2`).**
  `parseAppLaunchEnvelope`, `parseAppLaunchV2Envelope`, signing-input builders,
  canonical base64url decoding, and original-byte verification before JSON parse
  via the shared `parsePreservedJsonFrame` / `JsonFrameScanner`.
- **Signed lifecycle v1 & v2 verifiers (`atum.app-lifecycle/1`, `atum.app-lifecycle/2`).**
  `parseLifecycleEnvelope`, `parseLifecycleV2Envelope`, signing-input builders,
  and strict event/envelope schemas for `claim.redeemed` and `link.unlinked`.
- **Surface, panel, manage, about & public-URL contracts.**
  `AppSurfaceDeclarationSchema`, `IOS_COMMERCE_ROUTE_IDS`, `isIosCommerceRoute`,
  `appSurfaceGlyphIssues`, `projectAppSurfaceRoutes`, `AppPanelSchema`,
  `appPanelSchemaForRoutes`, `AppManageSchema`, `appManageSchemaForRoutes`,
  `AppAboutSchema`, and `AppPublicUrlSchema`.
- **Look Pack validation & SVG sanitization (`atum.look-pack/1`).**
  `LookPackSubmissionSchema`, `LookPackPublishedSchema`, `validateLookPackSubmission`,
  `sanitizeLookPackSvg`, contrast/luminance helpers, `lookPackDigest`, and `decodeLookPack`.
  Since 0.3.0 a pack may carry an optional `chat.tokens_dark` override beside
  `chat.tokens`; it is contrast-checked like `chat.tokens` and never replaces it.
- **Strict submission & conformance report contracts (`atum.app-submission/1`, `atum.app-conformance-report/1`).**
  `AppSubmissionSchema` (strict at every level, rejecting all operator-only keys;
  `declared_origin` is compare-only), `appSubmissionDigest`, and `AppConformanceReportSchema`.
- **Self-serve submission (`atum.app-submission/2`, `atum.app-submission-bundle/2`).**
  `AppSubmissionV2Schema` and `appSubmissionV2Digest` describe what a developer
  proposes: identity (requested slug, scalar `name`, localized `name_i18n`,
  subtitle, description, accent, icon), legal links, endpoint paths, the
  surface, and the capabilities and memory categories asked for. A request is
  never a grant, and no key exists for an app id, version id, digest, tier,
  roster state, grant, history, intake profile or ordinary profile. `endpoints`
  has two shapes and nothing between them: account-linking (`authorize_path`,
  `lifecycle_path` and at least one return path) or chat-only (none of them).
  `AppSubmissionBundleV2Schema` is `MANIFEST.json`; `appSubmissionBundleV2Id`
  is the bundle's identity, which a later `generated_at`, report hash or devkit
  version does not change. Write `submission.json` with `appSubmissionV2FileText`
  and `MANIFEST.json` with `appSubmissionBundleV2ManifestText`. Each file is UTF-8
  canonical JSON followed by one LF. The submission digest excludes the LF.
  Both file hashes and lengths include it. `appSubmissionBundleV2ExpectedFiles`
  lists the complete set of files intake freezes, including the manifest in
  the 8 MiB total. `/1` is unchanged and still exported.
- **Developer intake wire (`/api/apps/v1/submissions`).** `APP_INTAKE_ROUTES`,
  the begin envelope (`AppIntakeBeginRequestSchema`), the developer's view of a
  submission (`AppIntakeSubmissionSchema`), the file, complete, status,
  verify-domain, withdraw and review shapes, and one refusal body
  (`AppIntakeErrorSchema`, with `APP_INTAKE_ERROR_STATUS`).
- **Rejection reasons.** `classifyBotApiRejection(error_code, description)` maps
  every 4xx description Atum returns to a closed reason, and says whether the
  refusal is definite.
- **Behavioural & frozen vectors** exported via `./vectors/*`:
  `manifest.json`, `bot-api-wire-1.json`, `app-launch-v1.json`, `app-launch-v2.json`,
  `app-launch-v2-exchange.json`, `lifecycle-v2.json`, `public-urls.json`,
  `app-manage-v1.json`, `app-panel-v1.json`, and `look-pack-v1.json`.
  `manifest.json` pins those nine files, and an `atum.app-submission/1`
  conformance report lists exactly that set. The `/2` vectors are pinned beside
  it in `manifest-submission-v2.json`: `app-submission-v2.json` (schema, digest
  and bundle manifest cases) and `app-intake-v1.json` (envelope and route
  shapes). A `/2` bundle binds the installed protocol tree instead of a vector
  list.

To regenerate the `/2` vectors after a reviewed contract change:

```sh
pnpm --filter @atum-platform/app-protocol build
node packages/app-protocol/scripts/generate-app-submission-v2-vectors.mjs
```

## Compatibility

Each wire profile is frozen; changes arrive as additive profiles. The rejection
table is versioned (`BOT_API_REJECTION_TABLE_VERSION`). Atum's tests fail when a
handler's description is missing from the table or a vector's response changes.

The exported names and built import graph are pinned by an allow-list test;
platform internals are never published.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.

### 0.4.0

Bot API 1.6 adds ordered `reportBinding`, optional `current_revision_source` on chip revision
conflicts and a third `BotApiUpdate` variant, `chip_refresh`. Exhaustive consumers need a third
branch before subscribing. Verify the link before returning 2xx, return 410 when absent and
503 on uncertainty. Never message or track presence from a hint. Report every link change
in increasing sequence order. The published vector manifests remain unchanged.
