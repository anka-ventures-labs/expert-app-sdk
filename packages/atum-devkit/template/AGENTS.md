# AGENTS.md — {{APP_NAME}}

> **S1 notice:** `partial: static checks, webhook and unauthenticated behaviour only`.
> Protected launch/lifecycle handlers are closed until `@atum-platform/app-protocol >= 0.2.0`
> (Slice S2). Do not fabricate verification or bypass refusal responses.

## One-pass Atum integration workflow

1. **Discover first**: walk the real product as a guest and as a linked user. Update
   `atum/inventory.md` with one row per declared route and explicitly list every
   held-back or omitted destination with its reason.
2. **Edit declarations**: keep `atum/surface.json`, `atum/about.json`, `atum/manage.json`,
   `atum/panel.json`, `atum/launch.json`, and `atum/look/` in sync with the real routes.
3. **Implement handlers**: build pages under `src/pages/` and keep Bot API calls routed
   through `@anka-ventures/expert-atum/bot-api` (`createAtumBotClient`). Never write a
   second Bot API client or hardcode private Atum endpoints.
4. **Verify locally**: run `npm run atum:verify` until all L1 checks pass (and all L2
   checks once upgraded to `@atum-platform/app-protocol >= 0.2.0`).
5. **Handoff (S2+)**: once `@atum-platform/app-protocol >= 0.2.0` is installed and all
   checks pass cleanly on a clean git tree, run `npm run atum:handoff`.
