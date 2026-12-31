import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { CompactSign, importJWK, SignJWT } from "jose";
import { calculatePKCECodeChallenge } from "openid-client";
import { describe, expect, it } from "vitest";

import {
  ATUM_ID_CLIENT_ASSERTION_TYPE,
  ATUM_ID_PRODUCTION_ISSUER,
  AtumIdError,
  computeLinkCompleteRequestDigest,
  computeLinkStatusRequestDigest,
  createAtumIdClient,
  generateClientKeyPair,
  validateClientAssertion,
  verifyIdToken,
  type AtumIdAuthorizationTransaction,
  type AtumIdPrivateJwk,
  type AtumIdPublicJwk,
} from "../src/index.js";
import {
  createAtumLifecycleHandler,
  lifecycleV2SigningInput,
  loadEd25519KeyRing,
  matchesVerifiedAtumIdIdentity,
} from "../src/lifecycle.js";

const ISSUER = "https://id.atum.example/";
const CLIENT_ID = "demo-web";
const REDIRECT_URI = "https://demo.example/auth/atum/callback";
const PAIRWISE_SUB = `ps_${"a".repeat(43)}`;
const INSTALLATION_ID = "33333333-3333-4333-8333-333333333333";
const CLAIM_ID = "11111111-1111-4111-8111-111111111111";
const CLAIM_TOKEN = "w2DYjezxuCeHY94JbgkVe196vz8GFwFlCw1WvN47_Sc";
const LINK_ATTEMPT = "KuMuGQkkd-jyl6uZDcX-SskHZrJjJvadsZxjOwPxM4A";
const OPAQUE_ACCESS_TOKEN = "UDqK8NRUEuv6ZX-Fr9D8m8jsJTv6ILZ_uYIVlKDRlcU";
const AUTH_CODE = "aGuteNtCH99s0r25_TSS0f3N6eOS7xbRm9Q6hMxBYYQ";
const FIXED_NOW_SEC = 1_798_761_600;
const FIXED_NOW_MS = FIXED_NOW_SEC * 1_000;

async function signOpIdToken(
  opPrivateJwk: AtumIdPrivateJwk,
  claims: Record<string, unknown>,
  headerOverride?: Record<string, unknown>,
): Promise<string> {
  const key = await importJWK(opPrivateJwk, "ES256");
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "ES256",
      kid: opPrivateJwk.kid,
      ...headerOverride,
    })
    .sign(key);
}

describe("generateClientKeyPair", () => {
  it("generates a valid P-256 ES256 keypair conforming to atum.id/1 public_jwk", async () => {
    const pair = await generateClientKeyPair({ kid: "demo-web-2027-01" });
    expect(pair.kid).toBe("demo-web-2027-01");
    expect(pair.publicJwk).toMatchObject({
      kty: "EC",
      crv: "P-256",
      kid: "demo-web-2027-01",
      alg: "ES256",
      use: "sig",
    });
    expect("d" in pair.publicJwk).toBe(false);
    expect(pair.privateJwk.d).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(pair.privateJwk.x).toBe(pair.publicJwk.x);
    expect(pair.privateJwk.y).toBe(pair.publicJwk.y);
  });

  it("rejects invalid kid format", async () => {
    await expect(generateClientKeyPair({ kid: "bad kid with spaces!" })).rejects.toMatchObject({
      name: "AtumIdError",
      code: "invalid_configuration",
    });
  });
});

describe("createAtumIdClient configuration validation", () => {
  it("defaults issuer to https://id.atumplatform.com/ and validates all fields", async () => {
    const opKey = await generateClientKeyPair({ kid: "op-1" });
    const rpKey = await generateClientKeyPair({ kid: "rp-1" });

    const client = createAtumIdClient({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      opJwks: { keys: [opKey.publicJwk] },
      clientPrivateJwk: rpKey.privateJwk,
    });
    expect(client.issuer).toBe(ATUM_ID_PRODUCTION_ISSUER);
    expect(client.endpoints).toEqual({
      authorizationEndpoint: "https://id.atumplatform.com/authorize",
      tokenEndpoint: "https://id.atumplatform.com/token",
      jwksUri: "https://id.atumplatform.com/jwks",
      linkCompleteUrl: "https://id.atumplatform.com/link/complete",
      linkStatusUrl: "https://id.atumplatform.com/link/status",
    });
  });

  it("rejects non-canonical issuer, bad redirectUri, bad clientId, duplicate kid, and private key in opJwks", async () => {
    const opKey = await generateClientKeyPair({ kid: "op-1" });
    const rpKey = await generateClientKeyPair({ kid: "rp-1" });
    const base = {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      opJwks: { keys: [opKey.publicJwk] },
      clientPrivateJwk: rpKey.privateJwk,
    };

    expect(() => createAtumIdClient({ ...base, issuer: "https://id.atumplatform.com" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, issuer: "http://id.atumplatform.com/" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, issuer: "https://127.0.0.1:8443/" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, clientId: "Bad_Upper" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, redirectUri: "http://demo.example/cb" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, redirectUri: "https://demo.example/cb?foo=1" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, redirectUri: "https://demo.example/cb#frag" })).toThrow(AtumIdError);
    expect(() => createAtumIdClient({ ...base, redirectUri: "https://demo.example/a/../cb" })).toThrow(AtumIdError);
    expect(() =>
      createAtumIdClient({ ...base, opJwks: { keys: [opKey.publicJwk, opKey.publicJwk] } }),
    ).toThrow(AtumIdError);
    expect(() =>
      createAtumIdClient({ ...base, opJwks: { keys: [opKey.privateJwk as unknown as AtumIdPublicJwk] } }),
    ).toThrow(AtumIdError);
    expect(() =>
      createAtumIdClient({ ...base, clientPrivateJwk: rpKey.publicJwk as unknown as AtumIdPrivateJwk }),
    ).toThrow(AtumIdError);
    expect(() =>
      createAtumIdClient({
        issuer: ISSUER,
        clientId: CLIENT_ID,
        redirectUri: REDIRECT_URI,
        clientPrivateJwk: rpKey.privateJwk,
      }),
    ).toThrow(AtumIdError);
  });
});

describe("beginAuthorization, handleCallback, completeLink, checkClaimStatus", () => {
  it("rejects a signed BOM-prefixed payload and a null link digest even with absent request evidence", async () => {
    const key = await generateClientKeyPair();
    const signer = await importJWK(key.privateJwk, "ES256");
    const nonce = randomBytes(32).toString("base64url");
    const payload = JSON.stringify({
      iss: ISSUER, aud: CLIENT_ID, sub: PAIRWISE_SUB, iat: FIXED_NOW_SEC,
      exp: FIXED_NOW_SEC + 300, nonce, atum_installation_id: INSTALLATION_ID,
      atum_link_state: "linked", atum_link_epoch: 1,
    });
    const signed = await new CompactSign(Buffer.from("\uFEFF" + payload))
      .setProtectedHeader({ alg: "ES256", kid: key.kid }).sign(signer);
    expect(await verifyIdToken(signed, {
      issuer: ISSUER, clientId: CLIENT_ID, nonce, nowSeconds: FIXED_NOW_SEC, jwks: [key.publicJwk],
    })).toEqual({ ok: false, reason: "payload_invalid" });
    const audience = `${ISSUER}link/status`;
    const assertion = await signOpIdToken(key.privateJwk, {
      iss: CLIENT_ID, sub: CLIENT_ID, aud: audience, iat: FIXED_NOW_SEC,
      exp: FIXED_NOW_SEC + 60, jti: nonce, atum_request_digest: null,
    }, { typ: "atum-id-link-status+jwt" });
    expect(await validateClientAssertion(assertion, {
      kind: "link_status", audience, clientId: CLIENT_ID, nowSeconds: FIXED_NOW_SEC,
      clientKeys: [key.publicJwk], seenJti: [], expectedDigest: null,
    })).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("runs a full never_linked sign-in, strict G1-11 token exchange, link completion, and status check", async () => {
    const opKey = await generateClientKeyPair({ kid: "op-2027-01" });
    const rpKey = await generateClientKeyPair({ kid: "demo-web-2027-01" });
    const seenJti: string[] = [];
    let activeTx: AtumIdAuthorizationTransaction | null = null;
    const browserBinding = randomBytes(24).toString("base64url");

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const bodyStr = String(init?.body ?? "");
      const form = new URLSearchParams(bodyStr);

      if (url === `${ISSUER}token`) {
        expect(init?.method).toBe("POST");
        expect(headers.get("authorization")).toBeNull();
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe(AUTH_CODE);
        expect(form.get("redirect_uri")).toBe(REDIRECT_URI);
        expect(form.get("client_id")).toBe(CLIENT_ID);
        expect(form.get("client_assertion_type")).toBe(ATUM_ID_CLIENT_ASSERTION_TYPE);

        // Verify PKCE S256 matches
        const challenge = await calculatePKCECodeChallenge(form.get("code_verifier")!);
        expect(challenge).toBe(activeTx!.codeChallenge);

        // Enforce frozen G1-11: aud MUST be exact <issuer>token!
        const assertionResult = await validateClientAssertion(form.get("client_assertion")!, {
          kind: "token",
          clientId: CLIENT_ID,
          audience: `${ISSUER}token`,
          clientKeys: [rpKey.publicJwk],
          nowSeconds: FIXED_NOW_SEC,
          seenJti,
        });
        expect(assertionResult.ok).toBe(true);
        if (assertionResult.ok) seenJti.push(assertionResult.jti);

        const idToken = await signOpIdToken(opKey.privateJwk, {
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: PAIRWISE_SUB,
          iat: FIXED_NOW_SEC,
          exp: FIXED_NOW_SEC + 300,
          nonce: activeTx!.nonce,
          atum_installation_id: INSTALLATION_ID,
          atum_link_state: "never_linked",
          atum_link_epoch: 0,
          atum_link_attempt: LINK_ATTEMPT,
        });

        return Response.json({
          access_token: OPAQUE_ACCESS_TOKEN,
          token_type: "Bearer",
          expires_in: 300,
          id_token: idToken,
          scope: "openid",
        });
      }

      if (url === `${ISSUER}link/complete`) {
        expect(headers.get("authorization")).toBe(`Bearer ${OPAQUE_ACCESS_TOKEN}`);
        expect(headers.get("cookie")).toBeNull();
        expect(headers.get("origin")).toBeNull();
        expect(form.get("claim_id")).toBe(CLAIM_ID);
        expect(form.get("claim_token")).toBe(CLAIM_TOKEN);

        const expectedDigest = computeLinkCompleteRequestDigest({
          url: `${ISSUER}link/complete`,
          accessToken: OPAQUE_ACCESS_TOKEN,
          claimId: CLAIM_ID,
          claimToken: CLAIM_TOKEN,
        });
        const assertionResult = await validateClientAssertion(form.get("client_assertion")!, {
          kind: "link_complete",
          clientId: CLIENT_ID,
          audience: `${ISSUER}link/complete`,
          clientKeys: [rpKey.publicJwk],
          nowSeconds: FIXED_NOW_SEC,
          seenJti,
          expectedDigest,
        });
        expect(assertionResult.ok).toBe(true);
        if (assertionResult.ok) seenJti.push(assertionResult.jti);

        return Response.json({
          claim_id: CLAIM_ID,
          installation_id: INSTALLATION_ID,
          link_epoch: 1,
        });
      }

      if (url === `${ISSUER}link/status`) {
        expect(headers.get("authorization")).toBeNull();
        expect(form.get("claim_id")).toBe(CLAIM_ID);
        expect(form.get("link_attempt")).toBe(LINK_ATTEMPT);

        const expectedDigest = computeLinkStatusRequestDigest({
          url: `${ISSUER}link/status`,
          claimId: CLAIM_ID,
          linkAttempt: LINK_ATTEMPT,
        });
        const assertionResult = await validateClientAssertion(form.get("client_assertion")!, {
          kind: "link_status",
          clientId: CLIENT_ID,
          audience: `${ISSUER}link/status`,
          clientKeys: [rpKey.publicJwk],
          nowSeconds: FIXED_NOW_SEC,
          seenJti,
          expectedDigest,
        });
        expect(assertionResult.ok).toBe(true);
        if (assertionResult.ok) seenJti.push(assertionResult.jti);

        return Response.json({
          claim_id: CLAIM_ID,
          status: "committed",
          installation_id: INSTALLATION_ID,
          link_epoch: 1,
        });
      }

      return new Response(null, { status: 404 });
    };

    const client = createAtumIdClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      opJwks: { keys: [opKey.publicJwk] },
      clientPrivateJwk: rpKey.privateJwk,
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
    });

    // 1. Begin authorization
    const started = await client.beginAuthorization({
      intent: "create_account",
      destination: "home",
      browserBindingId: browserBinding,
    });
    activeTx = started.transaction;
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(`${ISSUER}authorize`);
    expect([...authUrl.searchParams.keys()].sort()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(authUrl.searchParams.get("scope")).toBe("openid");
    expect(authUrl.searchParams.get("response_type")).toBe("code");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    // 2. Handle callback with atomic spend
    const txStore = new Map<string, AtumIdAuthorizationTransaction>([[activeTx.state, activeTx]]);
    const callbackUrl = new URL(REDIRECT_URI);
    callbackUrl.searchParams.set("code", AUTH_CODE);
    callbackUrl.searchParams.set("state", activeTx.state);
    callbackUrl.searchParams.set("iss", ISSUER);

    const callbackResult = await client.handleCallback({
      request: new Request(callbackUrl.href, {
        method: "GET",
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      }),
      browserBindingId: browserBinding,
      consumeTransaction: (state, binding) => {
        const stored = txStore.get(state);
        if (!stored) return { status: "unknown" };
        if (stored.browserBindingId !== binding) return { status: "binding_mismatch" };
        txStore.delete(state);
        return { status: "ok", transaction: stored };
      },
    });

    expect(callbackResult.hasCompletionAuthority).toBe(true);
    expect(callbackResult.accessToken).toBe(OPAQUE_ACCESS_TOKEN);
    expect(callbackResult.expiresIn).toBe(300);
    expect(callbackResult.tokenFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(callbackResult.claims).toEqual({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: PAIRWISE_SUB,
      iat: FIXED_NOW_SEC,
      exp: FIXED_NOW_SEC + 300,
      nonce: activeTx.nonce,
      atum_installation_id: INSTALLATION_ID,
      atum_link_state: "never_linked",
      atum_link_epoch: 0,
      atum_link_attempt: LINK_ATTEMPT,
    });

    // 3. Complete link
    const receipt = await client.completeLink({
      accessToken: callbackResult.accessToken,
      claimId: CLAIM_ID,
      claimToken: CLAIM_TOKEN,
    });
    expect(receipt).toEqual({
      claimId: CLAIM_ID,
      installationId: INSTALLATION_ID,
      linkEpoch: 1,
    });

    // 4. Reconcile claim status
    const status = await client.checkClaimStatus({
      claimId: CLAIM_ID,
      linkAttempt: LINK_ATTEMPT,
    });
    expect(status).toEqual({
      claimId: CLAIM_ID,
      status: "committed",
      installationId: INSTALLATION_ID,
      linkEpoch: 1,
    });

    // All three assertions used unique JTIs
    expect(new Set(seenJti).size).toBe(3);
  });

  it("enforces RFC 9207 exact iss on BOTH success and error callbacks, and rejects refresh_token & forbidden claims", async () => {
    const opKey = await generateClientKeyPair({ kid: "op-2027-01" });
    const rpKey = await generateClientKeyPair({ kid: "demo-web-2027-01" });
    let tokenResponsePayload: Record<string, unknown> = {};
    let tokenCalls = 0;

    const client = createAtumIdClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      opJwks: { keys: [opKey.publicJwk] },
      clientPrivateJwk: rpKey.privateJwk,
      now: () => FIXED_NOW_MS,
      fetch: async () => {
        tokenCalls += 1;
        return Response.json(tokenResponsePayload);
      },
    });

    // Error callback with WRONG iss -> rejected with iss_mismatch before authorization_error!
    for (const response of [`code=${AUTH_CODE}`, "error=access_denied"]) {
      const { transaction } = await client.beginAuthorization();
      await expect(client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?${response}&state=${transaction.state}&iss=%EF%BB%BF${encodeURIComponent(ISSUER)}`,
        transaction,
      })).rejects.toMatchObject({ reason: "iss_mismatch", stateSpent: true });
    }
    expect(tokenCalls).toBe(0);
    const started1 = await client.beginAuthorization();
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?error=access_denied&state=${started1.transaction.state}&iss=https://evil.example/`,
        transaction: started1.transaction,
      }),
    ).rejects.toMatchObject({
      code: "callback_rejected",
      reason: "iss_mismatch",
      stateSpent: true,
    });
    expect(tokenCalls).toBe(0);

    // Error callback with MISSING iss -> rejected with missing_iss!
    const started2 = await client.beginAuthorization();
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?error=access_denied&state=${started2.transaction.state}`,
        transaction: started2.transaction,
      }),
    ).rejects.toMatchObject({
      code: "callback_rejected",
      reason: "missing_iss",
      stateSpent: true,
    });

    // Error callback with VALID iss -> authorization_error
    const started3 = await client.beginAuthorization();
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?error=access_denied&state=${started3.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
        transaction: started3.transaction,
      }),
    ).rejects.toMatchObject({
      code: "authorization_error",
      oauthError: "access_denied",
      stateSpent: true,
    });
    expect(tokenCalls).toBe(0);

    // Prefetch never consumes transaction
    const started4 = await client.beginAuthorization();
    let spentCalled = false;
    await expect(
      client.handleCallback({
        request: new Request(
          `${REDIRECT_URI}?code=${AUTH_CODE}&state=${started4.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
          { headers: { "sec-purpose": "prefetch" } },
        ),
        browserBindingId: "b1",
        consumeTransaction: () => {
          spentCalled = true;
          return { status: "ok", transaction: started4.transaction };
        },
      }),
    ).rejects.toMatchObject({
      code: "callback_rejected",
      reason: "not_navigation",
      stateSpent: false,
    });
    expect(spentCalled).toBe(false);

    // Token response carrying refresh_token -> rejected!
    const started5 = await client.beginAuthorization();
    const goodIdToken = await signOpIdToken(opKey.privateJwk, {
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: PAIRWISE_SUB,
      iat: FIXED_NOW_SEC,
      exp: FIXED_NOW_SEC + 300,
      nonce: started5.transaction.nonce,
      atum_installation_id: INSTALLATION_ID,
      atum_link_state: "linked",
      atum_link_epoch: 2,
    });
    tokenResponsePayload = {
      access_token: OPAQUE_ACCESS_TOKEN,
      token_type: "Bearer",
      expires_in: 300,
      id_token: goodIdToken,
      scope: "openid",
      refresh_token: "unexpected-refresh-token",
    };
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${started5.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
        transaction: started5.transaction,
      }),
    ).rejects.toMatchObject({
      code: "invalid_token_response",
      reason: "unknown_field:$.refresh_token",
    });

    // ID token carrying forbidden email / at_hash claim -> rejected!
    const started6 = await client.beginAuthorization();
    const forbiddenClaimIdToken = await signOpIdToken(opKey.privateJwk, {
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: PAIRWISE_SUB,
      iat: FIXED_NOW_SEC,
      exp: FIXED_NOW_SEC + 300,
      nonce: started6.transaction.nonce,
      atum_installation_id: INSTALLATION_ID,
      atum_link_state: "linked",
      atum_link_epoch: 2,
      email: "leak@example.com",
    });
    tokenResponsePayload = {
      access_token: OPAQUE_ACCESS_TOKEN,
      token_type: "Bearer",
      expires_in: 300,
      id_token: forbiddenClaimIdToken,
      scope: "openid",
    };
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${started6.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
        transaction: started6.transaction,
      }),
    ).rejects.toMatchObject({
      code: "id_token_invalid",
      reason: "claim_not_allowed",
    });
  });

  it("handles dynamic OP JWKS rotation refresh and fails closed when JWKS is stale past 900s", async () => {
    const opKey1 = await generateClientKeyPair({ kid: "op-k1" });
    const opKey2 = await generateClientKeyPair({ kid: "op-k2" });
    const rpKey = await generateClientKeyPair({ kid: "rp-1" });

    let nowSec = FIXED_NOW_SEC;
    let activeKeys: AtumIdPublicJwk[] = [opKey1.publicJwk];
    let jwksFails = false;
    let jwksCalls = 0;
    let currentSigningKey = opKey1.privateJwk;
    let currentNonce = "";

    const client = createAtumIdClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchOpJwks: true,
      clientPrivateJwk: rpKey.privateJwk,
      now: () => nowSec * 1_000,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${ISSUER}jwks`) {
          jwksCalls++;
          if (jwksFails) {
            nowSec += 2;
            return new Response(null, { status: 503 });
          }
          return Response.json({ keys: activeKeys });
        }
        const idToken = await signOpIdToken(currentSigningKey, {
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: PAIRWISE_SUB,
          iat: nowSec,
          exp: nowSec + 300,
          nonce: currentNonce,
          atum_installation_id: INSTALLATION_ID,
          atum_link_state: "linked",
          atum_link_epoch: 1,
        });
        return Response.json({
          access_token: OPAQUE_ACCESS_TOKEN,
          token_type: "Bearer",
          expires_in: 300,
          id_token: idToken,
          scope: "openid",
        });
      },
    });

    // Initial login caches op-k1
    const s1 = await client.beginAuthorization();
    currentNonce = s1.transaction.nonce;
    const r1 = await client.handleCallback({
      callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${s1.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
      transaction: s1.transaction,
    });
    expect(r1.hasCompletionAuthority).toBe(false);

    // Rotate OP key to op-k2 after 65s (>= min refresh interval 60s)
    nowSec += 65;
    activeKeys = [opKey2.publicJwk];
    currentSigningKey = opKey2.privateJwk;
    const s2 = await client.beginAuthorization();
    currentNonce = s2.transaction.nonce;
    const r2 = await client.handleCallback({
      callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${s2.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
      transaction: s2.transaction,
    });
    expect(r2.claims.sub).toBe(PAIRWISE_SUB);

    // Refresh begins before the deadline but fails after the keys are already stale.
    nowSec += 899;
    jwksFails = true;
    const s3 = await client.beginAuthorization();
    currentNonce = s3.transaction.nonce;
    await expect(
      client.handleCallback({
        callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${s3.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
        transaction: s3.transaction,
      }),
    ).rejects.toMatchObject({
      code: "jwks_stale",
      status: 503,
      retryable: true,
    });
    const s4 = await client.beginAuthorization();
    currentNonce = s4.transaction.nonce;
    await expect(client.handleCallback({
      callbackUrl: `${REDIRECT_URI}?code=${AUTH_CODE}&state=${s4.transaction.state}&iss=${encodeURIComponent(ISSUER)}`,
      transaction: s4.transaction,
    })).rejects.toMatchObject({ code: "jwks_stale" });
    expect(jwksCalls).toBe(3);
  });

  it("maps link/complete and link/status error responses cleanly including Retry-After", async () => {
    const opKey = await generateClientKeyPair({ kid: "op-1" });
    const rpKey = await generateClientKeyPair({ kid: "rp-1" });
    let nextResponse = (): Response =>
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "15" },
      });

    const client = createAtumIdClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      opJwks: { keys: [opKey.publicJwk] },
      clientPrivateJwk: rpKey.privateJwk,
      fetch: async () => nextResponse(),
    });

    await expect(
      client.completeLink({ accessToken: OPAQUE_ACCESS_TOKEN, claimId: CLAIM_ID, claimToken: CLAIM_TOKEN }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
      retryable: true,
      retryAfterSeconds: 15,
    });

    nextResponse = () =>
      new Response(JSON.stringify({ error: "link_conflict" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    await expect(
      client.completeLink({ accessToken: OPAQUE_ACCESS_TOKEN, claimId: CLAIM_ID, claimToken: CLAIM_TOKEN }),
    ).rejects.toMatchObject({
      code: "link_conflict",
      status: 409,
      retryable: false,
    });

    for (const status of ["open", "fenced", "unknown"] as const) {
      nextResponse = () => Response.json({ claim_id: CLAIM_ID, status });
      const res = await client.checkClaimStatus({ claimId: CLAIM_ID, linkAttempt: LINK_ATTEMPT });
      expect(res).toEqual({ claimId: CLAIM_ID, status });
    }
  });
});

describe("lifecycle subpath integration (@anka-ventures/expert-atum/lifecycle reuse)", () => {
  it("verifies signed claim.redeemed lifecycle webhook and matches Atum ID identity", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const rawPubB64u = Buffer.from(spkiDer).subarray(-32).toString("base64url");
    const keyRing = loadEd25519KeyRing({
      "lc-2027-01": rawPubB64u,
    });

    const appId = "55555555-5555-4555-8555-555555555555";
    const appVersionId = "66666666-6666-4666-8666-666666666666";
    const eventId = "77777777-7777-4777-8777-777777777777";
    const now = new Date("2027-01-01T00:00:00.000Z");

    const payload = {
      profile: "atum.app-lifecycle/2",
      issuer: "https://atumplatform.com",
      audience: "https://demo.example",
      purpose: "app_lifecycle",
      operation: "claim.redeemed",
      app_id: appId,
      app_version_id: appVersionId,
      protocol_version: 0,
      key_id: "lc-2027-01",
      issued_at: "2027-01-01T00:00:00.000Z",
      expires_at: "2027-01-01T00:05:00.000Z",
      event: {
        profile: "atum.claims/1",
        event_id: eventId,
        type: "claim.redeemed",
        occurred_at: "2027-01-01T00:00:00.000Z",
        app_id: appId,
        app_version_id: appVersionId,
        data: {
          claim_id: CLAIM_ID,
          installation_id: INSTALLATION_ID,
          pairwise_subject: PAIRWISE_SUB,
          external_account_ref_hash: "a".repeat(43),
          link_epoch: 1,
        },
      },
    };
    const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const signature = cryptoSign(null, lifecycleV2SigningInput(payloadBytes), privateKey).toString(
      "base64url",
    );

    let matched = false;
    const handler = createAtumLifecycleHandler({
      bearerToken: "lifecycle-secret-token",
      issuer: "https://atumplatform.com",
      audience: "https://demo.example",
      appId,
      appVersionId,
      publicKeys: keyRing,
      now: () => now,
      apply: async (verified) => {
        matched = matchesVerifiedAtumIdIdentity(
          { sub: PAIRWISE_SUB, atum_installation_id: INSTALLATION_ID },
          verified,
          1,
        );
        return "applied";
      },
    });

    const response = await handler(
      new Request("https://demo.example/api/atum/lifecycle", {
        method: "POST",
        headers: {
          authorization: "Bearer lifecycle-secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          profile: "atum.app-lifecycle/2",
          event_id: eventId,
          key_id: "lc-2027-01",
          signature,
          payload_base64url: payloadBytes.toString("base64url"),
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ event_id: eventId, outcome: "applied" });
    expect(matched).toBe(true);
  });
});
