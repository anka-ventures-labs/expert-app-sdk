import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Protected iOS-reviewed reader — closed in S1 until verified sessions ship
 * with @atum-platform/app-protocol >= 0.2.0 in S2. Contains zero off-origin
 * or commerce links.
 */
export function handleLibraryReaderPage(_req: IncomingMessage, res: ServerResponse): void {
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
}
