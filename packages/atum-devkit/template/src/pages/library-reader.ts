import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppStore } from "../atum/store.ts";

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

/**
 * Protected iOS-reviewed reader — requires an active, linked Atum session.
 * Renders a clear read-only restriction under a valid reviewed session with
 * zero commerce links and zero off-origin links.
 */
export function handleLibraryReaderPage(
  req: IncomingMessage,
  res: ServerResponse,
  store: AppStore,
): void {
  const state = store.readSessionFromRequest(req);
  if (state.kind !== "linked") {
    res.writeHead(401, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Library Reader (Sign in required)</title>
</head>
<body>
  <main data-atum-route="library-reader" data-atum-access="refused" data-atum-reader="commerce-free">
    <h1>Library Reader</h1>
    <p>Sign in through Atum to view your saved library items in read-only mode.</p>
    <p><a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Library Reader</title>
</head>
<body>
  <main data-atum-route="library-reader" data-atum-access="granted" data-atum-reader="commerce-free" data-atum-reader-restriction="read-only" data-atum-protected-content="true">
    <h1>Library Reader</h1>
    <p data-atum-restriction-notice="true">Read-only mode: purchases and account plan changes are unavailable on this reviewed reader.</p>
    <section data-atum-protected-marker="${escapeHtml(state.binding.protectedMarker)}">
      <h2>Saved items</h2>
      <p>${escapeHtml(state.binding.protectedMarker)}</p>
    </section>
    <nav>
      <a href="/chat">Return to Chat</a>
      <a href="/account">Account</a>
      <a href="/settings">Settings</a>
    </nav>
  </main>
</body>
</html>
`);
}
