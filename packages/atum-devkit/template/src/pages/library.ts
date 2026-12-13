import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Protected route — closed in S1 until verified sessions ship with
 * @atum-platform/app-protocol >= 0.2.0 in S2.
 */
export function handleLibraryPage(_req: IncomingMessage, res: ServerResponse): void {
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
}
