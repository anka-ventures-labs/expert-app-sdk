import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config.ts";

/**
 * Persistence seam:
 * Keeps sessions, bindings, monotonic `link_epoch`, and applied lifecycle event IDs in memory
 * for zero-dependency runs, and persists them atomically via write-and-rename when
 * `ATUM_STORE_PATH` is configured so replay protection and epoch fencing survive restarts.
 *
 * With `ATUM_CHIP_REFRESH_ENABLED`, every link change also queues one binding report in the
 * same snapshot write as the change itself, so a crash never leaves a change unreported.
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
  readonly pairwiseSubject: string;
  readonly operation: "claim.redeemed" | "link.unlinked";
  readonly appVersionId: string;
  readonly applied: boolean;
  readonly linkEpoch: number;
  readonly appliedAt: string;
}

export interface PendingClaimRecord {
  readonly claimId: string;
  readonly accountId: string;
  readonly externalAccountRefHash: string;
  readonly returnUri: string;
  readonly expiresAt: string;
  readonly createdAt: string;
}

/** One link transition. Keep its identity stable until Atum settles it. */
export interface BindingReportRecord {
  readonly userId: number;
  readonly state: "linked" | "unlinked";
  readonly reportId: string;
  readonly reportSeq: number;
  readonly queuedAtMs: number;
  settled: boolean;
  /** Atum's binding revision, learned from the report answer. */
  platformBindingRevision?: number | undefined;
}

export interface LifecycleMutationResult {
  readonly applied: boolean;
  readonly reason: "applied" | "stale_epoch" | "account_not_found";
}

interface PersistedStoreSnapshot {
  readonly version: 1;
  readonly bindings: readonly [string, LocalBinding][];
  readonly provisionalSessions: readonly [string, ProvisionalSession][];
  readonly activeSessions: readonly [string, ActiveSession][];
  readonly launchToSessionId: readonly [string, string][];
  readonly appliedLifecycleEvents: readonly [string, AppliedLifecycleRecord][];
  readonly pendingClaims: readonly [string, PendingClaimRecord][];
  readonly bindingReports?: readonly [number, BindingReportRecord][];
  readonly earlierReports?: readonly BindingReportRecord[];
}

export interface AppStore {
  readonly bindings: Map<string, LocalBinding>;
  readonly provisionalSessions: Map<string, ProvisionalSession>;
  readonly activeSessions: Map<string, ActiveSession>;
  readonly launchToSessionId: Map<string, string>;
  readonly appliedLifecycleEvents: Map<string, AppliedLifecycleRecord>;
  readonly pendingClaims: Map<string, PendingClaimRecord>;
  readonly bindingReports: Map<number, BindingReportRecord>;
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
    claimId: string;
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
  recordAppliedLifecycleEvent(record: AppliedLifecycleRecord): void;
  recordPendingClaim(record: PendingClaimRecord): void;
  /** Reports not yet settled with Atum, oldest sequence first. */
  pendingBindingReports(): readonly BindingReportRecord[];
  /** Settle only this report, even if another transition is already queued. */
  settleBindingReport(reportId: string, platformBindingRevision?: number): void;
  /** Report a verified link again when the last settled report is older than `maxAgeMs`. */
  requeueLinkedBindingReport(userId: number, maxAgeMs: number): void;
  readSessionFromRequest(req: IncomingMessage): RequestSessionState;
}

export const SESSION_COOKIE_NAME = "atum_session";

export function botBindingKey(botId: string, userId: number): string {
  return `bot_api:${botId}:${userId}`;
}

function botUserIdOf(binding: LocalBinding): number | null {
  const match = /^bot_api:[^:]+:([1-9][0-9]*)$/u.exec(binding.key);
  return match ? Number(match[1]) : null;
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
  const pendingClaims = new Map<string, PendingClaimRecord>();
  const bindingReports = new Map<number, BindingReportRecord>();
  const earlierReports = new Map<string, BindingReportRecord>();
  let lastReportSeq = 0;

  const storePath = config.storePath;

  function loadSnapshot(): void {
    if (!storePath || !existsSync(storePath)) return;
    const raw = JSON.parse(readFileSync(storePath, "utf8")) as Partial<PersistedStoreSnapshot>;
    if (raw.version !== 1) return;
    for (const [k, v] of raw.bindings ?? []) bindings.set(k, { ...v });
    for (const [k, v] of raw.provisionalSessions ?? []) provisionalSessions.set(k, { ...v });
    for (const [k, v] of raw.activeSessions ?? []) activeSessions.set(k, { ...v });
    for (const [k, v] of raw.launchToSessionId ?? []) launchToSessionId.set(k, v);
    for (const [k, v] of raw.appliedLifecycleEvents ?? []) appliedLifecycleEvents.set(k, { ...v });
    for (const [k, v] of raw.pendingClaims ?? []) pendingClaims.set(k, { ...v });
    for (const report of raw.earlierReports ?? []) earlierReports.set(report.reportId, report);
    for (const [k, v] of raw.bindingReports ?? []) {
      bindingReports.set(k, { ...v });
      lastReportSeq = Math.max(lastReportSeq, v.reportSeq);
    }
  }

  function persistSnapshot(): void {
    if (!storePath) return;
    const dir = dirname(storePath);
    mkdirSync(dir, { recursive: true });
    const snapshot: PersistedStoreSnapshot = {
      version: 1,
      bindings: [...bindings.entries()],
      provisionalSessions: [...provisionalSessions.entries()],
      activeSessions: [...activeSessions.entries()],
      launchToSessionId: [...launchToSessionId.entries()],
      appliedLifecycleEvents: [...appliedLifecycleEvents.entries()],
      pendingClaims: [...pendingClaims.entries()],
      bindingReports: [...bindingReports.entries()],
      earlierReports: [...earlierReports.values()],
    };
    const tmpPath = join(dir, `.atum-store.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, storePath);
  }

  // Load persisted state first so restarts preserve mutated epochs, revocations, and applied event IDs.
  loadSnapshot();

  for (const seed of config.seedBindings) {
    if (seed.botId !== undefined && seed.userId !== undefined) {
      const key = botBindingKey(seed.botId, seed.userId);
      if (!bindings.has(key)) {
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
    }
    if (seed.pairwiseSubject !== undefined) {
      const pKey = pairwiseBindingKey(config.issuer, seed.pairwiseSubject);
      if (!bindings.has(pKey)) {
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
  }

  /**
   * Queue the report for a link change. The caller's next `persistSnapshot()` writes the
   * change and its report together. `reportSeq` must only ever increase per person: a real
   * database takes it from a sequence in the same transaction. The clock floor keeps it
   * increasing when this in-memory store restarts without `ATUM_STORE_PATH`.
   */
  function queueBindingReport(binding: LocalBinding): void {
    const userId = botUserIdOf(binding);
    if (userId === null) return;
    const prior = bindingReports.get(userId);
    if (!config.chipRefreshEnabled && !prior) return;
    // Skipping an intervening unlink would keep the old chip generation alive.
    if (prior && !prior.settled) earlierReports.set(prior.reportId, prior);
    lastReportSeq = Math.max(lastReportSeq + 1, Date.now());
    bindingReports.set(userId, {
      userId,
      state: binding.state === "linked" ? "linked" : "unlinked",
      reportId: `rb_${randomBytes(18).toString("base64url")}`,
      reportSeq: lastReportSeq,
      queuedAtMs: Date.now(),
      settled: false,
    });
  }

  // A link that predates the subscription has never been reported: Atum sends no hint for it until it is.
  for (const binding of bindings.values()) {
    const userId = botUserIdOf(binding);
    if (userId !== null && binding.state === "linked" && !bindingReports.has(userId)) {
      queueBindingReport(binding);
    }
  }

  function pendingBindingReports(): readonly BindingReportRecord[] {
    return [...earlierReports.values(), ...bindingReports.values()]
      .filter((report) => !report.settled)
      .sort((a, b) => a.reportSeq - b.reportSeq);
  }

  function settleBindingReport(reportId: string, platformBindingRevision?: number): void {
    if (earlierReports.delete(reportId)) {
      persistSnapshot();
      return;
    }
    for (const report of bindingReports.values()) {
      if (report.reportId !== reportId) continue;
      report.settled = true;
      report.platformBindingRevision = platformBindingRevision;
      persistSnapshot();
      return;
    }
  }

  function requeueLinkedBindingReport(userId: number, maxAgeMs: number): void {
    const binding = getBotBinding(config.botId, userId);
    const last = bindingReports.get(userId);
    if (!binding || binding.state !== "linked") return;
    if (last && (!last.settled || Date.now() - last.queuedAtMs < maxAgeMs)) return;
    queueBindingReport(binding);
    persistSnapshot();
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
      persistSnapshot();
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
    persistSnapshot();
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
      persistSnapshot();
      return null;
    }
    const existing = activeSessions.get(provisional.sessionId);
    if (existing && !existing.revoked && existing.bindingEpoch === binding.linkEpoch) {
      persistSnapshot();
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
    persistSnapshot();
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
    persistSnapshot();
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
    claimId: string;
    pairwiseSubject: string;
    installationId: string;
    externalAccountRefHash: string;
    linkEpoch: number;
    occurredAt: string;
  }): LifecycleMutationResult {
    const pending = pendingClaims.get(params.claimId);
    const key = pairwiseBindingKey(config.issuer, params.pairwiseSubject);
    const existing = bindings.get(key);
    if (pending && (pending.externalAccountRefHash !== params.externalAccountRefHash ||
        (existing && existing.accountId !== pending.accountId))) {
      return { applied: false, reason: "account_not_found" };
    }
    if (!existing && pending?.accountId) {
      // A delayed first delivery must not undo a newer unlink received first.
      for (const record of appliedLifecycleEvents.values()) {
        if (record.pairwiseSubject === params.pairwiseSubject && record.linkEpoch >= params.linkEpoch) {
          return { applied: false, reason: "stale_epoch" };
        }
      }
      // Only a locally authenticated account and a matching signed claim can
      // establish a new pairwise binding. Bot identity is a separate authority.
      bindings.set(key, {
        key, accountId: pending.accountId, displayLabel: pending.accountId, protectedMarker: "",
        pairwiseSubject: params.pairwiseSubject, bindingRevision: 1, linkEpoch: 0, state: "disconnected",
      });
    }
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
        queueBindingReport(binding);
        appliedAny = true;
      }
    }
    if (!foundAny) {
      return { applied: false, reason: "account_not_found" };
    }
    if (appliedAny) {
      return { applied: true, reason: "applied" };
    }
    return { applied: false, reason: "stale_epoch" };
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
        queueBindingReport(binding);
        appliedAny = true;
      }
    }
    if (!foundAny) {
      return { applied: false, reason: "account_not_found" };
    }
    if (appliedAny) {
      return { applied: true, reason: "applied" };
    }
    return { applied: false, reason: "stale_epoch" };
  }

  function recordAppliedLifecycleEvent(record: AppliedLifecycleRecord): void {
    // Publish the mutation, revocations and replay marker in one rename.
    appliedLifecycleEvents.set(record.eventId, record);
    persistSnapshot();
  }

  function recordPendingClaim(record: PendingClaimRecord): void {
    pendingClaims.set(record.claimId, record);
    persistSnapshot();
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
    pendingClaims,
    bindingReports,
    getBotBinding,
    getPairwiseBinding,
    reserveProvisionalSession,
    activateProvisionalSession,
    revokeProvisionalSession,
    getActiveSessionByLaunchId,
    applyClaimRedeemed,
    disconnectByPairwiseSubject,
    recordAppliedLifecycleEvent,
    recordPendingClaim,
    pendingBindingReports,
    settleBindingReport,
    requeueLinkedBindingReport,
    readSessionFromRequest,
  };
}
