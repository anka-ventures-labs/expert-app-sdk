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

/** Server-only. Only the one-time CSRF value belongs in the confirmation form. */
export interface StarterAtumIdPendingChoice {
  readonly browserBindingId: string;
  readonly csrf: string;
  readonly expiresAt: number;
  readonly claims: Extract<AtumIdVerifiedClaims, { atum_link_state: "never_linked" }>;
  readonly tokenFingerprint: string;
  readonly accessToken: string;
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
  /** Keep the verified transaction server-side and offer existing sign-in or new account. */
  readonly savePendingChoice: (choice: StarterAtumIdPendingChoice) => Promise<void>;
  /** Atomically match both values and consume this unexpired choice once. */
  readonly consumePendingChoice: (
    csrf: string, browserBindingId: string,
  ) => Promise<StarterAtumIdPendingChoice | null>;
  /**
   * Recheck the app session and conflicts, record the authenticated choice for the
   * exact reservation and verified attempt, then create a bound claim. This handler
   * runs only on the explicit confirmation POST. It reserves a local account,
   * creates a server-to-server `atum.claims/2` claim bound to `claims.atum_link_attempt`,
   * and returns `{ claimId, claimToken }` so the route can call `completeLink`.
   *
   * Remember: a completion receipt alone never mints a session. Wait for the signed
   * `atum.app-lifecycle/2` `claim.redeemed` webhook at `receipt.linkEpoch`.
   */
  readonly createBoundClaimForNewAccount: (input: {
    readonly request: Request;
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
  readonly confirmNewAccountPost: (request: Request) => Promise<Response>;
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
 *   and a pending choice for `never_linked` accounts
 * - `POST /auth/atum/confirm`: explicit new-account choice and authenticated `completeLink`
 */
export function createStarterAtumIdRoutes(
  options: CreateStarterAtumIdRoutesOptions,
): StarterAtumIdRoutes {
  const client = createAtumIdClient(options.clientConfig);
  const now = options.clientConfig.now ?? Date.now;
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
    const intent = form.get("intent");
    const rawDest = form.get("destination") ?? "home";
    if ((intent !== "sign_in" && intent !== "create_account") ||
        form.size !== (form.has("destination") ? 2 : 1) ||
        !Object.hasOwn(destinations, rawDest)) {
      return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    }

    const existing = readHostBindingCookie(request);
    if (existing.duplicate) {
      return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    }
    const browserBindingId = existing.value ?? randomBytes(32).toString("base64url");

    const { authorizationUrl, transaction } = await client.beginAuthorization({
      intent,
      destination: rawDest,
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
      let transactionExpiry = 0;
      const result = await client.handleCallback({
        request,
        browserBindingId: cookie.value,
        duplicateBrowserBindingCookie: cookie.duplicate,
        consumeTransaction: async (state, binding) => {
          const consumed = await options.transactions.consumeAtomic(state, binding);
          if (consumed.status === "ok") transactionExpiry = consumed.transaction.expiresAt;
          return consumed;
        },
      });
      if (transactionExpiry <= now()) return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");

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

      // A verified callback (even with create_account intent) is not app consent.
      if (!cookie.value) return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
      await options.savePendingChoice({
        browserBindingId: cookie.value,
        csrf: randomBytes(32).toString("base64url"),
        expiresAt: Math.min(transactionExpiry, result.claims.exp * 1_000, now() + result.expiresIn * 1_000),
        claims: result.claims,
        tokenFingerprint: result.tokenFingerprint,
        accessToken: result.accessToken,
      });
      return cleanRedirect(destinations.choice ?? "/login/choose");
    } catch (error) {
      if (error instanceof AtumIdError && error.status === 405) {
        return new Response(null, { status: 405, headers: { allow: "GET" } });
      }
      return cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    }
  };

  const confirmNewAccountPost = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    const cookie = readHostBindingCookie(request);
    const refuse = () => cleanRedirect(destinations.error ?? "/login?error=atum_id_failed");
    if (request.headers.get("origin") !== options.appOrigin || !cookie.value || cookie.duplicate) {
      return refuse();
    }
    try {
      const form = new URLSearchParams(await request.text());
      const csrf = form.get("csrf");
      if (form.size !== 2 || form.get("decision") !== "create_account" ||
          !csrf || !/^[A-Za-z0-9_-]{43}$/u.test(csrf)) return refuse();
      const choice = await options.consumePendingChoice(csrf, cookie.value);
      if (!choice || choice.csrf !== csrf || choice.browserBindingId !== cookie.value ||
          choice.expiresAt <= now()) return refuse();
      const pending = await options.createBoundClaimForNewAccount({
        request,
        claims: choice.claims,
        tokenFingerprint: choice.tokenFingerprint,
      });
      const receipt = await client.completeLink({
        accessToken: choice.accessToken,
        claimId: pending.claimId,
        claimToken: pending.claimToken,
      });
      const outcome = await options.onLinkCompleted({
        claims: choice.claims,
        receipt,
      });
      return cleanRedirect(outcome.redirectPath);
    } catch {
      return refuse();
    }
  };

  return Object.freeze({ client, startPost, callbackGet, confirmNewAccountPost });
}
