import type { IncomingMessage, ServerResponse } from "node:http";
import { AppLaunchCodeSchema } from "@atum-platform/app-protocol";

/**
 * S1 protected launch handler — intentionally CLOSED until @atum-platform/app-protocol >= 0.2.0
 * ships launch verifiers in Slice S2. Never mints a session cookie or fakes verification.
 */
export function handleLaunch(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const code = url.searchParams.get("code");

  if (!code || !AppLaunchCodeSchema.safeParse(code).success) {
    res.writeHead(400, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        ok: false,
        error: "invalid_launch_code",
        message: "Missing or malformed launch code.",
      }),
    );
    return;
  }

  res.writeHead(503, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(
    JSON.stringify({
      ok: false,
      error: "launch_verification_unavailable",
      message:
        "Protected launch verification is closed in S1 until @atum-platform/app-protocol >= 0.2.0 ships in S2.",
    }),
  );
}
