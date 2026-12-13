import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ResolvedProtocolInfo } from "./protocol.js";

export interface RecordedBotApiCall {
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | undefined;
  readonly body: unknown;
  readonly schemaValid: boolean;
  readonly schemaError?: string | undefined;
  readonly receivedAt: number;
  status?: number | undefined;
  responseSentAt?: number | undefined;
}

interface GateHandle {
  readonly arrived: Promise<void>;
  release(): void;
}

export type AuthorizeBehavior = "state" | "true" | "false" | "503";

export interface IssueV2LaunchSpec {
  readonly appId: string;
  readonly appVersionId: string;
  readonly botId: string;
  readonly userId: number;
  readonly bindingRevision: number;
  readonly routeId: string;
  readonly audience: string;
  readonly issuer?: string | undefined;
  readonly launchId?: string | undefined;
  readonly issuedAt?: Date | undefined;
  readonly expiresAt?: Date | undefined;
  readonly pendingSignatureCount?: number | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly consentActive?: boolean | undefined;
  readonly botAccessActive?: boolean | undefined;
  readonly eligible?: boolean | undefined;
  readonly authorizeBehavior?: AuthorizeBehavior | undefined;
  readonly keyChoice?: "launch" | "lifecycle" | "unknown" | undefined;
  readonly keyIdOverride?: string | undefined;
  readonly customWire?: Record<string, unknown> | undefined;
  readonly skipPlatformChecks?: boolean | undefined;
}

export interface IssueV1LaunchSpec {
  readonly appId: string;
  readonly appVersionId: string;
  readonly pairwiseSubject: string;
  readonly installationId: string;
  readonly linkEpoch?: number | undefined;
  readonly linkState?: "linked" | "shadow" | undefined;
  readonly routeId: string;
  readonly audience: string;
  readonly issuer?: string | undefined;
  readonly launchId?: string | undefined;
  readonly issuedAt?: Date | undefined;
  readonly expiresAt?: Date | undefined;
  readonly pendingSignatureCount?: number | undefined;
  readonly authorizeBehavior?: AuthorizeBehavior | undefined;
  readonly keyChoice?: "launch" | "lifecycle" | "unknown" | undefined;
  readonly customWire?: Record<string, unknown> | undefined;
}

export interface IssuedLaunchHandle {
  readonly code: string;
  readonly launchId: string;
  readonly wire: Record<string, unknown>;
}

export interface LifecycleV2SignSpec {
  readonly operation: "claim.redeemed" | "link.unlinked";
  readonly appId: string;
  readonly appVersionId: string;
  readonly audience: string;
  readonly issuer?: string | undefined;
  readonly eventId?: string | undefined;
  readonly pairwiseSubject: string;
  readonly installationId?: string | undefined;
  readonly externalAccountRefHash?: string | undefined;
  readonly linkEpoch?: number | undefined;
  readonly keyChoice?: "lifecycle" | "launch" | "unknown" | undefined;
  readonly tamperPayload?: boolean | undefined;
  readonly tamperSignature?: boolean | undefined;
}

interface StoredLaunchRecord {
  readonly version: "v1" | "v2";
  readonly code: string;
  readonly launchId: string;
  readonly wire: Record<string, unknown>;
  readonly expectedAudience: string;
  readonly activeVersionId: string;
  readonly routeId: string;
  readonly skipPlatformChecks: boolean;
  pendingSignatureCount: number;
  readonly retryAfterSeconds: number;
  consentActive: boolean;
  botAccessActive: boolean;
  eligible: boolean;
  authorizeBehavior: AuthorizeBehavior;
  firstRedeemIdempotencyKey: string | null;
  firstRedeemDigest: string | null;
}

export interface MockAtumPlatform {
  readonly origin: string;
  readonly port: number;
  readonly issuer: string;
  readonly botToken: string;
  readonly launchV1BearerToken: string;
  readonly launchKeyId: string;
  readonly launchPublicKey: KeyObject;
  readonly launchPrivateKey: KeyObject;
  readonly launchPublicKeyBase64Url: string;
  readonly lifecycleKeyId: string;
  readonly lifecyclePublicKey: KeyObject;
  readonly lifecyclePrivateKey: KeyObject;
  readonly lifecyclePublicKeyBase64Url: string;
  readonly unknownPrivateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly calls: RecordedBotApiCall[];
  issueV2Launch(spec: IssueV2LaunchSpec): IssuedLaunchHandle;
  issueV1Launch(spec: IssueV1LaunchSpec): IssuedLaunchHandle;
  setLaunchConsent(launchId: string, active: boolean): void;
  setLaunchAuthorizeBehavior(launchId: string, behavior: AuthorizeBehavior): void;
  signLifecycleV2(spec: LifecycleV2SignSpec): Record<string, unknown>;
  holdNextSendMessage(): GateHandle;
  waitForCallCount(method: string, count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function ed25519PublicKeyToBase64Url(publicKey: KeyObject): string {
  const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - 32).toString("base64url");
}

function requestDigest(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > 0 ? JSON.parse(text) : {};
}

export async function startMockAtumPlatform(options: {
  readonly protocol: ResolvedProtocolInfo;
  readonly botToken: string;
  readonly launchV1BearerToken?: string | undefined;
  readonly issuer?: string | undefined;
}): Promise<MockAtumPlatform> {
  // Separate per-run ephemeral Ed25519 key pairs — never derived from slug or app id (§4.4).
  const launchPair = generateKeyPairSync("ed25519");
  const lifecyclePair = generateKeyPairSync("ed25519");
  const unknownPair = generateKeyPairSync("ed25519");
  const launchKeyId = "devkit-launch-key";
  const lifecycleKeyId = "devkit-lifecycle-key";
  const issuer = options.issuer ?? "https://platform.devkit.atum.test";
  const launchV1BearerToken =
    options.launchV1BearerToken ?? "atum_v1_synthetic_launch_bearer_0001";

  const calls: RecordedBotApiCall[] = [];
  const launchesByCode = new Map<string, StoredLaunchRecord>();
  const launchesById = new Map<string, StoredLaunchRecord>();
  const prefix = `/bot${options.botToken}/`;
  let nextMessageId = 1001;
  let callWaiters: (() => void)[] = [];

  let activeGate: {
    resolveArrived: () => void;
    releasePromise: Promise<void>;
    release: () => void;
  } | null = null;

  function notifyWaiters(): void {
    const pending = callWaiters;
    callWaiters = [];
    for (const wake of pending) wake();
  }

  function signingInput(domain: string, payloadBytes: Buffer): Uint8Array {
    const domainBytes = Buffer.from(domain, "utf8");
    return Buffer.concat([domainBytes, payloadBytes]);
  }

  function pickKey(choice: "launch" | "lifecycle" | "unknown"): { privateKey: KeyObject; defaultKeyId: string } {
    if (choice === "lifecycle") return { privateKey: lifecyclePair.privateKey, defaultKeyId: lifecycleKeyId };
    if (choice === "unknown") return { privateKey: unknownPair.privateKey, defaultKeyId: "unknown-key" };
    return { privateKey: launchPair.privateKey, defaultKeyId: launchKeyId };
  }

  function issueV2Launch(spec: IssueV2LaunchSpec): IssuedLaunchHandle {
    const code = randomBytes(32).toString("base64url");
    const launchId = spec.launchId ?? randomUUID();
    let wire: Record<string, unknown>;
    if (spec.customWire) {
      wire = spec.customWire;
    } else {
      const issuedAt = spec.issuedAt ?? new Date();
      const expiresAt = spec.expiresAt ?? new Date(issuedAt.getTime() + 60_000);
      const picked = pickKey(spec.keyChoice ?? "launch");
      const keyId = spec.keyIdOverride ?? picked.defaultKeyId;
      const payload = {
        profile: "atum.app-launch/2",
        issuer: spec.issuer ?? issuer,
        audience: spec.audience,
        purpose: "app_launch",
        operation: "session.create",
        app_id: spec.appId,
        app_version_id: spec.appVersionId,
        protocol_version: 0,
        key_id: keyId,
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        launch: { launch_id: launchId, route_id: spec.routeId },
        subject: {
          kind: "bot_api",
          bot_id: spec.botId,
          user_id: spec.userId,
          binding_revision: spec.bindingRevision,
        },
        surface: "panel",
        embed: { profile: "atum.panel/1", chrome: "host" },
      };
      const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
      const input = options.protocol.api.appLaunchV2SigningInput
        ? options.protocol.api.appLaunchV2SigningInput(payloadBytes)
        : signingInput("atum.app-launch.v2\0", payloadBytes);
      const sig = sign(null, input, picked.privateKey).toString("base64url");
      wire = {
        profile: "atum.app-launch/2",
        launch_id: launchId,
        key_id: keyId,
        signature: sig,
        payload_base64url: payloadBytes.toString("base64url"),
      };
    }

    const stored: StoredLaunchRecord = {
      version: "v2",
      code,
      launchId,
      wire,
      expectedAudience: spec.audience,
      activeVersionId: spec.appVersionId,
      routeId: spec.routeId,
      skipPlatformChecks: spec.skipPlatformChecks ?? false,
      pendingSignatureCount: spec.pendingSignatureCount ?? 0,
      retryAfterSeconds: spec.retryAfterSeconds ?? 1,
      consentActive: spec.consentActive ?? true,
      botAccessActive: spec.botAccessActive ?? true,
      eligible: spec.eligible ?? true,
      authorizeBehavior: spec.authorizeBehavior ?? "state",
      firstRedeemIdempotencyKey: null,
      firstRedeemDigest: null,
    };
    launchesByCode.set(code, stored);
    launchesById.set(launchId, stored);
    return { code, launchId, wire };
  }

  function issueV1Launch(spec: IssueV1LaunchSpec): IssuedLaunchHandle {
    const code = randomBytes(32).toString("base64url");
    const launchId = spec.launchId ?? randomUUID();
    let wire: Record<string, unknown>;
    if (spec.customWire) {
      wire = spec.customWire;
    } else {
      const issuedAt = spec.issuedAt ?? new Date();
      const expiresAt = spec.expiresAt ?? new Date(issuedAt.getTime() + 60_000);
      const picked = pickKey(spec.keyChoice ?? "launch");
      const linkState = spec.linkState ?? "linked";
      const subject =
        linkState === "linked"
          ? {
              link_state: "linked",
              pairwise_subject: spec.pairwiseSubject,
              installation_id: spec.installationId,
              link_epoch: spec.linkEpoch ?? 1,
            }
          : {
              link_state: "shadow",
              pairwise_subject: spec.pairwiseSubject,
              installation_id: spec.installationId,
            };
      const payload = {
        profile: "atum.app-launch/1",
        issuer: spec.issuer ?? issuer,
        audience: spec.audience,
        purpose: "app_launch",
        operation: "session.create",
        app_id: spec.appId,
        app_version_id: spec.appVersionId,
        protocol_version: 0,
        key_id: picked.defaultKeyId,
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        launch: { launch_id: launchId, route_id: spec.routeId },
        subject,
      };
      const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
      const input = options.protocol.api.appLaunchSigningInput
        ? options.protocol.api.appLaunchSigningInput(payloadBytes)
        : signingInput("atum.app-launch.v1\0", payloadBytes);
      const sig = sign(null, input, picked.privateKey).toString("base64url");
      wire = {
        profile: "atum.app-launch/1",
        launch_id: launchId,
        key_id: picked.defaultKeyId,
        signature: sig,
        payload_base64url: payloadBytes.toString("base64url"),
      };
    }

    const stored: StoredLaunchRecord = {
      version: "v1",
      code,
      launchId,
      wire,
      expectedAudience: spec.audience,
      activeVersionId: spec.appVersionId,
      routeId: spec.routeId,
      skipPlatformChecks: true,
      pendingSignatureCount: spec.pendingSignatureCount ?? 0,
      retryAfterSeconds: 1,
      consentActive: true,
      botAccessActive: true,
      eligible: true,
      authorizeBehavior: spec.authorizeBehavior ?? "state",
      firstRedeemIdempotencyKey: null,
      firstRedeemDigest: null,
    };
    launchesByCode.set(code, stored);
    launchesById.set(launchId, stored);
    return { code, launchId, wire };
  }

  function setLaunchConsent(launchId: string, active: boolean): void {
    const rec = launchesById.get(launchId);
    if (rec) rec.consentActive = active;
  }

  function setLaunchAuthorizeBehavior(launchId: string, behavior: AuthorizeBehavior): void {
    const rec = launchesById.get(launchId);
    if (rec) rec.authorizeBehavior = behavior;
  }

  function signLifecycleV2(spec: LifecycleV2SignSpec): Record<string, unknown> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 300_000);
    const eventId = spec.eventId ?? randomUUID();
    const installationId = spec.installationId ?? randomUUID();
    const refHash = spec.externalAccountRefHash ?? randomBytes(32).toString("base64url");
    const picked = pickKey(spec.keyChoice ?? "lifecycle");

    const event =
      spec.operation === "claim.redeemed"
        ? {
            profile: "atum.claims/1",
            event_id: eventId,
            type: "claim.redeemed",
            occurred_at: now.toISOString(),
            app_id: spec.appId,
            app_version_id: spec.appVersionId,
            data: {
              claim_id: randomUUID(),
              installation_id: installationId,
              pairwise_subject: spec.pairwiseSubject,
              external_account_ref_hash: refHash,
              link_epoch: spec.linkEpoch ?? 1,
            },
          }
        : {
            profile: "atum.link/1",
            event_id: eventId,
            type: "link.unlinked",
            occurred_at: now.toISOString(),
            app_id: spec.appId,
            app_version_id: spec.appVersionId,
            data: {
              installation_id: installationId,
              pairwise_subject: spec.pairwiseSubject,
              external_account_ref_hash: refHash,
              link_epoch: spec.linkEpoch ?? 1,
              reason: "member_disconnected",
              assertions_revoked_at: now.toISOString(),
              data_disposition: "app_retains",
            },
          };

    const payload = {
      profile: "atum.app-lifecycle/2",
      issuer: spec.issuer ?? issuer,
      audience: spec.audience,
      purpose: "app_lifecycle",
      operation: spec.operation,
      app_id: spec.appId,
      app_version_id: spec.appVersionId,
      protocol_version: 0,
      key_id: picked.defaultKeyId,
      issued_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      event,
    };

    const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const input = options.protocol.api.lifecycleV2SigningInput
      ? options.protocol.api.lifecycleV2SigningInput(payloadBytes)
      : signingInput("atum.app-lifecycle.v2\0", payloadBytes);
    let sig = sign(null, input, picked.privateKey).toString("base64url");
    if (spec.tamperSignature) {
      sig = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
    }
    const wirePayload = spec.tamperPayload
      ? Buffer.from(JSON.stringify(payload, null, 1), "utf8")
      : payloadBytes;

    return {
      profile: "atum.app-lifecycle/2",
      event_id: eventId,
      key_id: picked.defaultKeyId,
      signature: sig,
      payload_base64url: wirePayload.toString("base64url"),
    };
  }

  function holdNextSendMessage(): GateHandle {
    let resolveArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      resolveArrived = r;
    });
    let releaseFn!: () => void;
    const releasePromise = new Promise<void>((r) => {
      releaseFn = r;
    });
    const safetyTimer = setTimeout(() => {
      releaseFn();
    }, 3_000);
    const release = (): void => {
      clearTimeout(safetyTimer);
      releaseFn();
    };
    activeGate = { resolveArrived, releasePromise, release };
    return { arrived, release };
  }

  function evaluateAuthorization(rec: StoredLaunchRecord): { status: number; authorized?: boolean } {
    if (rec.authorizeBehavior === "503") return { status: 503 };
    if (rec.authorizeBehavior === "false") return { status: 200, authorized: false };
    if (rec.authorizeBehavior === "true") return { status: 200, authorized: true };
    const allowed = rec.consentActive && rec.botAccessActive && rec.eligible;
    return { status: 200, authorized: allowed };
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      // --- v1 Platform Launch transport (/api/platform/apps/launch/{redeem,session}) ---
      if (
        req.method === "POST" &&
        (url.pathname === "/api/platform/apps/launch/redeem" ||
          url.pathname === "/api/platform/apps/launch/session")
      ) {
        const auth = req.headers.authorization;
        const method = url.pathname.endsWith("/redeem") ? "v1.redeem" : "v1.session";
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "launch_code_invalid" }));
          return;
        }
        const record: RecordedBotApiCall = {
          method,
          path: url.pathname,
          idempotencyKey: undefined,
          body,
          schemaValid: true,
          receivedAt: Date.now(),
        };
        calls.push(record);
        notifyWaiters();

        if (auth !== `Bearer ${launchV1BearerToken}`) {
          record.status = 401;
          record.responseSentAt = Date.now();
          res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "app_credential_invalid" }));
          return;
        }

        if (method === "v1.redeem") {
          const reqBody = body as { profile?: string; code?: string; idempotency_key?: string };
          const stored = typeof reqBody.code === "string" ? launchesByCode.get(reqBody.code) : undefined;
          if (!stored || stored.version !== "v1" || reqBody.profile !== "atum.app-launch-redeem/1") {
            record.status = 400;
            record.responseSentAt = Date.now();
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "launch_code_invalid" }));
            return;
          }
          if (stored.pendingSignatureCount > 0) {
            stored.pendingSignatureCount -= 1;
            record.status = 503;
            record.responseSentAt = Date.now();
            res.writeHead(503, {
              "Content-Type": "application/json; charset=utf-8",
              "Retry-After": String(stored.retryAfterSeconds),
            });
            res.end(JSON.stringify({ error: "temporarily_unavailable" }));
            return;
          }
          record.status = 200;
          record.responseSentAt = Date.now();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(stored.wire));
          return;
        }

        // v1.session
        const reqBody = body as { profile?: string; launch_id?: string };
        const stored = typeof reqBody.launch_id === "string" ? launchesById.get(reqBody.launch_id) : undefined;
        if (!stored || stored.version !== "v1" || reqBody.profile !== "atum.app-launch-session/1") {
          record.status = 200;
          record.responseSentAt = Date.now();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ profile: "atum.app-launch-session/1", authorized: false }));
          return;
        }
        const evalResult = evaluateAuthorization(stored);
        record.status = evalResult.status;
        record.responseSentAt = Date.now();
        if (evalResult.status === 503) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "temporarily_unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ profile: "atum.app-launch-session/1", authorized: Boolean(evalResult.authorized) }));
        return;
      }

      // --- v2 Bot API transport (/bot<token>/<method>) ---
      if (req.method !== "POST" || !url.pathname.startsWith(prefix)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }));
        return;
      }

      const method = url.pathname.slice(prefix.length);
      const idempotencyHeader = req.headers["x-atum-idempotency-key"];
      const idempotencyKey = Array.isArray(idempotencyHeader)
        ? idempotencyHeader[0]
        : idempotencyHeader;

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: invalid JSON" }));
        return;
      }

      const requestSchema = options.protocol.api.BotApiMethodRequestSchemas[method];
      let schemaValid = false;
      let schemaError: string | undefined;
      if (!requestSchema) {
        schemaError = `Unsupported Bot API method: ${method}`;
      } else {
        const parsed = requestSchema.safeParse(body);
        if (parsed.success) {
          schemaValid = true;
        } else {
          schemaError = String(parsed.error);
        }
      }

      if (schemaValid && idempotencyKey !== undefined) {
        const keyCheck = options.protocol.api.BotApiIdempotencyKeySchema.safeParse(idempotencyKey);
        if (!keyCheck.success) {
          schemaValid = false;
          schemaError = `Invalid X-Atum-Idempotency-Key: ${idempotencyKey}`;
        }
      }

      const record: RecordedBotApiCall = {
        method,
        path: url.pathname,
        idempotencyKey,
        body,
        schemaValid,
        schemaError,
        receivedAt: Date.now(),
      };
      calls.push(record);
      notifyWaiters();

      if (method === "sendMessage" && activeGate) {
        const gate = activeGate;
        activeGate = null;
        gate.resolveArrived();
        await gate.releasePromise;
      }

      if (!schemaValid) {
        record.status = 400;
        record.responseSentAt = Date.now();
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: `Bad Request: ${schemaError ?? "invalid request"}`,
          }),
        );
        return;
      }

      if (method === "redeemLaunch") {
        const reqBody = body as {
          code: string;
          idempotency_key: string;
          app_version_id: string;
          audience: string;
          route_id?: string;
        };
        const stored = launchesByCode.get(reqBody.code);
        if (!stored || stored.version !== "v2") {
          record.status = 200;
          record.responseSentAt = Date.now();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, result: { outcome: "invalid" } }));
          return;
        }

        if (stored.pendingSignatureCount > 0) {
          stored.pendingSignatureCount -= 1;
          record.status = 503;
          record.responseSentAt = Date.now();
          res.writeHead(503, {
            "Content-Type": "application/json; charset=utf-8",
            "Retry-After": String(stored.retryAfterSeconds),
          });
          res.end(
            JSON.stringify({
              ok: false,
              error_code: 503,
              description: "Service Unavailable: launch signature pending",
              parameters: { retry_after: stored.retryAfterSeconds },
            }),
          );
          return;
        }

        if (!stored.skipPlatformChecks) {
          const stateOk =
            stored.consentActive &&
            stored.botAccessActive &&
            stored.eligible &&
            reqBody.app_version_id === stored.activeVersionId &&
            reqBody.audience === stored.expectedAudience &&
            (reqBody.route_id === undefined || reqBody.route_id === stored.routeId);
          if (!stateOk) {
            record.status = 200;
            record.responseSentAt = Date.now();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: true, result: { outcome: "invalid" } }));
            return;
          }
        }

        const digest = requestDigest(reqBody);
        let replay = false;
        if (stored.firstRedeemIdempotencyKey !== null) {
          if (
            stored.firstRedeemIdempotencyKey === reqBody.idempotency_key &&
            stored.firstRedeemDigest === digest
          ) {
            replay = true;
          } else if (stored.firstRedeemIdempotencyKey === reqBody.idempotency_key) {
            // Same idempotency key with changed request body -> invalid!
            record.status = 200;
            record.responseSentAt = Date.now();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: true, result: { outcome: "invalid" } }));
            return;
          } else {
            // Second distinct attempt against the same code -> replay: true (or invalid on single-use).
            replay = true;
          }
        } else {
          stored.firstRedeemIdempotencyKey = reqBody.idempotency_key;
          stored.firstRedeemDigest = digest;
        }

        const responseEnvelope = {
          ok: true,
          result: { outcome: "redeemed", replay, wire: stored.wire },
        };
        record.status = 200;
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(responseEnvelope));
        return;
      }

      if (method === "authorizeLaunch") {
        const reqBody = body as { launch_id: string };
        const stored = launchesById.get(reqBody.launch_id);
        if (!stored || stored.version !== "v2") {
          record.status = 200;
          record.responseSentAt = Date.now();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, result: false }));
          return;
        }
        const evalResult = evaluateAuthorization(stored);
        record.status = evalResult.status;
        record.responseSentAt = Date.now();
        if (evalResult.status === 503) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              error_code: 503,
              description: "Service Unavailable: launch authorization unavailable",
            }),
          );
          return;
        }
        const responseEnvelope = { ok: true, result: Boolean(evalResult.authorized) };
        options.protocol.api.BotApiMethodResponseSchemas.authorizeLaunch?.parse(responseEnvelope);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(responseEnvelope));
        return;
      }

      if (method === "sendMessage") {
        const payload = body as { chat_id: number | string; text: string };
        const chatId = typeof payload.chat_id === "string" ? Number(payload.chat_id) : payload.chat_id;
        const responseEnvelope = {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1000),
            chat: {
              id: chatId,
              type: "private",
              first_name: "Ada",
            },
            from: {
              id: 99_001,
              is_bot: true,
              first_name: "Atum Devkit Mock",
            },
            text: payload.text,
          },
        };
        options.protocol.api.BotApiMethodResponseSchemas.sendMessage?.parse(responseEnvelope);
        record.status = 200;
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(responseEnvelope));
        return;
      }

      if (method === "getCapabilities") {
        record.status = 200;
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              spec_level: "atum.bot-api/1.3",
              features: ["rich", "chat_chips"],
            },
          }),
        );
        return;
      }

      if (method === "sendChatAction") {
        record.status = 200;
        record.responseSentAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }

      record.status = 501;
      record.responseSentAt = Date.now();
      res.writeHead(501, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 501,
          description: `Unsupported mock method: ${method}`,
        }),
      );
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock Atum platform failed to bind a loopback TCP port");
  }

  async function waitForCallCount(method: string, count: number, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (calls.filter((c) => c.method === method).length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} "${method}" call(s) on mock platform (saw ${calls.filter((c) => c.method === method).length})`,
        );
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, Math.min(remaining, 100));
        callWaiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }
  }

  async function close(): Promise<void> {
    if (activeGate) {
      activeGate.release();
      activeGate = null;
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    });
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    issuer,
    botToken: options.botToken,
    launchV1BearerToken,
    launchKeyId,
    launchPublicKey: launchPair.publicKey,
    launchPrivateKey: launchPair.privateKey,
    launchPublicKeyBase64Url: ed25519PublicKeyToBase64Url(launchPair.publicKey),
    lifecycleKeyId,
    lifecyclePublicKey: lifecyclePair.publicKey,
    lifecyclePrivateKey: lifecyclePair.privateKey,
    lifecyclePublicKeyBase64Url: ed25519PublicKeyToBase64Url(lifecyclePair.publicKey),
    unknownPrivateKey: unknownPair.privateKey,
    publicKey: launchPair.publicKey,
    privateKey: launchPair.privateKey,
    calls,
    issueV2Launch,
    issueV1Launch,
    setLaunchConsent,
    setLaunchAuthorizeBehavior,
    signLifecycleV2,
    holdNextSendMessage,
    waitForCallCount,
    close,
  };
}
