import { randomBytes } from "node:crypto";
import { importJWK, SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import {
  ATUM_ID_RP_BINDING_COOKIE,
  generateClientKeyPair,
} from "@anka-ventures/expert-atum-id";

import {
  createStarterAtumIdRoutes,
  InMemoryAtumIdTransactionStore,
  type StarterAtumIdPendingChoice,
} from "../src/atum-id-routes.js";

const ISSUER = "https://id.atum.example/";
const APP_ORIGIN = "https://starter.example";
const REDIRECT_URI = `${APP_ORIGIN}/auth/atum/callback`;
const CLIENT_ID = "starter-web";
const SUB = `ps_${"z".repeat(43)}`;
const INSTALLATION_ID = "33333333-3333-4333-8333-333333333333";
const CLAIM_ID = "11111111-1111-4111-8111-111111111111";
const CLAIM_TOKEN = "w2DYjezxuCeHY94JbgkVe196vz8GFwFlCw1WvN47_Sc";
const LINK_ATTEMPT = "KuMuGQkkd-jyl6uZDcX-SskHZrJjJvadsZxjOwPxM4A";
const ACCESS_TOKEN = "UDqK8NRUEuv6ZX-Fr9D8m8jsJTv6ILZ_uYIVlKDRlcU";
const AUTH_CODE = "aGuteNtCH99s0r25_TSS0f3N6eOS7xbRm9Q6hMxBYYQ";
const NOW_SEC = 1_798_761_600;

describe("starter Log in with Atum server routes", () => {
  it.each(["sign_in", "create_account"])("requires a separate one-time POST after %s for a never_linked user", async (intent) => {
    const opKey = await generateClientKeyPair({ kid: "op-starter-1" });
    const rpKey = await generateClientKeyPair({ kid: "rp-starter-1" });
    const opPriv = await importJWK(opKey.privateJwk, "ES256");

    let capturedNonce = "";
    let completedEpoch = 0;
    let claimsCreated = 0;
    const choices = new Map<string, StarterAtumIdPendingChoice>();

    const routes = createStarterAtumIdRoutes({
      appOrigin: APP_ORIGIN,
      transactions: new InMemoryAtumIdTransactionStore(() => NOW_SEC * 1_000),
      clientConfig: {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        redirectUri: REDIRECT_URI,
        opJwks: { keys: [opKey.publicJwk] },
        clientPrivateJwk: rpKey.privateJwk,
        now: () => NOW_SEC * 1_000,
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url === `${ISSUER}token`) {
            const idToken = await new SignJWT({
              iss: ISSUER,
              aud: CLIENT_ID,
              sub: SUB,
              iat: NOW_SEC,
              exp: NOW_SEC + 300,
              nonce: capturedNonce,
              atum_installation_id: INSTALLATION_ID,
              atum_link_state: "never_linked",
              atum_link_epoch: 0,
              atum_link_attempt: LINK_ATTEMPT,
            })
              .setProtectedHeader({ alg: "ES256", kid: opKey.kid })
              .sign(opPriv);
            return Response.json({
              access_token: ACCESS_TOKEN,
              token_type: "Bearer",
              expires_in: 300,
              id_token: idToken,
              scope: "openid",
            });
          }
          if (url === `${ISSUER}link/complete`) {
            return Response.json({
              claim_id: CLAIM_ID,
              installation_id: INSTALLATION_ID,
              link_epoch: 1,
            });
          }
          return new Response(null, { status: 404 });
        },
      },
      onLinkedSignIn: async () => ({ redirectPath: "/" }),
      savePendingChoice: async (choice) => { choices.set(choice.csrf, choice); },
      consumePendingChoice: async (csrf, binding) => {
        const choice = choices.get(csrf);
        if (!choice || choice.browserBindingId !== binding) return null;
        choices.delete(csrf);
        return choice;
      },
      createBoundClaimForNewAccount: async ({ claims }) => {
        claimsCreated++;
        expect(claims.atum_link_attempt).toBe(LINK_ATTEMPT);
        return { claimId: CLAIM_ID, claimToken: CLAIM_TOKEN };
      },
      onLinkCompleted: async ({ receipt }) => {
        completedEpoch = receipt.linkEpoch;
        return { redirectPath: "/login/pending" };
      },
    });

    // Reject cross-origin POST start
    const badStart = await routes.startPost(
      new Request(`${APP_ORIGIN}/auth/atum/start`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
        body: "intent=create_account",
      }),
    );
    expect(badStart.status).toBe(403);

    // Valid same-origin POST start
    const startRes = await routes.startPost(
      new Request(`${APP_ORIGIN}/auth/atum/start`, {
        method: "POST",
        headers: { origin: APP_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: `intent=${intent}&destination=home`,
      }),
    );
    expect(startRes.status).toBe(303);
    const setCookie = startRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${ATUM_ID_RP_BINDING_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    const cookiePair = setCookie.split(";")[0]!;

    const authUrl = new URL(startRes.headers.get("location")!);
    const state = authUrl.searchParams.get("state")!;
    capturedNonce = authUrl.searchParams.get("nonce")!;

    // Callback with matching cookie and exact iss
    const callbackRes = await routes.callbackGet(
      new Request(
        `${REDIRECT_URI}?code=${AUTH_CODE}&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        {
          method: "GET",
          headers: {
            cookie: cookiePair,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
      ),
    );
    expect(callbackRes.status).toBe(303);
    expect(callbackRes.headers.get("location")).toBe("/login/choose");
    expect(callbackRes.headers.has("set-cookie")).toBe(false);
    expect(claimsCreated).toBe(0);
    expect(completedEpoch).toBe(0);
    const [csrf] = choices.keys();
    expect(csrf).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const confirm = (origin: string, cookie: string, token = csrf) =>
      routes.confirmNewAccountPost(new Request(`${APP_ORIGIN}/auth/atum/confirm`, {
        method: "POST",
        headers: { origin, cookie },
        body: `decision=create_account&csrf=${token}`,
      }));
    for (const denied of [
      await confirm("https://evil.example", cookiePair),
      await confirm(APP_ORIGIN, `${ATUM_ID_RP_BINDING_COOKIE}=other`),
      await confirm(APP_ORIGIN, cookiePair, "x".repeat(43)),
    ]) {
      expect(denied.headers.get("location")).toBe("/login?error=atum_id_failed");
    }
    expect(claimsCreated).toBe(0);
    const confirmed = await confirm(APP_ORIGIN, cookiePair);
    expect(confirmed.headers.get("location")).toBe("/login/pending");
    expect(confirmed.headers.has("set-cookie")).toBe(false);
    expect((await confirm(APP_ORIGIN, cookiePair)).headers.get("location")).toBe("/login?error=atum_id_failed");
    expect(claimsCreated).toBe(1);
    expect(completedEpoch).toBe(1);

    // Replaying the same callback state fails closed to error destination
    const replayRes = await routes.callbackGet(
      new Request(
        `${REDIRECT_URI}?code=${AUTH_CODE}&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        {
          method: "GET",
          headers: {
            cookie: cookiePair,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
      ),
    );
    expect(replayRes.status).toBe(303);
    expect(replayRes.headers.get("location")).toBe("/login?error=atum_id_failed");

    // Duplicate browser binding cookie is refused
    const dupRes = await routes.callbackGet(
      new Request(
        `${REDIRECT_URI}?code=${AUTH_CODE}&state=${randomBytes(32).toString("base64url")}&iss=${encodeURIComponent(ISSUER)}`,
        {
          method: "GET",
          headers: {
            cookie: `${cookiePair}; ${ATUM_ID_RP_BINDING_COOKIE}=other`,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
      ),
    );
    expect(dupRes.status).toBe(303);
    expect(dupRes.headers.get("location")).toBe("/login?error=atum_id_failed");
  });
});
