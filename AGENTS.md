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

## New Atum app in one pass

1. Scaffold with `atum-app init <dir> --bootstrap-dir <dir>` (using a bundle
   built once via `node scripts/build-devkit-bootstrap.mjs --out <dir>` before npm).
2. Walk the real product and fill `atum/inventory.md` with one row per declared
   route plus held-back destinations (`S8`).
3. Edit `atum/surface.json`, `atum/about.json`, `atum/manage.json`,
   `atum/panel.json`, `atum/launch.json`, and `atum/look/` to match the real routes.
4. Implement the pages, launch/lifecycle handlers, and Bot API webhook handler
   (using `createAtumBotClient` from `@anka-ventures/expert-atum/bot-api`).
5. Run `npm run atum:verify` until all L2 checks (`S1`–`S10`, `H1`–`H8`) pass
   with zero failures and zero unavailable checks.
6. Commit cleanly, re-run `npm run atum:verify` on the clean commit, and run
   `npm run atum:handoff` to emit the strict `atum.app-submission/1` bundle
   under `atum/submission/`.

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
