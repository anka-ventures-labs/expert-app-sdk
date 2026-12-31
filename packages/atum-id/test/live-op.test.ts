import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { importJWK, SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import {
  ATUM_ID_CLIENT_ASSERTION_TYPE,
  computeLinkCompleteRequestDigest,
  computeLinkStatusRequestDigest,
  createAtumIdClient,
  generateClientKeyPair,
  validateClientAssertion,
  validateDiscoveryDocument,
} from "../src/index.js";

/**
 * Live local strict-contract OP server enforcing frozen G1-02 / G1-11 rules:
 * - Exact PKCE S256 verification
 * - Single-use authorization codes (reuse revokes grant + completion authority)
 * - Exact ES256 private_key_jwt verification with aud === <issuer>token (G1-11)
 * - Replay-protected assertion JTIs across /token, /link/complete, /link/status
 * - Closed G1-02 ID token claims (no at_hash/auth_time/azp/sid/jti) and no refresh_token
 * - Dual-credential /link/complete with canonical request digest + idempotent retry
 * - Read-only /link/status reconciliation
 */
async function startStrictLocalOp(params: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly clientPublicJwk: Awaited<ReturnType<typeof generateClientKeyPair>>["publicJwk"];
}) {
  const opKey = await generateClientKeyPair({ kid: "op-live-1" });
  const opPrivKey = await importJWK(opKey.privateJwk, "ES256");
  const seenJti = new Set<string>();
  const codes = new Map<
    string,
    {
      readonly codeChallenge: string;
      readonly nonce: string;
      readonly grantId: string;
      consumed: boolean;
    }
  >();
  const grants = new Map<
    string,
    {
      readonly accessToken: string;
      readonly sub: string;
      readonly installationId: string;
      readonly linkAttempt: string;
      revoked: boolean;
      receipt?: {
        readonly claimId: string;
        readonly claimTokenHash: string;
        readonly linkEpoch: number;
      };
    }
  >();
  const tokenToGrant = new Map<string, string>();
  const claimToGrant = new Map<string, string>();

  const readForm = async (req: IncomingMessage): Promise<URLSearchParams> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  };

  let issuer = "";
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return sendJson(200, {
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        jwks_uri: `${issuer}jwks`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code"],
        subject_types_supported: ["pairwise"],
        id_token_signing_alg_values_supported: ["ES256"],
        scopes_supported: ["openid"],
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
        token_endpoint_auth_signing_alg_values_supported: ["ES256"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }

    if (req.method === "GET" && url.pathname === "/jwks") {
      return sendJson(200, { keys: [opKey.publicJwk] });
    }

    if (req.method === "GET" && url.pathname === "/authorize") {
      const q = url.searchParams;
      if (
        q.get("client_id") !== params.clientId ||
        q.get("redirect_uri") !== params.redirectUri ||
        q.get("response_type") !== "code" ||
        q.get("scope") !== "openid" ||
        q.get("code_challenge_method") !== "S256"
      ) {
        return sendJson(400, { error: "invalid_request" });
      }
      const code = randomBytes(32).toString("base64url");
      const grantId = randomBytes(16).toString("hex");
      codes.set(code, {
        codeChallenge: q.get("code_challenge")!,
        nonce: q.get("nonce")!,
        grantId,
        consumed: false,
      });
      const target = new URL(params.redirectUri);
      target.searchParams.set("code", code);
      target.searchParams.set("state", q.get("state")!);
      target.searchParams.set("iss", issuer);
      res.writeHead(303, { location: target.href, "cache-control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/token") {
      const form = await readForm(req);
      if (
        form.get("client_id") !== params.clientId ||
        form.get("client_assertion_type") !== ATUM_ID_CLIENT_ASSERTION_TYPE
      ) {
        return sendJson(401, { error: "invalid_client" });
      }
      const check = await validateClientAssertion(form.get("client_assertion") ?? "", {
        kind: "token",
        clientId: params.clientId,
        audience: `${issuer}token`,
        clientKeys: [params.clientPublicJwk],
        nowSeconds: Math.floor(Date.now() / 1_000),
        seenJti: [...seenJti],
      });
      if (!check.ok) return sendJson(401, { error: "invalid_client" });
      seenJti.add(check.jti);

      if (form.get("grant_type") !== "authorization_code") {
        return sendJson(400, { error: "unsupported_grant_type" });
      }
      const code = form.get("code") ?? "";
      const record = codes.get(code);
      if (!record) return sendJson(400, { error: "invalid_grant" });
      if (record.consumed) {
        // Code replay revokes grant and completion authority!
        const g = grants.get(record.grantId);
        if (g) g.revoked = true;
        return sendJson(400, { error: "invalid_grant" });
      }
      const verifier = form.get("code_verifier") ?? "";
      const computedChallenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
      if (
        form.get("redirect_uri") !== params.redirectUri ||
        computedChallenge !== record.codeChallenge
      ) {
        return sendJson(400, { error: "invalid_grant" });
      }
      record.consumed = true;

      const accessToken = randomBytes(32).toString("base64url");
      const sub = `ps_${randomBytes(32).toString("base64url")}`;
      const installationId = "33333333-3333-4333-8333-333333333333";
      const linkAttempt = randomBytes(32).toString("base64url");
      grants.set(record.grantId, {
        accessToken,
        sub,
        installationId,
        linkAttempt,
        revoked: false,
      });
      tokenToGrant.set(accessToken, record.grantId);

      const nowSec = Math.floor(Date.now() / 1_000);
      const idToken = await new SignJWT({
        iss: issuer,
        aud: params.clientId,
        sub,
        iat: nowSec,
        exp: nowSec + 300,
        nonce: record.nonce,
        atum_installation_id: installationId,
        atum_link_state: "never_linked",
        atum_link_epoch: 0,
        atum_link_attempt: linkAttempt,
      })
        .setProtectedHeader({ alg: "ES256", kid: opKey.kid })
        .sign(opPrivKey);

      return sendJson(200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
        scope: "openid",
      });
    }

    if (req.method === "POST" && url.pathname === "/link/complete") {
      const auth = req.headers.authorization ?? "";
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(auth)?.[1];
      if (!bearer) return sendJson(401, { error: "invalid_token" });
      const form = await readForm(req);
      const claimId = form.get("claim_id") ?? "";
      const claimToken = form.get("claim_token") ?? "";
      const expectedDigest = computeLinkCompleteRequestDigest({
        url: `${issuer}link/complete`,
        accessToken: bearer,
        claimId,
        claimToken,
      });
      const check = await validateClientAssertion(form.get("client_assertion") ?? "", {
        kind: "link_complete",
        clientId: params.clientId,
        audience: `${issuer}link/complete`,
        clientKeys: [params.clientPublicJwk],
        nowSeconds: Math.floor(Date.now() / 1_000),
        seenJti: [...seenJti],
        expectedDigest,
      });
      if (!check.ok) return sendJson(401, { error: "invalid_client" });
      seenJti.add(check.jti);

      const grantId = tokenToGrant.get(bearer);
      const grant = grantId ? grants.get(grantId) : undefined;
      if (!grant || grant.revoked) return sendJson(401, { error: "invalid_token" });

      const claimTokenHash = createHash("sha256").update(claimToken, "utf8").digest("hex");
      if (grant.receipt) {
        if (
          grant.receipt.claimId === claimId &&
          grant.receipt.claimTokenHash === claimTokenHash
        ) {
          return sendJson(200, {
            claim_id: claimId,
            installation_id: grant.installationId,
            link_epoch: grant.receipt.linkEpoch,
          });
        }
        return sendJson(409, { error: "link_conflict" });
      }
      grant.receipt = { claimId, claimTokenHash, linkEpoch: 1 };
      claimToGrant.set(claimId, grantId!);
      return sendJson(200, {
        claim_id: claimId,
        installation_id: grant.installationId,
        link_epoch: 1,
      });
    }

    if (req.method === "POST" && url.pathname === "/link/status") {
      if (req.headers.authorization) return sendJson(400, { error: "invalid_request" });
      const form = await readForm(req);
      const claimId = form.get("claim_id") ?? "";
      const linkAttempt = form.get("link_attempt") ?? "";
      const expectedDigest = computeLinkStatusRequestDigest({
        url: `${issuer}link/status`,
        claimId,
        linkAttempt,
      });
      const check = await validateClientAssertion(form.get("client_assertion") ?? "", {
        kind: "link_status",
        clientId: params.clientId,
        audience: `${issuer}link/status`,
        clientKeys: [params.clientPublicJwk],
        nowSeconds: Math.floor(Date.now() / 1_000),
        seenJti: [...seenJti],
        expectedDigest,
      });
      if (!check.ok) return sendJson(401, { error: "invalid_client" });
      seenJti.add(check.jti);

      const grantId = claimToGrant.get(claimId);
      const grant = grantId ? grants.get(grantId) : undefined;
      if (grant?.receipt && grant.linkAttempt === linkAttempt) {
        return sendJson(200, {
          claim_id: claimId,
          status: "committed",
          installation_id: grant.installationId,
          link_epoch: grant.receipt.linkEpoch,
        });
      }
      return sendJson(200, { claim_id: claimId, status: "unknown" });
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  issuer = `https://127.0.0.1:${port}/`;

  // Bridge https://127.0.0.1:<port>/ to local HTTP listener for portable Node fetch without custom CA
  const localFetch: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const mapped = rawUrl.replace(`https://127.0.0.1:${port}/`, `http://127.0.0.1:${port}/`);
    return fetch(mapped, init);
  };

  return {
    issuer,
    opPublicJwk: opKey.publicJwk,
    localFetch,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("live strict-contract OP integration", () => {
  it("completes end-to-end discovery, authorize, token exchange, idempotent completeLink, conflict detection, and link/status", async () => {
    const rpKey = await generateClientKeyPair({ kid: "live-rp-1" });
    const clientId = "live-rp";
    const redirectUri = "https://live-rp.example/auth/atum/callback";
    const op = await startStrictLocalOp({
      clientId,
      redirectUri,
      clientPublicJwk: rpKey.publicJwk,
    });

    try {
      // Verify OP discovery document conforms to frozen allowlist
      const discRes = await op.localFetch(`${op.issuer}.well-known/openid-configuration`);
      expect(discRes.status).toBe(200);
      expect(validateDiscoveryDocument(await discRes.json(), op.issuer)).toEqual([]);

      const client = createAtumIdClient({
        issuer: op.issuer,
        clientId,
        redirectUri,
        fetchOpJwks: true,
        clientPrivateJwk: rpKey.privateJwk,
        fetch: op.localFetch,
        allowLocalTestEndpoints: true,
      });

      const started = await client.beginAuthorization({ intent: "create_account" });
      const authRes = await op.localFetch(started.authorizationUrl, { redirect: "manual" });
      expect(authRes.status).toBe(303);
      const callbackLocation = authRes.headers.get("location")!;

      const callbackResult = await client.handleCallback({
        callbackUrl: callbackLocation,
        transaction: started.transaction,
      });
      expect(callbackResult.hasCompletionAuthority).toBe(true);
      expect(callbackResult.claims.atum_link_state).toBe("never_linked");
      if (callbackResult.claims.atum_link_state !== "never_linked") throw new Error("unreachable");

      const claimId = "11111111-1111-4111-8111-111111111111";
      const claimToken = randomBytes(32).toString("base64url");

      // First completion commits
      const receipt1 = await client.completeLink({
        accessToken: callbackResult.accessToken,
        claimId,
        claimToken,
      });
      expect(receipt1.claimId).toBe(claimId);
      expect(receipt1.linkEpoch).toBe(1);

      // Exact retry with a FRESH assertion replays the same receipt cleanly
      const receipt2 = await client.completeLink({
        accessToken: callbackResult.accessToken,
        claimId,
        claimToken,
      });
      expect(receipt2).toEqual(receipt1);

      // Different claim token on same committed grant -> 409 link_conflict
      await expect(
        client.completeLink({
          accessToken: callbackResult.accessToken,
          claimId,
          claimToken: randomBytes(32).toString("base64url"),
        }),
      ).rejects.toMatchObject({
        code: "link_conflict",
        status: 409,
      });

      // Reconciliation via /link/status returns committed
      const status = await client.checkClaimStatus({
        claimId,
        linkAttempt: callbackResult.claims.atum_link_attempt,
      });
      expect(status).toEqual({
        claimId,
        status: "committed",
        installationId: receipt1.installationId,
        linkEpoch: 1,
      });

      // Code replay revokes grant and fails exchange
      await expect(
        client.handleCallback({
          callbackUrl: callbackLocation,
          transaction: started.transaction,
        }),
      ).rejects.toMatchObject({
        code: "token_exchange_failed",
        status: 400,
        oauthError: "invalid_grant",
      });
    } finally {
      await op.close();
    }
  });
});
