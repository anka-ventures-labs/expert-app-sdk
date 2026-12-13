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
 * Settings route — renders guest, linked, disconnected, and expired states
 * with zero off-origin or commerce links and zero protected data outside a linked session.
 */
export function handleSettingsPage(
  req: IncomingMessage,
  res: ServerResponse,
  store: AppStore,
): void {
  const state = store.readSessionFromRequest(req);

  if (state.kind === "linked") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Settings</title>
</head>
<body>
  <main data-atum-route="settings" data-atum-account-state="linked" data-atum-protected-content="true">
    <h1>Settings</h1>
    <p>Preferences for ${escapeHtml(state.binding.displayLabel)}.</p>
    <p data-atum-protected-marker="${escapeHtml(state.binding.protectedMarker)}">${escapeHtml(state.binding.protectedMarker)}</p>
    <p><a href="/account">Account</a> · <a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
    return;
  }

  if (state.kind === "disconnected") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Settings (Disconnected)</title>
</head>
<body>
  <main data-atum-route="settings" data-atum-account-state="disconnected">
    <h1>Settings unavailable (Disconnected)</h1>
    <p>Your Atum account link is disconnected. Reconnect from Atum to update preferences.</p>
    <p><a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
    return;
  }

  if (state.kind === "expired") {
    res.writeHead(401, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Settings (Session Expired)</title>
</head>
<body>
  <main data-atum-route="settings" data-atum-account-state="expired">
    <h1>Session expired</h1>
    <p>Your {{APP_NAME}} session has expired. Relaunch from Atum to adjust settings.</p>
    <p><a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
    return;
  }

  res.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Settings (Guest)</title>
</head>
<body>
  <main data-atum-route="settings" data-atum-account-state="guest">
    <h1>Settings</h1>
    <p>Guest mode: link your {{APP_NAME}} account from Atum to customize preferences.</p>
    <p><a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
}
