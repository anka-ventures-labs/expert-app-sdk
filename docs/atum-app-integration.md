# Integrating an expert app with Atum

The specialist turn endpoint accepts an authenticated Atum turn and streams
its answer. The Bot API delivers messages to a private bot chat. A specialist
pairwise subject, a Bot API person ID and an app account ID have separate
scopes. Resolve each incoming identity through its own verified binding.
Both adapters can call the app's existing turn executor after admission.

## Quickstart with `@anka-ventures/expert-atum-devkit`

`@anka-ventures/expert-atum-devkit` ships with `@atum-platform/app-protocol@0.4.0`
support for `atum.app-submission/2` (and backwards-compatible `/1`), both
`account-linking` and `chat-only` starter profiles, full Level 2 local conformance
(`S1`–`S10`, `H1`–`H8`, and `H9` for apps that subscribe to `chip_refresh`),
bearer-authenticated lifecycle v2 with exact receipts,
restart-safe persistence, `atum-app handoff`, `atum-app submit` / `verify-domain` /
`status`, and two-phase attestation (`--attest-local --bundle` and `--live-probe`).

```sh
# 1. Build the pre-npm 3-archive bootstrap bundle once inside expert-app-sdk
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --local-pack

# 2. Outside the SDK checkout, install the packed devkit and scaffold a /2 app
mkdir -p /tmp/installer && cd /tmp/installer
npm init -y
npm install --ignore-scripts /tmp/atum-bootstrap/anka-ventures-expert-atum-devkit-0.5.0.tgz
npx atum-app init /tmp/myatumapp --bootstrap-dir /tmp/atum-bootstrap --profile account-linking
# (or --profile chat-only for a chat-only bot with no account-linking endpoints)

# 3. Install cleanly from the generated lockfile, verify full L2, commit, hand off, and submit
cd /tmp/myatumapp
npm ci --ignore-scripts
npm run atum:verify
npm test
git init && git add . && git commit -m "init"
npm run atum:verify
npm run atum:handoff
# ATUM_DEVELOPER_TOKEN=... npx atum-app submit
```

### Before npm (two protocol archive modes)

`release/app-protocol/verify.mjs` stays strict: it requires both the tar digest
and the official Node 24.21.0 gzip digest. Before `@atum-platform/app-protocol`
is on npm, `scripts/build-devkit-bootstrap.mjs` supports two explicit modes:

- **Release archive** (`--protocol-archive <tgz>`): verifies the exact archive
  produced by `node release/app-protocol/verify.mjs --out <dir>` on official
  Node 24.21.0 (or uploaded by the `verify / app-protocol release` CI job)
  against both `release.sha256` and `release.tarSha256` in
  `release/app-protocol/reference.json`, recording `mode: "release"`.
- **Local pack** (`--local-pack`, default): verifies the pinned source, manifest,
  file hashes, and `release.tarSha256` from `release/app-protocol/package/`,
  recording `mode: "local-pack"` with the local archive's own integrity.

Once the packages are published on npm, run `atum-app doctor --use-registry` to
verify registry versions in a temporary directory, update `package.json`, and
remove only unmodified devkit-owned tarballs listed in `vendor/atum/OWNED.json`.

### What the harness does not prove

`atum-app verify` checks the app's side of each contract (`S1`–`S10` and `H1`–`H8`,
plus `H9` when the app subscribes to `chip_refresh`).
It does **not** prove the platform's catalog or manifest projection, rendered
worst-pixel look contrast (`S11`, `platform_side`), or live device acceptance.

### Your report is not the conformance evidence

`atum/conformance-report.json` (`atum.app-conformance-report/1`) is developer
feedback and a submission attachment only. It is **never** written to
`app_versions.conformance_evidence_digest`. Conformance evidence comes from an
independent operator or trusted-CI rerun of `atum-app verify --attest`
(`atum.app-conformance-evidence/1`) bound to the deployed revision or image
digest, submission digest, runner identity, devkit/protocol integrity, and all
vector SHA-256 digests.

## Discover the app’s pages and actions

Do this before writing an adapter and again when the app changes navigation.
A working chat can still leave the app's most useful features undiscoverable.

1. Walk the real app as a guest and as a linked user. Inspect its navigation,
   router, search, chat welcome screen, quick replies, message buttons and
   common tasks. Trace each button to its handler and final destination.
   Check feature flags, mobile differences and the empty and error states.
2. Record one row per user task (`S8`). Include the source file or screen, existing
   label and icon, route or prompt, required account state, side effects,
   commerce exposure, proposed Atum placement and a verification step.
   Record a reason for every item held back (`S8`). Check the current host contract
   before committing to a placement.
3. Prioritize destinations people return to and actions they use while
   composing a message. Reuse the app's language, translations, icons and
   handlers. Keep a short, ordered list. Avoid repeating the current chat or
   every link in the site menu. Leave the Atum connection and Disconnect, the
   chat permission and Withdraw, and conversation controls to Atum; keep
   sign-in, sign-out, switching accounts, deleting the app account and app
   preferences in the app's own account and settings pages (see
   [Account, settings and about](#account-settings-and-about)).

| Existing behavior | Atum placement | Example to verify |
| --- | --- | --- |
| A page people revisit | Side panel, `panel_menu` | The library opens to the signed-in reader and Back returns to the panel. |
| A frequent task during chat | Composer + menu, `composer_actions` | Find a product opens the search page. A shared panel entry uses the same ID, label, icon and path. |
| A prompt for a new conversation | Static `starter_chips` with a reply or reviewed route | Tapping a prompt sends its localized text once. The starter disappears when the conversation starts. |
| An action that depends on current chat state | Bot API `setChatChips` | A newer revision replaces the old choices. Clear them when the task ends. |
| A choice tied to one answer | Inline reply button | The labeled link under that answer opens its intended destination. |
| App preferences | Side panel Settings, `surface.manage.settings_route_id` | App settings opens through a signed launch to the preferences page and is not also listed under pages. |
| Account page | Side panel Account, `surface.manage.account_route_id` | The account page opens through a signed launch and handles guest, linked, disconnected and expired sessions. |
| Legal and support links | Side panel About, `presentation.about` | Developer name and reviewed HTTPS links appear in the catalog and open externally. |

The current profile allows **up to four starters**. Rank the prompts by
usefulness. Move navigation tasks to the panel or + menu and record where
each remaining intent went. Never submit an oversized list or silently
discard the overflow. Do not send a message merely because a page opened.
Keep purchases, destructive actions and account changes behind the app's
existing confirmation and authorization flows.

### Declare and prove the selection

Keep the source declaration and route mapping in the app repository. Submit
them through the host's registration process. Atum owns the approved version,
permissions and rendering. The SDK cannot grant access by adding a label.
Never add app-name checks, private page URLs or custom app styles to a host
client. Declare artwork separately through the app's look pack.

- For each page, match its stable ID (`S1`), localized labels, supported icon (`S1`),
  app-local path and placements (`S2`, `S3`). Include the ID in the version's session
  launch declaration (`S7`) when required by the client. Verify that the signed
  route opens the intended page rather than always redirecting to chat (`H1`).
- Check the whole iOS journey, including detail pages, links (`H5`), navigation
  and error recovery. Use an approved commerce-free reader when needed (`H4`).
  Leave an unreviewed route out of the iOS projection. See
  [Panel launches and reader routes](#panel-launches-and-reader-routes).
- Test the projected desktop and phone manifests against the app's actual
  routes (`S5`, `S9`). Exercise guest, linked, disconnected, expired and denied access (`H3`, `H7`),
  loading, empty, partial and failed reads. Verify localization, order,
  default-page behavior, keyboard and touch access, Back and reopen.
  Check a fresh chat, an existing chat and replacement by dynamic chips.
- Report what was declared, what the host approved and what was opened
  successfully on each client. Keep the previous registration and its
  rollback procedure available through rollout.

## Look Packs (light and dark themes)

Look Packs (`atum/look/submission.json`, profile `atum.look-pack/1`) customize
the chat ground, bubbles, composer, panel surfaces, and accent color for your app
inside Atum. Providing paired **light and dark** fields is **optional but
encouraged** so integrated apps match Atum shell's light and dark themes cleanly
without harsh contrast inversions:

- **Paired light + dark fields**:
  - `accent.light` and `accent.dark`
  - `chat.background.light` and `chat.background.dark`
  - `chat.tokens` (light) and `chat.tokens_dark` (dark)
  - `panel.background.light` / `panel.background.dark`, `panel.chrome.light` /
    `panel.chrome.dark`, and `panel.page_base.light` / `panel.page_base.dark`
- **Backwards compatibility**: `chat.tokens_dark` is an optional sibling of
  `chat.tokens`. Older clients that do not read `tokens_dark`—and any client when
  `tokens_dark` is omitted or `null`—fall back cleanly to `chat.tokens`. Because
  `tokens_dark` overrides rather than replaces the light set, `chat.tokens_dark`
  requires `chat.tokens` to also be declared.
- **WCAG AA contrast rules**: every foreground/background pair in both
  `chat.tokens` and `chat.tokens_dark` (`colors.foreground` on `colors.background`,
  `bubble_foreground` on `owner_bubble` and `app_bubble`, `composer.ink` on
  `composer.fill`, and `composer.action_ink` on `composer.action`) must meet
  `>= 4.5:1`.
- **Desktop panel Connect-button contrast rule**: Atum Desktop renders the
  Connect button with `#FFFFFF` text on `accent.dark` over the dark panel surface.
  Choose `accent.dark` so that:
  1. `#FFFFFF` on `accent.dark` has contrast **`>= 4.5:1`** (WCAG AA normal text), AND
  2. `accent.dark` against the dark panel worst-pixel background has contrast
     **`>= 3:1`** (WCAG non-text UI component contrast).

The devkit starter (`atum/look/submission.json`) ships with a verified paired
light + dark Look Pack (`accent.light: "#1d4ed8"`, `accent.dark: "#2563eb"` with
5.17:1 white-text contrast and >3:1 dark-ground contrast, plus full
`chat.tokens` and `chat.tokens_dark`) that passes `validateLookPackSubmission`
with zero problems.

## Account, settings and about

The standard Account, Settings and About sections in an integrated app's side
panel keep ownership separate so apps do not duplicate platform controls or
blur distinct states:

- **Atum owns** the Atum connection and Disconnect, the chat permission and
  Withdraw, and conversation controls. Do not rebuild these controls inside app
  pages.
- **The app owns** sign-in, sign-out, switching accounts, deleting the app
  account and app preferences, inside its own account and settings pages.

Treat the Atum connection, the chat permission and the app's own sign-in as
separate states:

- The account page must handle guest, linked, disconnected and expired sessions.
- A disconnect in Atum ends the Atum connection and starts Atum-side session
  cleanup; it is not an account deletion in the app and does not sign the
  person out of the app's own session.
- A Bot API app still receives chat messages after the person withdraws the
  chat permission and must decide its own behavior.

### Declaring `presentation.about` and `surface.manage`

Both registration blocks are optional, strict and operator-reviewed. There is
no `support_email` field in v1; use `support_url`.

- **`presentation.about`** must be non-empty and declare at least one field:
  - `developer_name`: trimmed string, 1–120 UTF-16 code units.
  - `website_url`, `privacy_url`, `terms_url`, `support_url`: public `https`
    URLs under the shared `AppPublicUrlSchema` rule. That rule allows 1–2,048
    printable ASCII characters (no whitespace or control characters), lowercase
    DNS host labels up to 253 characters whose final label contains an ASCII
    letter, an optional non-443 port, no credentials, query or fragment, and a
    path of RFC 3986 unreserved characters, `/`, `%XX` escapes and
    sub-delimiters, and requires the URL to round-trip exactly through the
    WHATWG `URL` parser (so root URLs carry a trailing `/`).
  - The host projects declared fields as flat optional properties
    (`developer_name`, `website_url`, `privacy_url`, `terms_url`,
    `support_url`) on the catalog descriptor.
- **`surface.manage`** must declare at least one of `account_route_id` and
  `settings_route_id`. The IDs must be distinct, must name `panel_menu` routes,
  must not name the open route and must not be iOS commerce routes.
  - The host projects declared roles as the manifest sibling `app_manage`
    (`{ profile: "atum.app-manage/1", account_route_id?, settings_route_id? }`)
    when the request carries `Atum-App-Manage-Profile: atum.app-manage/1`, and
    on iPhone only when `Atum-App-Route-Review: ios-non-commerce/1` is also
    sent.

Satisfy every emission rule or the management row is silently omitted:

- List each management route (and its `ios_route` variant, when declared) in
  the active version's launch `session_route_ids` so it is session-required.
- Transport eligibility (fail-closed Rule 5): the platform requires an explicit
  `atum.app_bot_catalog` transport row for the app:
  - `transport_mode = "legacy_turn"`: eligible on `atum.app-launch/1` or
    `atum.app-launch/2`.
  - `transport_mode = "bot_api"`: requires the `atum.app-launch/2` launch
    profile on the active version, with both the parent route and any launchable
    `ios_route` variant in `session_route_ids` (same rule on desktop and iPhone).
  - Apps without an explicit catalog transport (non-bot apps, unbound or hidden
    bots, unknown transport, or unreadable authority) fail closed and receive no
    management rows on v1 or v2.
- On iPhone, make the route commerce-free and reviewed by listing the
  `ios_route` variant ID in `ios_non_commerce_route_ids` when the route has a
  variant, or the parent route ID when it has no variant (listing a parent route
  that has a variant is rejected at registration); otherwise the row is omitted
  on iPhone.
- Do not also list a management route under pages (`app_panel`).

## Private bot messages

Authenticate webhook deliveries, deduplicate updates (`H6`), and claim work under the
current bot binding. Persist the answer before sending (`H6`). Use the Atum adapter's
Bot API entry point for delivery, renewed typing and revisioned composer chips.
Recheck the binding owner and consent after waiting on typing or chips and
immediately before dispatch. Serialize unlink or account switches with the
host's outstanding claims. After a disconnect, recover the saved reply and
delivery record. An accepted bot message establishes provider acceptance.
Keep the specialist turn receipt in its own store or key namespace.

### App actions and side-panel context

Describe the app's screens and actions with `defineAppCapabilities`. The bot then
offers verified buttons, and a Confirm button sends a one-time code that
`readAtumActionReply` recognizes before the model sees the text. Pages open in
the side panel can share the current item with `useAtumPanelContext`, and the bot
reads it as `panelContext`: a hint to look up again for the linked account, never
proof of anything. Follow [App capabilities and actions](app-capabilities.md).

### Refreshing stale chips

Chips set with `setChatChips` go stale in three ways. Atum can tell a
subscribed app when that happens, so the app republishes without waiting for
the person's next message.

| `reason` | What happened |
| --- | --- |
| `expired` | A stored chip passed its `expires_at` |
| `empty` | The app published an empty list at least 60 minutes ago |
| `never_set` | The chat has no valid chip revision for the current link and app version, including after invalidation. The hint carries revision `0` |

This is opt-in and needs Bot API 1.6 (`@atum-platform/app-protocol` 0.4.0 and
`@anka-ventures/expert-atum` 0.4.0). The account-linking starter turns it on with
`ATUM_CHIP_REFRESH_ENABLED=1`.

Disclose that hints can reveal recent chat activity. Opening or focusing a chat,
reconnecting and bot events can all trigger a read. A hint alone cannot tell
you which happened. Only a consenting, linked chat is eligible. Atum sends at
most one hint per chat every ten minutes, or once an hour for `empty`.

1. **Subscribe.** Call `bot.setWebhook(url, { secretToken, allowedUpdates:
   ["message", "chip_refresh"] })` and read the returned `allowedUpdates`. When
   the feature is not enabled for the app, the adapter registers once more
   without `chip_refresh` and returns the smaller list.
2. **Report every link and unlink.** Call `bot.reportBinding({ userId, state,
   reportId, reportSeq })` for each change, including changes the person makes
   outside Atum. `reportSeq` must only ever increase per person: take it from a
   database sequence written in the same transaction as the change, and retry
   with the same `reportId` and `reportSeq`. An answer of `stale` means a newer
   report already won and must not be retried. Atum sends hints only for a chat
   the app reported as linked.
3. **Handle the update** with `readAtumChipRefresh(update)`, before any code
   that assumes an update is a `message` or a `chip_dismiss`.

The handler has six obligations:

1. Treat the update as a hint. Recompute the chips and call `setChatChips`, or
   do nothing. Answer fast.
2. On `never_set`, do not publish `[]` just because there is nothing to show.
   That clears the chat and removes the app's own starter chips.
3. Never send a message, and never record presence or analytics. A hint does
   not mean the person is there.
4. Expect one best-effort delivery, with no retry and no ordering against
   `message` updates.
5. Answer with the status that is true. A 2xx states that the link was
   verified.

   | The app's situation | Answer |
   | --- | --- |
   | It looked up `chat.id` and holds a link for it | `200` |
   | It looked up `chat.id` and holds no link | `410` |
   | The lookup failed, the feature is off in the app, or anything else is uncertain | `503`. Never `200`, never `410` |

   After any answer other than a 2xx, and after a delivery Atum cannot confirm,
   Atum sends no further hint for that chat until the app reports `linked`
   again with a newer `reportSeq`. Report again when the app next verifies the
   link, for example on the person's next message. Once a day is plenty.
6. Report every link and unlink, as in step 2. An app that does not report is
   never sent hints.

A daily job that republishes chips for every linked chat is optional once the
app subscribes. Keep one only if the chips must change on a schedule that none
of the three reasons covers.

`atum-app verify` runs `H9` for a subscribed app. It checks a 2xx within 5
seconds for a chat the app reported as linked, `410` for a chat it never
linked and after unlink, `400` for mixed and malformed hints, no message,
no `[]` on `never_set`, a harmless duplicate `update_id`,
and a `report_seq` that strictly increases across a link, an unlink and a
relink. `H9` cannot make the app's lookup fail, so cover the `503` answer with
a unit test, as the starter does. Without a lifecycle endpoint, a subscribed
app cannot demonstrate the sequence and `H9` is unavailable.
For an app that does not subscribe, `H9` is
left out of the report and the CLI prints
`H9 skipped: app does not subscribe to chip_refresh`.

### Typing indicator lifecycle

Atum holds each `sendChatAction(typing)` pulse for **5 seconds** (or clears it
when the next reply publishes) and enforces an independent **1 per 3 seconds**
`chat_action` rate-limit bucket per chat:

- Wrap linked turn work (photo download/upload, persistence, model inference)
  with `bot.withTyping(chatId, work)` (or `bot.startTyping(chatId)` with
  `finally { await typing.stop() }`), which sends immediately and renews every
  **4 seconds** with at most one request in flight.
- Always drain `typing.stop()` **before** calling `sendMessage` / `sendPhoto`,
  and **never** send a late `sendChatAction(typing)` inside your reply renderer
  right before `sendMessage`—a late typing pulse races the delivered reply and
  produces a residual typing indicator after the answer has already arrived.
- Skip typing on checkpoint/retry replays and on instant pre-account welcomes.

### Pre-account welcomes and browser account linking

When an unlinked person messages the bot, links open in Atum's embedded side
pane right next to the native Atum chat. Follow these rules so linking feels
native and fails cleanly:

- **Throttle and freeze pre-account welcomes:** Gate repeated unlinked signup
  prompts with a cooldown and sliding-window cap, emit the single-use link as a
  labeled `reply_markup` URL button (never pasted raw in text), and freeze the
  minted link and message body into the durable job before first dispatch so
  retries reuse the exact same body and `X-Atum-Idempotency-Key`.
- **Never redirect link completion to your standalone web `/chat`:** After
  committing the binding, send a best-effort confirmation message directly in
  the Atum chat (with a stable key such as `linked:<bindingId>`) and return a
  `200` confirmation page telling the person they can close the tab and
  continue chatting in Atum. Redirecting to `/chat` opens a duplicate web chat
  beside Atum's native chat.
- **Never derive redirect origins from `req.url` / `req.nextUrl.origin`:**
  Containers behind reverse proxies commonly bind `0.0.0.0:3000` or `localhost`,
  producing broken sign-in redirects. Always construct redirect URLs from an
  explicit configured `https://` public origin environment variable.
- **Keep standalone status and error pages dark-mode-safe:** Use
  `renderAtumLinkStatusPage(...)` from `@anka-ventures/expert-atum/bot-api` (or
  set `<meta name="color-scheme" content="light dark">` with `Canvas`/`CanvasText`
  styling, `robots: noindex`, `cache-control: private, no-store`, and
  `referrer-policy: no-referrer`) so link error and confirmation pages stay
  legible in both light and dark Atum themes. Include a sanitized diagnostic
  code header (never raw stack traces or tokens) so operators can distinguish
  invalid links, replays, conflicts, and backend failures.

### Go-live checklist for coding agents

Before handing off an existing app integrated into Atum, verify these
cross-layer failure modes that unit tests alone often miss:

1. **Backend and schema deploy together with web:** When web calls a separate
   backend/CMS to redeem bindings, confirm both services are deployed, explicit
   production migrations add any new identity column and unique index (do not
   assume ORM auto-sync runs in production), and any scoped internal API token
   has been granted permission for the binding-redemption endpoint.
2. **Public reader routes return HTTP `200` without login:** Routes declared
   with `session: "none"` must render directly with no auth redirect; keep only
   session-required routes in `session_route_ids`.
3. **Manifest promotion is required for side-panel UI:** Checking `surface.json`
   and `/reader/*` into the app repository does not expose side-panel buttons,
   `+` composer actions, or starter chips until the version is submitted,
   reviewed, and promoted on Atum.

## Panel launches and reader routes

Redeem the launch code server-side (`H1`, `H2`). Verify the signed launch's issuer, audience,
app, version, expiry, subject and declared route before establishing a session.
For a Bot API panel launch, also verify the bot identity, current binding
revision and platform launch authorization. Select destinations through the
app's registered route table. Use `readAtumStartParam(location.hash)` from the
Bot API entry point to read an optional opaque navigation hint. Map recognized
values to local destinations and check ownership of each resource when loading it.

An app offering commerce-free readers can register a dedicated route and URL
tree per reader. For example, register `workspace-reader` at
`/reader/workspace` and keep detail, onboarding, back and legal navigation
inside approved destinations. Render the reader restrictions on direct visits
too. Preserve the restriction across a verified reader session and enforce it
on server-side checkout and purchase handlers. The host owns its catalog and
the list of approved destinations.

## Native intake and account-link changes

For a registration declaring `atum.app-intake-direct/1`, serve the provider
form at `/api/atum/native-intake/v1`. Verify the scoped intake bearer with
Atum on each GET and POST. Match the app version, registered origin, unexpired
session and current link. Localize the app-defined fields and version their
schema. Return the current form with HTTP 409 when a submission uses an old
revision. Recheck the grant immediately before committing and fence the local
write against the verified installation, pairwise subject and link epoch.
Attest completion to Atum after the save, with a receipt for that binding.
Keep answers in the app. Recover a lost completion response by looking up the
saved profile under a fresh verified grant.

Maintain separate controls for issuing new account-link claims and consuming
authenticated lifecycle callbacks. A registration cutover can pause issuance
before reserving claims and continue processing existing redemptions, unlink
events and reconciliation. These flows use the host's authorization, durable
storage and registration settings.
