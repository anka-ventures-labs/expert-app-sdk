# AGENTS.md — {{APP_NAME}}

## One-pass Atum integration workflow

1. **Discover first**: walk the real product as a guest and as a linked user. Update
   `atum/inventory.md` with one row per declared route and explicitly list every
   held-back or omitted destination with its reason.
2. **Edit declarations**: keep `atum/app.json`, `atum/icon.png`, `atum/surface.json`,
   `atum/about.json`, `atum/manage.json`, `atum/panel.json`, `atum/launch.json`, and
   `atum/look/` in sync with the real routes. Paired light + dark Look Packs
   (`accent.dark`, `chat.background.dark`, `chat.tokens_dark`) are **optional but
   encouraged** so the app matches Atum's light and dark themes cleanly. Never add
   operator-only keys (`appId`, `web_origin`, launch `audience`/`embed`, `connection`,
   `verification`, `roster`, `specialist`, `agentSources`, etc.).
3. **Implement handlers**: build pages under `src/pages/` and keep Bot API calls routed
   through `@anka-ventures/expert-atum/bot-api` (`createAtumBotClient`). Keep launch
   verification strictly in order (redeem -> verify original bytes -> check binding ->
   reserve provisional -> authorizeLaunch -> activate cookie only on `true`).
   - Wrap linked turn inference with `bot.withTyping(chatId, work)` (4 s renewal, drained
     before `sendMessage`); never emit a late `sendChatAction(typing)` right before
     sending a reply.
   - For browser account-link routes (`/api/atum-bot/link`), build sign-in redirects from
     an explicit public `https://` origin env var (never `req.url` / `req.nextUrl.origin`),
     send a best-effort chat confirmation on success, and return a dark-mode-safe `200`
     confirmation page via `renderAtumLinkStatusPage(...)` instead of redirecting to your
     web `/chat` page.
   - When deploying across separate web and backend/CMS services, ensure DB migrations
     explicitly alter existing tables and internal API tokens have permission for binding
     redemption before go-live.
4. **Verify locally**: run `npm run atum:verify` until all L2 static (`S1`–`S10`) and
   runtime (`H1`–`H8`) checks pass with zero failures and zero unavailable checks.
5. **Handoff**: commit your changes on a clean git tree, re-run `npm run atum:verify`,
   and run `npm run atum:handoff` to emit `atum/submission/` for `app-promote plan --submission`.
