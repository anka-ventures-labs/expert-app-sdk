import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Settings route — refuses unauthenticated access with 401 while rendering the
 * guest state (linked/disconnected/expired states require S2).
 */
export function handleSettingsPage(_req: IncomingMessage, res: ServerResponse): void {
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
