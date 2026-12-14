import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "./config.ts";
import type { AppStore } from "./store.ts";

const OPAQUE_DIGEST_RE = /^[A-Za-z0-9_-]{43}$/u;

export interface LinkRuntime {
  handleAuthorize(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleReturn(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(body));
}

function writeHtml(res: ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
      `<body data-atum-link-return="true">${body}</body></html>`,
  );
}

function hashAccountRef(rawAccountId: string): string {
  return createHash("sha256").update(rawAccountId, "utf8").digest("base64url");
}

function wantsJson(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("application/json");
}

/** For first link, supply the account from the host's authenticated sign-in session. */
export type ResolveAccount = (req: IncomingMessage) => string | null;

export function createLinkRuntime(config: AppConfig, store: AppStore, resolveAccount?: ResolveAccount): LinkRuntime {
  const primaryReturnPath = config.returnPaths[0] ?? "/atum/callback";
  const returnUri = new URL(primaryReturnPath, config.appOrigin).href;

  async function handleAuthorize(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    if (!config.claimBearer) {
      writeJson(res, 503, { error: "claim_credential_unconfigured" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sessionState = store.readSessionFromRequest(req);
    const accountId = resolveAccount
      ? resolveAccount(req)
      : sessionState.kind === "linked" ? sessionState.binding.accountId : null;

    // Unauthenticated GET without an active app account redirects same-origin to the app's
    // own account/sign-in page rather than minting a claim or redirecting off-origin.
    if (!accountId) {
      if (wantsJson(req)) {
        writeJson(res, 401, { error: "authentication_required" });
        return;
      }
      res.writeHead(302, {
        Location: "/account",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }

    const externalAccountRefHash = hashAccountRef(`${config.appId}:${accountId}`);
    // Shell /link/start sends `attempt` for both profiles, and explicitly
    // requests /2 for Matrix. Never downgrade an invalid bound attempt.
    const profile = url.searchParams.get("claim_profile");
    const linkAttempt = url.searchParams.get("attempt") ?? url.searchParams.get("link_attempt");
    const isBound = profile === "atum.claims/2" || url.searchParams.has("link_attempt");
    if ((profile !== null && profile !== "atum.claims/1" && profile !== "atum.claims/2") ||
        (isBound && (!linkAttempt || !OPAQUE_DIGEST_RE.test(linkAttempt)))) {
      writeJson(res, 400, { error: "invalid_claim_request" });
      return;
    }

    const claimRequestBody = isBound
      ? {
          profile: "atum.claims/2",
          external_account_ref_hash: externalAccountRefHash,
          idempotency_key: `claim_${randomUUID()}`,
          ttl_seconds: 300,
          return_uri: returnUri,
          link_attempt: linkAttempt,
        }
      : {
          profile: "atum.claims/1",
          external_account_ref_hash: externalAccountRefHash,
          idempotency_key: `claim_${randomUUID()}`,
          ttl_seconds: 300,
          return_uri: returnUri,
        };

    const claimUrl = `${config.claimTransportUrl}/api/platform/identity/claims`;
    let upstream: Response;
    try {
      upstream = await fetch(claimUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.claimBearer}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(claimRequestBody),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      writeJson(res, 502, { error: "claim_platform_unreachable" });
      return;
    }

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await upstream.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    if (upstream.status !== 201 || !payload) {
      writeJson(res, upstream.status >= 400 ? upstream.status : 502, {
        error: typeof payload?.error === "string" ? payload.error : "claim_create_failed",
      });
      return;
    }

    const claimId = typeof payload.claim_id === "string" ? payload.claim_id : "";
    const claimToken = typeof payload.claim_token === "string" ? payload.claim_token : "";
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : "";
    const redemptionUri = typeof payload.redemption_uri === "string" ? payload.redemption_uri : "";

    const redirectTarget = URL.parse(redemptionUri);
    if (!claimId || !OPAQUE_DIGEST_RE.test(claimToken) || !redirectTarget ||
        redirectTarget.protocol !== "https:" || redirectTarget.username || redirectTarget.password ||
        redirectTarget.search || redirectTarget.hash || payload.profile !== claimRequestBody.profile) {
      writeJson(res, 502, { error: "claim_response_invalid" });
      return;
    }

    store.recordPendingClaim({
      claimId,
      accountId,
      externalAccountRefHash,
      returnUri,
      expiresAt,
      createdAt: new Date().toISOString(),
    });

    // The Shell consumes and immediately clears the fragment. The token
    // must never travel in HTTP request targets, logs or referrers.
    redirectTarget.hash = claimToken;

    if (wantsJson(req)) {
      writeJson(res, 201, {
        claim_id: claimId,
        redemption_url: redirectTarget.href,
        expires_at: expiresAt,
      });
      return;
    }

    res.writeHead(302, {
      Location: redirectTarget.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
  }

  async function handleReturn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") {
      writeJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const status = url.searchParams.get("status")?.trim() || "completed";
    const claimId = url.searchParams.get("claim_id")?.trim() || null;
    const knownClaim = claimId ? store.pendingClaims.get(claimId) ?? null : null;

    if (wantsJson(req)) {
      writeJson(res, 200, {
        ok: true,
        status,
        claim_id: claimId,
        known_claim: Boolean(knownClaim),
      });
      return;
    }

    writeHtml(
      res,
      200,
      "Atum Account Link",
      `<main><h1>Atum Account Link</h1><p data-atum-link-status="${status === "cancelled" ? "cancelled" : "completed"}">` +
        `Status: ${status === "cancelled" ? "cancelled" : "completed"}. You may return to Atum.</p></main>`,
    );
  }

  return { handleAuthorize, handleReturn };
}
