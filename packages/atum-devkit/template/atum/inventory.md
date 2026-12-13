# {{APP_NAME}} — Atum Pages and Actions Inventory

Complete this inventory before editing declarations or requesting registration.

## Declared routes

| Route ID | Source file | Label | Icon | Path | Required account state | Side effects | Commerce exposure | Atum placement | Verification step |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `chat` | `src/pages/chat.ts` | Chat | `chat-circle` | `/chat` | Guest or linked | None (read-only landing) | None | `panel_menu` | Open `/chat`, confirm welcome guidance and zero off-origin links. |
| `library` | `src/pages/library.ts` | Library | `book-open-text` | `/library` | Linked session | Reads user library items | None | `panel_menu`, `composer_actions` | Unauthenticated visit refuses (`401`, zero protected data); verified launch opens library. |
| `library-reader` | `src/pages/library-reader.ts` | Library Reader | `book-open` | `/reader/library` | Linked session | Read-only iOS-reviewed view | None (commerce-free reader) | iOS-reviewed variant of `library` | Under valid reviewed session returns `200` with restriction banner; zero commerce/off-origin links. |
| `account` | `src/pages/account.ts` | Account | `user-circle` | `/account` | Linked session (renders guest, linked, disconnected, expired states) | Account link status view | None | `panel_menu` (`manage.account_route_id`) | Renders guest (`401`), linked (`200`), disconnected (`200`), and expired (`401`) states cleanly. |
| `settings` | `src/pages/settings.ts` | Settings | `gear` | `/settings` | Linked session (renders guest, linked, disconnected, expired states) | App preference view | None | `panel_menu` (`manage.settings_route_id`) | Renders guest (`401`), linked (`200`), disconnected (`200`), and expired (`401`) states cleanly. |

## Held back and omitted destinations

| Destination | Reason held back |
| --- | --- |
| `/billing` (checkout and plan upgrades) | Commerce surface excluded from Atum iOS-reviewed projection; handled on the app's own web checkout flow. |
| `/admin` (internal operator diagnostics) | Internal operator tool with no end-user workflow in Atum. |
