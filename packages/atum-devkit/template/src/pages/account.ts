import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Account management route — refuses unauthenticated access with 401 while
 * rendering the guest state (linked/disconnected/expired states require S2).
 */
export function handleAccountPage(_req: IncomingMessage, res: ServerResponse): void {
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
