import type { IncomingMessage, ServerResponse } from "node:http";

export function handleChatPage(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{{APP_NAME}} — Chat</title>
</head>
<body>
  <main data-atum-route="chat">
    <h1>{{APP_NAME}}</h1>
    <p>Welcome to {{APP_NAME}}. Start a conversation or open a route from the Atum panel.</p>
    <nav aria-label="App navigation">
      <a href="/account">Account</a>
      <a href="/settings">Settings</a>
    </nav>
  </main>
</body>
</html>
`);
}
