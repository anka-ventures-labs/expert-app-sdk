import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AppConfig } from "./config.ts";

/**
 * Persistence seam:
 * This starter keeps sessions, bindings, and applied lifecycle event IDs in in-memory Maps
 * for zero-dependency local conformance runs. Before deploying to production, replace this
 * store implementation with durable storage (e.g. PostgreSQL / Redis) so session revocation,
 * monotonic `link_epoch` fencing, and `appliedLifecycleEvents` replay protection survive restarts.
 */

export interface LocalBinding {
  readonly key: string;
  readonly accountId: string;
  readonly displayLabel: string;
  readonly protectedMarker: string;
  readonly pairwiseSubject?: string | undefined;
  installationId?: string | undefined;
  externalAccountRefHash?: string | undefined;
  lastClaimedAt?: string | undefined;
  bindingRevision: number;
  linkEpoch: number;
  state: "linked" | "disconnected";
  unlinkedAt?: string | undefined;
}

export interface ProvisionalSession {
  readonly sessionId: string;
  readonly launchId: string;
  readonly bindingKey: string;
  readonly bindingEpoch: number;
  readonly routeId: string;
  readonly expiresAtMs: number;
}

export interface ActiveSession {
  readonly sessionId: string;
  readonly launchId: string;
  readonly bindingKey: string;
  readonly bindingEpoch: number;
  readonly routeId: string;
  readonly expiresAtMs: number;
  revoked: boolean;
}

export type RequestSessionState =
  | { readonly kind: "guest" }
  | { readonly kind: "expired" }
  | { readonly kind: "disconnected"; readonly session: ActiveSession; readonly binding: LocalBinding }
  | { readonly kind: "linked"; readonly session: ActiveSession; readonly binding: LocalBinding };

export interface AppliedLifecycleRecord {
  readonly eventId: string;
  readonly operation: "claim.redeemed" | "link.unlinked";
  readonly appVersionId: string;
  readonly applied: boolean;
  readonly linkEpoch: number;
  readonly appliedAt: string;
}

export interface LifecycleMutationResult {
  readonly applied: boolean;
  readonly reason: "applied" | "stale_epoch" | "account_not_found";
}

export interface AppStore {
  readonly bindings: Map<string, LocalBinding>;
  readonly provisionalSessions: Map<string, ProvisionalSession>;
  readonly activeSessions: Map<string, ActiveSession>;
  readonly launchToSessionId: Map<string, string>;
  readonly appliedLifecycleEvents: Map<string, AppliedLifecycleRecord>;
  getBotBinding(botId: string, userId: number): LocalBinding | undefined;
  getPairwiseBinding(issuer: string, pairwiseSubject: string): LocalBinding | undefined;
  reserveProvisionalSession(params: {
    launchId: string;
    bindingKey: string;
    routeId: string;
    ttlMs?: number;
  }): ProvisionalSession;
  activateProvisionalSession(launchId: string): ActiveSession | null;
  revokeProvisionalSession(launchId: string): void;
  getActiveSessionByLaunchId(launchId: string): ActiveSession | undefined;
  applyClaimRedeemed(params: {
    pairwiseSubject: string;
    installationId: string;
    externalAccountRefHash: string;
    linkEpoch: number;
    occurredAt: string;
  }): LifecycleMutationResult;
  disconnectByPairwiseSubject(
    pairwiseSubject: string,
    linkEpoch: number,
    revokedAt: string,
  ): LifecycleMutationResult;
  readSessionFromRequest(req: IncomingMessage): RequestSessionState;
}

export const SESSION_COOKIE_NAME = "atum_session";

export function botBindingKey(botId: string, userId: number): string {
  return `bot_api:${botId}:${userId}`;
}

export function pairwiseBindingKey(issuer: string, pairwiseSubject: string): string {
  return `pairwise:${issuer}:${pairwiseSubject}`;
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

export function createAppStore(config: AppConfig): AppStore {
  const bindings = new Map<string, LocalBinding>();
  const provisionalSessions = new Map<string, ProvisionalSession>();
  const activeSessions = new Map<string, ActiveSession>();
  const launchToSessionId = new Map<string, string>();
  const appliedLifecycleEvents = new Map<string, AppliedLifecycleRecord>();

  for (const seed of config.seedBindings) {
    if (seed.botId !== undefined && seed.userId !== undefined) {
      const key = botBindingKey(seed.botId, seed.userId);
      bindings.set(key, {
        key,
        accountId: seed.accountId,
        displayLabel: seed.displayLabel,
        protectedMarker: seed.protectedMarker,
        pairwiseSubject: seed.pairwiseSubject,
        bindingRevision: seed.bindingRevision,
        linkEpoch: seed.linkEpoch ?? 1,
        state: "linked",
      });
    }
    if (seed.pairwiseSubject !== undefined) {
      const pKey = pairwiseBindingKey(config.issuer, seed.pairwiseSubject);
      bindings.set(pKey, {
        key: pKey,
        accountId: seed.accountId,
        displayLabel: seed.displayLabel,
        protectedMarker: seed.protectedMarker,
        pairwiseSubject: seed.pairwiseSubject,
        bindingRevision: seed.bindingRevision,
        linkEpoch: seed.linkEpoch ?? 1,
        state: "linked",
      });
    }
  }

  function getBotBinding(botId: string, userId: number): LocalBinding | undefined {
    return bindings.get(botBindingKey(botId, userId));
  }

  function getPairwiseBinding(issuer: string, pairwiseSubject: string): LocalBinding | undefined {
    return bindings.get(pairwiseBindingKey(issuer, pairwiseSubject));
  }

  function revokeSessionsForBinding(bindingKey: string, belowEpoch?: number): void {
    for (const [launchId, prov] of provisionalSessions.entries()) {
      if (prov.bindingKey !== bindingKey) continue;
      if (belowEpoch !== undefined && prov.bindingEpoch >= belowEpoch) continue;
      provisionalSessions.delete(launchId);
    }
    for (const session of activeSessions.values()) {
      if (session.bindingKey !== bindingKey) continue;
      if (belowEpoch !== undefined && session.bindingEpoch >= belowEpoch) continue;
      session.revoked = true;
    }
  }

  function reserveProvisionalSession(params: {
    launchId: string;
    bindingKey: string;
    routeId: string;
    ttlMs?: number;
  }): ProvisionalSession {
    const binding = bindings.get(params.bindingKey);
    if (!binding || binding.state !== "linked") {
      throw new Error(`Cannot reserve provisional session: binding ${params.bindingKey} is not linked`);
    }
    const currentEpoch = binding.linkEpoch;

    const existingSessionId = launchToSessionId.get(params.launchId);
    const existingActive = existingSessionId ? activeSessions.get(existingSessionId) : undefined;
    if (existingActive && !existingActive.revoked && existingActive.bindingEpoch === currentEpoch) {
      const reused: ProvisionalSession = {
        sessionId: existingActive.sessionId,
        launchId: existingActive.launchId,
        bindingKey: existingActive.bindingKey,
        bindingEpoch: existingActive.bindingEpoch,
        routeId: existingActive.routeId,
        expiresAtMs: existingActive.expiresAtMs,
      };
      provisionalSessions.set(params.launchId, reused);
      return reused;
    }

    const existingProvisional = provisionalSessions.get(params.launchId);
    if (existingProvisional && existingProvisional.bindingEpoch === currentEpoch) {
      return existingProvisional;
    }

    const session: ProvisionalSession = {
      sessionId: `sess_${randomBytes(24).toString("base64url")}`,
      launchId: params.launchId,
      bindingKey: params.bindingKey,
      bindingEpoch: currentEpoch,
      routeId: params.routeId,
      expiresAtMs: Date.now() + (params.ttlMs ?? 30 * 60 * 1000),
    };
    provisionalSessions.set(params.launchId, session);
    return session;
  }

  function activateProvisionalSession(launchId: string): ActiveSession | null {
    const provisional = provisionalSessions.get(launchId);
    if (!provisional) {
      return null;
    }
    provisionalSessions.delete(launchId);
    const binding = bindings.get(provisional.bindingKey);
    if (!binding || binding.state !== "linked" || provisional.bindingEpoch !== binding.linkEpoch) {
      return null;
    }
    const existing = activeSessions.get(provisional.sessionId);
    if (existing && !existing.revoked && existing.bindingEpoch === binding.linkEpoch) {
      return existing;
    }
    const active: ActiveSession = {
      sessionId: provisional.sessionId,
      launchId: provisional.launchId,
      bindingKey: provisional.bindingKey,
      bindingEpoch: provisional.bindingEpoch,
      routeId: provisional.routeId,
      expiresAtMs: provisional.expiresAtMs,
      revoked: false,
    };
    activeSessions.set(active.sessionId, active);
    launchToSessionId.set(launchId, active.sessionId);
    return active;
  }

  function revokeProvisionalSession(launchId: string): void {
    const provisional = provisionalSessions.get(launchId);
    if (provisional) {
      provisionalSessions.delete(launchId);
      const active = activeSessions.get(provisional.sessionId);
      if (active) {
        active.revoked = true;
      }
    }
    const mappedId = launchToSessionId.get(launchId);
    if (mappedId) {
      const active = activeSessions.get(mappedId);
      if (active) {
        active.revoked = true;
      }
    }
  }

  function getActiveSessionByLaunchId(launchId: string): ActiveSession | undefined {
    const id = launchToSessionId.get(launchId);
    if (!id) return undefined;
    const session = activeSessions.get(id);
    if (!session || session.revoked || session.expiresAtMs <= Date.now()) return undefined;
    const binding = bindings.get(session.bindingKey);
    if (!binding || binding.state !== "linked" || session.bindingEpoch !== binding.linkEpoch) {
      return undefined;
    }
    return session;
  }

  function applyClaimRedeemed(params: {
    pairwiseSubject: string;
    installationId: string;
    externalAccountRefHash: string;
    linkEpoch: number;
    occurredAt: string;
  }): LifecycleMutationResult {
    let foundAny = false;
    let appliedAny = false;
    for (const binding of bindings.values()) {
      if (binding.pairwiseSubject !== params.pairwiseSubject) continue;
      foundAny = true;
      // Monotonic link_epoch fencing (spec/lifecycle/v2): only strictly higher epochs mutate state.
      if (params.linkEpoch > binding.linkEpoch) {
        binding.linkEpoch = params.linkEpoch;
        binding.state = "linked";
        binding.unlinkedAt = undefined;
        binding.installationId = params.installationId;
        binding.externalAccountRefHash = params.externalAccountRefHash;
        binding.lastClaimedAt = params.occurredAt;
        // Fence any prior-epoch active/provisional sessions so relinking NEVER restores old cookies.
        revokeSessionsForBinding(binding.key, params.linkEpoch);
        appliedAny = true;
      }
    }
    if (!foundAny) {
      return { applied: false, reason: "account_not_found" };
    }
    return appliedAny
      ? { applied: true, reason: "applied" }
      : { applied: false, reason: "stale_epoch" };
  }

  function disconnectByPairwiseSubject(
    pairwiseSubject: string,
    linkEpoch: number,
    revokedAt: string,
  ): LifecycleMutationResult {
    let foundAny = false;
    let appliedAny = false;
    for (const binding of bindings.values()) {
      if (binding.pairwiseSubject !== pairwiseSubject) continue;
      foundAny = true;
      // Monotonic link_epoch fencing: strictly higher epoch disconnects, advances epoch, and revokes sessions.
      if (linkEpoch > binding.linkEpoch) {
        binding.linkEpoch = linkEpoch;
        binding.state = "disconnected";
        binding.unlinkedAt = revokedAt;
        revokeSessionsForBinding(binding.key);
        appliedAny = true;
      }
    }
    if (!foundAny) {
      return { applied: false, reason: "account_not_found" };
    }
    return appliedAny
      ? { applied: true, reason: "applied" }
      : { applied: false, reason: "stale_epoch" };
  }

  function readSessionFromRequest(req: IncomingMessage): RequestSessionState {
    const cookies = parseCookieHeader(req.headers.cookie);
    const sessionId = cookies.get(SESSION_COOKIE_NAME);
    if (!sessionId) {
      return { kind: "guest" };
    }
    const session = activeSessions.get(sessionId);
    if (!session || session.expiresAtMs <= Date.now()) {
      return { kind: "expired" };
    }
    const binding = bindings.get(session.bindingKey);
    if (!binding) {
      return { kind: "expired" };
    }
    if (binding.state === "disconnected") {
      return { kind: "disconnected", session, binding };
    }
    // Fence active authorization strictly by revoked status and bindingEpoch === binding.linkEpoch.
    if (session.revoked || session.bindingEpoch !== binding.linkEpoch) {
      return { kind: "expired" };
    }
    return { kind: "linked", session, binding };
  }

  return {
    bindings,
    provisionalSessions,
    activeSessions,
    launchToSessionId,
    appliedLifecycleEvents,
    getBotBinding,
    getPairwiseBinding,
    reserveProvisionalSession,
    activateProvisionalSession,
    revokeProvisionalSession,
    getActiveSessionByLaunchId,
    applyClaimRedeemed,
    disconnectByPairwiseSubject,
    readSessionFromRequest,
  };
}
