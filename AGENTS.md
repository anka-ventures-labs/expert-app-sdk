# Expert App SDK contributor guidance

Read [CONTRIBUTING.md](CONTRIBUTING.md) for verification commands and
[architecture](docs/app-platform-architecture.md) for package boundaries.

For every new or updated Atum integration, first follow
[Discover the app’s pages and actions](docs/atum-app-integration.md#discover-the-apps-pages-and-actions)
and [Account, settings and about](docs/atum-app-integration.md#account-settings-and-about).
Trace the app’s real pages, buttons, account, settings and about surfaces,
record what belongs in Atum and why, and test the resulting menu, composer
actions, chat controls and management surfaces. Include the inventory, covering
account, settings, about and any omitted or blocked destinations, in the
handoff.

Every app defines its screens and bot actions with `defineAppCapabilities`, runs
them through the action executor and checks each reply with the server-truth
guard. Follow [App capabilities and actions](docs/app-capabilities.md), and treat
Atum side-panel context as an untrusted hint.

## New Atum app in one pass

1. Scaffold with `atum-app init <dir> --bootstrap-dir <dir>` (`--profile account-linking`
   or `--profile chat-only`, emitting `atum.app-submission/2` by default; pass
   `--submission-version 1` only for legacy `/1` projects). Build the pre-npm bundle
   once via `node scripts/build-devkit-bootstrap.mjs --out <dir>`.
2. Walk the real product and fill `atum/inventory.md` with one row per declared
   route plus held-back destinations (`S8`).
3. Edit `atum/app.json`, `atum/icon.png`, `atum/surface.json`, `atum/about.json`,
   `atum/manage.json`, `atum/panel.json`, `atum/launch.json`, and `atum/look/` to
   match the real routes.
   - **Light + dark Look Packs are optional but encouraged:** declare paired light
     and dark fields (`accent.dark`, `chat.background.dark`, `chat.tokens_dark`,
     `panel.background.dark`, `panel.chrome.dark`, `panel.page_base.dark`) so your
     app matches Atum shell's light and dark themes cleanly. `chat.tokens_dark` is
     backwards-compatible and falls back to `chat.tokens` on older clients or when
     omitted. Follow the **Desktop panel Connect-button contrast rule**:
     `#FFFFFF` on `accent.dark >= 4.5:1` and `accent.dark` vs dark panel worst-pixel
     `>= 3:1` (plus WCAG AA `>= 4.5:1` for all token foreground/background pairs).
4. Implement the pages, launch/lifecycle/link handlers (for `account-linking`), and
   Bot API webhook handler (using `createAtumBotClient` from
   `@anka-ventures/expert-atum/bot-api`).
   - **Stale-chip refresh is opt-in** (`ATUM_CHIP_REFRESH_ENABLED=1` in the starter).
     A subscribed app registers its webhook with `chip_refresh` through
     `setWebhook` and reports every link and unlink through `reportBinding` with a
     `reportSeq` that only ever increases per person. Its handler answers `200`
     only after it read a link for the chat, `410` when the chat holds no link, and
     `503` when the lookup fails or the feature is off. It never sends a message,
     never records presence, and never publishes `[]` on `never_set`. See
     [Refreshing stale chips](docs/atum-app-integration.md#refreshing-stale-chips).
5. Run `npm run atum:verify` until all L2 checks (`S1`–`S10`, `H1`–`H8`, plus `H9`
   when the app subscribes to `chip_refresh`) pass with zero failures and zero
   unavailable checks.
6. Commit cleanly, re-run `npm run atum:verify` on the clean commit, run
   `npm run atum:handoff` to emit the strict `atum.app-submission-bundle/2`
   (or `/1` for existing `/1` projects) bundle under `atum/submission/`, and submit
   with `atum-app submit`, `atum-app verify-domain`, and `atum-app status`.

- Keep packages independently installable. The core runtime must install and
  import without Atum. Keep protocol integration in the Atum adapter.
- Applications own authentication, authorization, identity, consent, context,
  policies, storage, tools, payments and transport credentials.
- Preserve replay of saved replies and durable checkpoints. An uncertain
  outcome requires reconciliation before another side effect is attempted.
- Use synthetic fixtures. Keep credentials, customer data, private prompts and
  operational logs out of the repository.
- `release/app-protocol` holds the reviewed `@atum-platform/app-protocol`
  source outside the npm workspaces. Do not edit it except to export a newly
  reviewed version, and keep `reference.json` in step.
- Document behavior and compatibility changes alongside the code. Follow the
  [release instructions](docs/releasing.md) for npm publication.
