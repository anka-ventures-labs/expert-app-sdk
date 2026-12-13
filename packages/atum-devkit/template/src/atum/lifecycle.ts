import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * S1 lifecycle callback handler — intentionally CLOSED until @atum-platform/app-protocol >= 0.2.0
 * ships lifecycle verifiers in Slice S2.
 */
export function handleLifecycle(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(503, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(
    JSON.stringify({
      ok: false,
      error: "lifecycle_verification_unavailable",
      message:
        "Lifecycle event verification is closed in S1 until @atum-platform/app-protocol >= 0.2.0 ships in S2.",
    }),
  );
}
