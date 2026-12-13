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
 * Account management route — renders guest, linked, disconnected, and expired states
 * with zero off-origin or commerce links and zero protected data outside a linked session.
 */
export function handleAccountPage(req: IncomingMessage, res: ServerResponse, store: AppStore): void {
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
  <title>{{APP_NAME}} — Account</title>
</head>
<body>
  <main data-atum-route="account" data-atum-account-state="linked" data-atum-protected-content="true">
    <h1>Account</h1>
    <p>Linked account: ${escapeHtml(state.binding.displayLabel)} (revision ${state.binding.bindingRevision}).</p>
    <p data-atum-protected-marker="${escapeHtml(state.binding.protectedMarker)}">${escapeHtml(state.binding.protectedMarker)}</p>
    <p><a href="/settings">Settings</a> · <a href="/chat">Return to Chat</a></p>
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
  <title>{{APP_NAME}} — Account (Disconnected)</title>
</head>
<body>
  <main data-atum-route="account" data-atum-account-state="disconnected">
    <h1>Account disconnected</h1>
    <p>Your Atum link was disconnected. Reconnect from Atum to restore linked access.</p>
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
  <title>{{APP_NAME}} — Account (Session Expired)</title>
</head>
<body>
  <main data-atum-route="account" data-atum-account-state="expired">
    <h1>Session expired</h1>
    <p>Your {{APP_NAME}} session has expired. Relaunch from Atum to continue.</p>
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
  <title>{{APP_NAME}} — Account (Guest)</title>
</head>
<body>
  <main data-atum-route="account" data-atum-account-state="guest">
    <h1>Account</h1>
    <p>Guest mode: sign in or link your {{APP_NAME}} account from Atum to manage account details.</p>
    <p><a href="/chat">Return to Chat</a></p>
  </main>
</body>
</html>
`);
}
