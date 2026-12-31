import { randomBytes } from "node:crypto";

import {
  ATUM_ID_RP_BINDING_COOKIE,
  AtumIdError,
  createAtumIdClient,
  type AtumIdAuthorizationTransaction,
  type AtumIdClient,
  type AtumIdClientConfig,
  type AtumIdLinkCompleteReceipt,
  type AtumIdVerifiedClaims,
} from "@anka-ventures/expert-atum-id";

export interface StarterAtumIdTransactionStore {
  put(transaction: AtumIdAuthorizationTransaction): Promise<void> | void;
  consumeAtomic(
    state: string,
    browserBindingId: string,
  ): Promise<
    | { readonly status: "ok"; readonly transaction: AtumIdAuthorizationTransaction }
    | { readonly status: "unknown" | "binding_mismatch" | "spent" | "expired" }
  >;
}

export class InMemoryAtumIdTransactionStore implements StarterAtumIdTransactionStore {
  private readonly entries = new Map<
    string,
    { readonly transaction: AtumIdAuthorizationTransaction; spent: boolean }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  put(transaction: AtumIdAuthorizationTransaction): void {
    this.entries.set(transaction.state, { transaction, spent: false });
  }

  async consumeAtomic(
    state: string,
    browserBindingId: string,
  ): Promise<
    | { readonly status: "ok"; readonly transaction: AtumIdAuthorizationTransaction }
    | { readonly status: "unknown" | "binding_mismatch" | "spent" | "expired" }
  > {
    const entry = this.entries.get(state);
    if (!entry) return { status: "unknown" };
    if (entry.transaction.browserBindingId !== browserBindingId) {
      return { status: "binding_mismatch" };
    }
    if (entry.spent) return { status: "spent" };
    if (entry.transaction.expiresAt <= this.now()) return { status: "expired" };
    entry.spent = true;
    return { status: "ok", transaction: entry.transaction };
  }
}

export interface StarterAtumIdPendingClaim {
  readonly claimId: string;
  readonly claimToken: string;
}

export interface CreateStarterAtumIdRoutesOptions {
  /** Exact HTTPS origin of your web app (e.g. `https://your-app.example`). */
  readonly appOrigin: string;
  readonly clientConfig: AtumIdClientConfig;
  readonly transactions: StarterAtumIdTransactionStore;
  /**
   * Approved local destination keys mapped to fixed relative paths.
   * Never redirect to an arbitrary URL from query parameters.
   */
  readonly destinations?: Readonly<Record<string, string>> | undefined;
  /**
   * Application-owned handler for returning `linked` accounts.
   * Must verify active local link at exact `claims.atum_link_epoch` before issuing a session.
   */
  readonly onLinkedSignIn: (input: {
    readonly claims: Extract<AtumIdVerifiedClaims, { atum_link_state: "linked" }>;
    readonly tokenFingerprint: string;
  }) => Promise<{ readonly redirectPath: string; readonly setCookie?: string }>;
  /**
   * Application-owned handler for `never_linked` accounts: reserves a local account,
   * creates a server-to-server `atum.claims/2` claim bound to `claims.atum_link_attempt`,
   * and returns `{ claimId, claimToken }` so the route can call `completeLink`.
   *
   * Remember: a completion receipt alone never mints a session. Wait for the signed
   * `atum.app-lifecycle/2` `claim.redeemed` webhook at `receipt.linkEpoch`.
   */
  readonly createBoundClaimForNewAccount: (input: {
    readonly claims: Extract<AtumIdVerifiedClaims, { atum_link_state: "never_linked" }>;
    readonly tokenFingerprint: string;
  }) => Promise<StarterAtumIdPendingClaim>;
  /** Called after `completeLink` succeeds to record pending lifecycle delivery. */
  readonly onLinkCompleted: (input: {
    readonly claims: Extract<AtumIdVerifiedClaims, { atum_link_state: "never_linked" }>;
    readonly receipt: AtumIdLinkCompleteReceipt;
  }) => Promise<{ readonly redirectPath: string }>;
  /** Called for `unlinked` accounts (must reauthenticate locally and explicitly reconnect). */
  readonly onUnlinkedAccount?: (input: {
    readonly claims: Extract<AtumIdVerifiedClaims, { atum_link_state: "unlinked" }>;
  }) => Promise<{ readonly redirectPath: string }>;
}

export interface StarterAtumIdRoutes {
  readonly client: AtumIdClient;
  readonly startPost: (request: Request) => Promise<Response>;
  readonly callbackGet: (request: Request) => Promise<Response>;
}

function readHostBindingCookie(request: Request): {
  readonly value: string | null;
  readonly duplicate: boolean;
} {
  const raw = request.headers.get("cookie");
  if (!raw) return { value: null, duplicate: false };
  const matches: string[] = [];
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === ATUM_ID_RP_BINDING_COOKIE) {
      matches.push(part.slice(eq + 1).trim());
    }
  }
  if (matches.length === 0) return { value: null, duplicate: false };
  if (matches.length > 1) return { value: null, duplicate: true };
  return { value: matches[0] || null, duplicate: false };
}

function cleanRedirect(location: string, setCookie?: string): Response {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(null, { status: 303, headers });
}

/**
 * Framework-free `Request`/`Response` server routes illustrating Log in with Atum:
 * - `POST /auth/atum/start`: exact Origin check, `__Host-atum-id-rp` browser handle, server transaction
 * - `GET /auth/atum/callback`: atomic transaction spend, RFC 9207 `iss` check, ES256 `private_key_jwt` exchange,
 *   and authenticated `completeLink` for `never_linked` accounts
 */
export function createStarterAtumIdRoutes(
  options: CreateStarterAtumIdRoutesOptions,
): StarterAtumIdRoutes {
  const client = createAtumIdClient(options.clientConfig);
  const destinations: Readonly<Record<string, string>> = options.destinations ?? {
    home: "/",
    login: "/login",
    pending: "/login/pending",
    reconnect: "/login/reconnect",
    error: "/login?error=atum_id_failed",
  };

  const startPost = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    if (request.headers.get("origin") !== options.appOrigin) {
      return new Response(JSON.stringify({ error: "origin_mismatch" }), {
        status: 403,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }

    const form = new URLSearchParams(await request.text());
    const rawIntent = form.get("intent") ?? "sign_in";
    const intent = rawIntent === "create_account" ? "create_account" : "sign_in";
    const rawDest = form.get("destination") ?? "home";
    const destination = rawDest in destinations ? rawDest : "home";

    const existing = readHostBindingCookie(request);
    if (existing.duplicate) {
      return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    }
    const browserBindingId = existing.value ?? randomBytes(32).toString("base64url");

    const { authorizationUrl, transaction } = await client.beginAuthorization({
      intent,
      destination,
      browserBindingId,
    });
    await options.transactions.put(transaction);

    return cleanRedirect(
      authorizationUrl,
      `${ATUM_ID_RP_BINDING_COOKIE}=${browserBindingId}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
    );
  };

  const callbackGet = async (request: Request): Promise<Response> => {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { allow: "GET" } });
    }
    const cookie = readHostBindingCookie(request);
    try {
      const result = await client.handleCallback({
        request,
        browserBindingId: cookie.value,
        duplicateBrowserBindingCookie: cookie.duplicate,
        consumeTransaction: (state, binding) => options.transactions.consumeAtomic(state, binding),
      });

      if (result.claims.atum_link_state === "linked") {
        const outcome = await options.onLinkedSignIn({
          claims: result.claims,
          tokenFingerprint: result.tokenFingerprint,
        });
        return cleanRedirect(outcome.redirectPath, outcome.setCookie);
      }

      if (result.claims.atum_link_state === "unlinked") {
        const outcome = options.onUnlinkedAccount
          ? await options.onUnlinkedAccount({ claims: result.claims })
          : { redirectPath: destinations.reconnect ?? "/login/reconnect" };
        return cleanRedirect(outcome.redirectPath);
      }

      // never_linked: create bound atum.claims/2 claim server-side and call POST /link/complete
      const pending = await options.createBoundClaimForNewAccount({
        claims: result.claims,
        tokenFingerprint: result.tokenFingerprint,
      });
      const receipt = await client.completeLink({
        accessToken: result.accessToken,
        claimId: pending.claimId,
        claimToken: pending.claimToken,
      });
      const outcome = await options.onLinkCompleted({
        claims: result.claims,
        receipt,
      });
      return cleanRedirect(outcome.redirectPath);
    } catch (error) {
      if (error instanceof AtumIdError && error.status === 405) {
        return new Response(null, { status: 405, headers: { allow: "GET" } });
      }
      return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    }
  };

  return Object.freeze({ client, startPost, callbackGet });
}
