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
 * Protected Library route — requires an active, linked Atum session.
 * Unauthenticated, expired, or disconnected requests receive 401 with zero protected data.
 */
export function handleLibraryPage(req: IncomingMessage, res: ServerResponse, store: AppStore): void {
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
  <title>{{APP_NAME}} — Library (Sign in required)</title>
</head>
<body>
  <main data-atum-route="library" data-atum-access="refused">
    <h1>Sign in required</h1>
    <p>An authenticated Atum launch session is required to open Library.</p>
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
  <title>{{APP_NAME}} — Library</title>
</head>
<body>
  <main data-atum-route="library" data-atum-access="granted" data-atum-protected-content="true">
    <h1>Library</h1>
    <p>Signed in as ${escapeHtml(state.binding.displayLabel)}.</p>
    <section data-atum-protected-marker="${escapeHtml(state.binding.protectedMarker)}">
      <h2>Saved items</h2>
      <p>${escapeHtml(state.binding.protectedMarker)}</p>
    </section>
    <nav>
      <a href="/reader/library">Open iOS-reviewed reader</a>
      <a href="/account">Account</a>
      <a href="/settings">Settings</a>
    </nav>
  </main>
</body>
</html>
`);
}
