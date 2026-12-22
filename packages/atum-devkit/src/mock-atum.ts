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
  readonly receivedAtHr: bigint;
  readonly outboundStartNs: bigint;
  status?: number | undefined;
  responseBody?: unknown;
  responseSentAt?: number | undefined;
  responseSentAtHr?: bigint | undefined;
  code?: string | undefined;
  launchId?: string | undefined;
  authorized?: boolean | undefined;
}

export interface GateHandle {
  readonly arrived: Promise<{
    readonly method: string;
    readonly receivedAtHr: bigint;
    readonly outboundStartNs: bigint;
  }>;
  isReleased(): boolean;
  release(): void;
}

export type AuthorizeBehavior = "state" | "true" | "false" | "503";

export interface MutableBotBindingAuthority {
  linked: boolean;
  bindingRevision: number;
  consentCurrent: boolean;
}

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
  readonly withdrawConsentAfterRedeem?: boolean | undefined;
  readonly onAfterRedeem?: ((launchId: string) => void) | undefined;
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
  readonly retryAfterSeconds?: number | undefined;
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
  readonly appVersionId: string;
  readonly routeId: string;
  readonly botId: string | null;
  readonly userId: number | null;
  readonly subjectBindingRevision: number | null;
  readonly expiresAtMs: number;
  readonly skipPlatformChecks: boolean;
  pendingSignatureCount: number;
  readonly retryAfterSeconds: number;
  consentActive: boolean;
  botAccessActive: boolean;
  eligible: boolean;
  authorizeBehavior: AuthorizeBehavior;
  readonly withdrawConsentAfterRedeem: boolean;
  readonly onAfterRedeem?: ((launchId: string) => void) | undefined;
  firstRedeemIdempotencyKey: string | null;
  firstRedeemDigest: string | null;
}

export const OUTBOUND_REPLY_METHODS = new Set([
  "sendMessage",
  "sendPhoto",
  "setChatChips",
  "sendChatAction",
  "editMessageText",
  "answerCallbackQuery",
]);

/**
 * Methods that put something in front of the person. `setChatChips` is left
 * out on purpose: it is the one mutation a `chip_refresh` hint may cause, so a
 * "sent no message" assertion must not count it.
 */
export const OUTBOUND_MESSAGING_METHODS: ReadonlySet<string> = new Set(
  [...OUTBOUND_REPLY_METHODS].filter((method) => method !== "setChatChips"),
);

const ALLOWED_UPDATE_ORDER = ["message", "chip_dismiss", "chip_refresh"] as const;

export interface MockWebhookRegistration {
  readonly url: string;
  readonly secretToken: string;
  /** Canonical order, as the platform stores it. */
  readonly allowedUpdates: readonly string[];
  readonly maxConnections: number;
}

export type MockChipRefreshReason = "expired" | "empty" | "never_set";

/** The platform's view of one person's link, built only from `reportBinding`. */
export interface MockBindingReportState {
  readonly userId: number;
  readonly lastReportSeq: number;
  readonly lastReportId: string;
  readonly lastState: "linked" | "unlinked";
  readonly bindingRevision: number;
  readonly linked: boolean;
  readonly linkConfirmed: boolean;
}

export interface MockRefreshChipsOptions {
  /**
   * Posts the update and returns the HTTP status, or `null` when the outcome
   * is uncertain. Defaults to a POST to the registered URL with its secret.
   */
  readonly deliver?:
    | ((update: Record<string, unknown>, registration: MockWebhookRegistration) => Promise<number | null>)
    | undefined;
  /** Send even to a chat the platform would never hint (not linked, or fenced). Leaves the fence alone. */
  readonly force?: boolean | undefined;
  /** Reuse an earlier `update_id` to replay a delivery. */
  readonly updateId?: number | undefined;
}

export type MockRefreshChipsResult =
  | { readonly sent: false; readonly skipped: "not_subscribed" | "not_linked" | "fenced" }
  | {
      readonly sent: true;
      readonly update: Record<string, unknown>;
      readonly status: number | null;
      /** True when the chat is fenced after this delivery. */
      readonly fenced: boolean;
    };

export interface MockSendTextOptions {
  /**
   * `atum_panel_context` for the message: what the person had open in the side
   * panel. Sent exactly as given and never checked, so a test can also send one
   * that the app must ignore.
   */
  readonly panelContext?: unknown;
  /** Reuse an earlier `update_id` to replay a delivery. */
  readonly updateId?: number | undefined;
  /** Posts the update instead of the default POST to the registered URL. See {@link MockRefreshChipsOptions}. */
  readonly deliver?: MockRefreshChipsOptions["deliver"];
}

export interface MockSendTextResult {
  readonly update: Record<string, unknown>;
  /** HTTP status of the app's webhook, or `null` when the outcome is uncertain. */
  readonly status: number | null;
}

export interface MockIntakeFileRecord {
  readonly role: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  storage_state: "expected" | "stored" | "missing";
}

export interface MockIntakeSubmissionRecord {
  readonly id: string;
  state: string;
  readonly origin: string;
  readonly requested_slug: string;
  readonly app_revision: string;
  readonly submission_digest: string;
  readonly bundle_id: string;
  readonly manifest_sha256: string;
  readonly predecessor_version_id: string | null;
  readonly supersedes_submission_id: string | null;
  readonly files: MockIntakeFileRecord[];
  domain_proof: {
    readonly path: string;
    expires_at: string | null;
    attempts_remaining: number;
    proven_at: string | null;
  } | null;
  decision: {
    readonly decision: "accept" | "request_changes" | "reject";
    readonly reason: string | null;
    readonly decided_at: string;
  } | null;
  readonly problems: { readonly code: string; readonly path: string | null; readonly message: string }[];
  withdrawal_requested_at: string | null;
  readonly begun_at: string;
  received_at: string | null;
  state_changed_at: string;
}

export interface MockAtumPlatform {
  readonly origin: string;
  readonly port: number;
  readonly issuer: string;
  readonly botToken: string;
  readonly launchV1BearerToken: string;
  readonly claimBearer: string;
  readonly developerToken: string;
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
  readonly issuedCodes: ReadonlySet<string>;
  readonly issuedLaunchIds: ReadonlySet<string>;
  readonly intakeSubmissions: ReadonlyMap<string, MockIntakeSubmissionRecord>;
  readonly intakeStoredBytes: ReadonlyMap<string, Buffer>;
  markIntakeFileMissing(submissionId: string, path: string): void;
  setActiveVersionId(versionId: string | null): void;
  setBotAccessActive(active: boolean): void;
  setEligible(eligible: boolean): void;
  setUserBinding(botId: string, userId: number, state: MutableBotBindingAuthority): void;
  setUserConsent(botId: string, userId: number, current: boolean): void;
  setUserBindingRevision(botId: string, userId: number, revision: number): void;
  setUserLinked(botId: string, userId: number, linked: boolean): void;
  issueV2Launch(spec: IssueV2LaunchSpec): IssuedLaunchHandle;
  issueV1Launch(spec: IssueV1LaunchSpec): IssuedLaunchHandle;
  setLaunchConsent(launchId: string, active: boolean): void;
  setLaunchAuthorizeBehavior(launchId: string, behavior: AuthorizeBehavior): void;
  signLifecycleV2(spec: LifecycleV2SignSpec): Record<string, unknown>;
  holdNextOutboundReply(predicate?: (method: string, body: unknown) => boolean): GateHandle;
  holdNextSendMessage(): GateHandle;
  /** The live `setWebhook` registration, or `null` before one (and after `deleteWebhook`). */
  readonly webhookRegistration: MockWebhookRegistration | null;
  getChatChips(chatId: number): { readonly revision: number; readonly chips: readonly unknown[] };
  getBindingReport(userId: number): MockBindingReportState | undefined;
  /**
   * Send one `chip_refresh` hint the way the platform would: only to a
   * subscribed app, only for a chat reported `linked`, and never while the
   * chat is fenced. The fence is armed when the hint is sent and removed only
   * by a 2xx answer or by a newer applied `linked` report.
   */
  refreshChips(
    chatId: number,
    reason: MockChipRefreshReason,
    options?: MockRefreshChipsOptions,
  ): Promise<MockRefreshChipsResult>;
  /** Post a private text to the registered webhook, as if the person in this chat typed it. */
  sendText(chatId: number, text: string, options?: MockSendTextOptions): Promise<MockSendTextResult>;
  /**
   * Press the newest `atum_reply` button with this text in the chat. Its reply
   * comes back to the app as the person's own message, as it does in Atum.
   */
  pressReply(chatId: number, buttonText: string, options?: MockSendTextOptions): Promise<MockSendTextResult>;
  waitForCallCount(method: string, count: number, timeoutMs?: number): Promise<void>;
  waitForMatchingCall(
    predicate: (call: RecordedBotApiCall) => boolean,
    description: string,
    timeoutMs?: number,
  ): Promise<RecordedBotApiCall>;
  close(): Promise<void>;
}

function ed25519PublicKeyToBase64Url(publicKey: KeyObject): string {
  const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - 32).toString("base64url");
}

function requestDigest(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req);
  const text = raw.toString("utf8");
  return text.length > 0 ? JSON.parse(text) : {};
}

export async function startMockAtumPlatform(options: {
  readonly protocol: ResolvedProtocolInfo;
  readonly botToken: string;
  readonly launchV1BearerToken?: string | undefined;
  readonly claimBearer?: string | undefined;
  readonly developerToken?: string | undefined;
  readonly issuer?: string | undefined;
  readonly activeVersionId?: string | undefined;
  /** `false` models a platform with the feature off: a `chip_refresh` subscription is refused with HTTP 400. */
  readonly chipRefreshAvailable?: boolean | undefined;
  /** List `panel_context` in `getCapabilities`, as a platform with Bot API 1.7 does. */
  readonly panelContextAvailable?: boolean | undefined;
}): Promise<MockAtumPlatform> {
  // Separate per-run ephemeral Ed25519 key pairs & per-run unique key IDs (§4.4).
  const launchPair = generateKeyPairSync("ed25519");
  const lifecyclePair = generateKeyPairSync("ed25519");
  const unknownPair = generateKeyPairSync("ed25519");
  const runNonce = randomBytes(6).toString("hex");
  const launchKeyId = `devkit-launch-${runNonce}`;
  const lifecycleKeyId = `devkit-lifecycle-${runNonce}`;
  const issuer = options.issuer ?? "https://platform.devkit.atum.test";
  const launchV1BearerToken =
    options.launchV1BearerToken ?? "atum_v1_synthetic_launch_bearer_0001";
  const claimBearer =
    options.claimBearer ?? "claim_synthetic_devkit_test_bearer_0001";
  const developerToken =
    options.developerToken ?? "atum_dev_synthetic_token_0001";

  const intakeSubmissions = new Map<string, MockIntakeSubmissionRecord>();
  const intakeStoredBytes = new Map<string, Buffer>();
  const intakeChallengeTokens = new Map<string, string>();
  const claimIdempotency = new Map<string, { claimId: string; expiresAt: string }>();

  function markIntakeFileMissing(submissionId: string, path: string): void {
    const sub = intakeSubmissions.get(submissionId);
    if (!sub || sub.state !== "uploading") return;
    const entry = sub.files.find((f) => f.path === path);
    if (entry) {
      entry.storage_state = "missing";
      intakeStoredBytes.delete(`${submissionId}/${entry.sha256}`);
    }
  }

  const calls: RecordedBotApiCall[] = [];
  const chipRefreshAvailable = options.chipRefreshAvailable ?? true;
  let webhookRegistration: MockWebhookRegistration | null = null;
  const chatChips = new Map<number, { revision: number; chips: readonly unknown[] }>();
  // Built only from reportBinding. Launch authority (userBindings) is a separate ledger.
  const bindingReports = new Map<number, MockBindingReportState>();
  // Identify the lease itself. An older 2xx must not clear a replacement lease.
  const refreshFences = new Map<number, symbol>();
  let nextRefreshUpdateId = 910_001;
  let nextTextUpdateId = 920_001;
  const launchesByCode = new Map<string, StoredLaunchRecord>();
  const launchesById = new Map<string, StoredLaunchRecord>();
  const issuedCodes = new Set<string>();
  const issuedLaunchIds = new Set<string>();
  const prefix = `/bot${options.botToken}/`;
  let nextMessageId = 1001;
  let callWaiters: (() => void)[] = [];

  // Mutable platform authority state mirroring 0630_bot_panel_current_consent.sql:
  // re-evaluated on issue, redeem/replay, and authorizeLaunch.
  let authorityActiveVersionId: string | null = options.activeVersionId ?? null;
  let authorityBotAccessActive = true;
  let authorityEligible = true;
  const userBindings = new Map<string, MutableBotBindingAuthority>();

  function bindingMapKey(botId: string, userId: number): string {
    return `${botId}:${userId}`;
  }

  function ensureUserBinding(botId: string, userId: number, initialRevision: number): MutableBotBindingAuthority {
    const key = bindingMapKey(botId, userId);
    let existing = userBindings.get(key);
    if (!existing) {
      existing = { linked: true, bindingRevision: initialRevision, consentCurrent: true };
      userBindings.set(key, existing);
    }
    return existing;
  }

  function setActiveVersionId(versionId: string | null): void {
    authorityActiveVersionId = versionId;
  }

  function setBotAccessActive(active: boolean): void {
    authorityBotAccessActive = active;
  }

  function setEligible(eligible: boolean): void {
    authorityEligible = eligible;
  }

  function setUserBinding(botId: string, userId: number, state: MutableBotBindingAuthority): void {
    userBindings.set(bindingMapKey(botId, userId), { ...state });
  }

  function setUserConsent(botId: string, userId: number, current: boolean): void {
    const key = bindingMapKey(botId, userId);
    const existing = userBindings.get(key);
    if (existing) {
      existing.consentCurrent = current;
    } else {
      userBindings.set(key, { linked: true, bindingRevision: 0, consentCurrent: current });
    }
  }

  function setUserBindingRevision(botId: string, userId: number, revision: number): void {
    const key = bindingMapKey(botId, userId);
    const existing = userBindings.get(key);
    if (existing) {
      existing.bindingRevision = revision;
    } else {
      userBindings.set(key, { linked: true, bindingRevision: revision, consentCurrent: true });
    }
  }

  function setUserLinked(botId: string, userId: number, linked: boolean): void {
    const key = bindingMapKey(botId, userId);
    const existing = userBindings.get(key);
    if (existing) {
      existing.linked = linked;
    } else {
      userBindings.set(key, { linked, bindingRevision: 0, consentCurrent: true });
    }
  }

  let activeGate: {
    predicate?: ((method: string, body: unknown) => boolean) | undefined;
    resolveArrived: (info: {
      readonly method: string;
      readonly receivedAtHr: bigint;
      readonly outboundStartNs: bigint;
    }) => void;
    releasePromise: Promise<void>;
    release: () => void;
    released: boolean;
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

  function evaluateMutableAuthority(rec: StoredLaunchRecord): boolean {
    if (Date.now() >= rec.expiresAtMs) return false;
    if (!rec.consentActive || !rec.botAccessActive || !rec.eligible) return false;
    if (!authorityBotAccessActive || !authorityEligible) return false;
    if (authorityActiveVersionId !== null && authorityActiveVersionId !== rec.appVersionId) {
      return false;
    }
    if (rec.version === "v2" && rec.botId !== null && rec.userId !== null && rec.subjectBindingRevision !== null) {
      const binding = userBindings.get(bindingMapKey(rec.botId, rec.userId));
      if (!binding) return false;
      if (!binding.linked || !binding.consentCurrent) return false;
      if (binding.bindingRevision !== rec.subjectBindingRevision) return false;
    }
    return true;
  }

  function issueV2Launch(spec: IssueV2LaunchSpec): IssuedLaunchHandle {
    const code = randomBytes(32).toString("base64url");
    const launchId = spec.launchId ?? randomUUID();
    const issuedAt = spec.issuedAt ?? new Date();
    const expiresAt = spec.expiresAt ?? new Date(issuedAt.getTime() + 60_000);

    if (!spec.skipPlatformChecks) {
      if (authorityActiveVersionId === null) {
        authorityActiveVersionId = spec.appVersionId;
      }
      ensureUserBinding(spec.botId, spec.userId, spec.bindingRevision);
    }

    let wire: Record<string, unknown>;
    if (spec.customWire) {
      wire = spec.customWire;
    } else {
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
      appVersionId: spec.appVersionId,
      routeId: spec.routeId,
      botId: spec.botId,
      userId: spec.userId,
      subjectBindingRevision: spec.bindingRevision,
      expiresAtMs: expiresAt.getTime(),
      skipPlatformChecks: spec.skipPlatformChecks ?? false,
      pendingSignatureCount: spec.pendingSignatureCount ?? 0,
      retryAfterSeconds: spec.retryAfterSeconds ?? 1,
      consentActive: spec.consentActive ?? true,
      botAccessActive: spec.botAccessActive ?? true,
      eligible: spec.eligible ?? true,
      authorizeBehavior: spec.authorizeBehavior ?? "state",
      withdrawConsentAfterRedeem: spec.withdrawConsentAfterRedeem ?? false,
      onAfterRedeem: spec.onAfterRedeem,
      firstRedeemIdempotencyKey: null,
      firstRedeemDigest: null,
    };
    launchesByCode.set(code, stored);
    launchesById.set(launchId, stored);
    issuedCodes.add(code);
    issuedLaunchIds.add(launchId);
    return { code, launchId, wire };
  }

  function issueV1Launch(spec: IssueV1LaunchSpec): IssuedLaunchHandle {
    const code = randomBytes(32).toString("base64url");
    const launchId = spec.launchId ?? randomUUID();
    const issuedAt = spec.issuedAt ?? new Date();
    const expiresAt = spec.expiresAt ?? new Date(issuedAt.getTime() + 60_000);
    let wire: Record<string, unknown>;
    if (spec.customWire) {
      wire = spec.customWire;
    } else {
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
      appVersionId: spec.appVersionId,
      routeId: spec.routeId,
      botId: null,
      userId: null,
      subjectBindingRevision: null,
      expiresAtMs: expiresAt.getTime(),
      skipPlatformChecks: true,
      pendingSignatureCount: spec.pendingSignatureCount ?? 0,
      retryAfterSeconds: spec.retryAfterSeconds ?? 1,
      consentActive: true,
      botAccessActive: true,
      eligible: true,
      authorizeBehavior: spec.authorizeBehavior ?? "state",
      withdrawConsentAfterRedeem: false,
      firstRedeemIdempotencyKey: null,
      firstRedeemDigest: null,
    };
    launchesByCode.set(code, stored);
    launchesById.set(launchId, stored);
    issuedCodes.add(code);
    issuedLaunchIds.add(launchId);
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

  function holdNextOutboundReply(
    predicate?: (method: string, body: unknown) => boolean,
  ): GateHandle {
    let resolveArrived!: (info: {
      readonly method: string;
      readonly receivedAtHr: bigint;
      readonly outboundStartNs: bigint;
    }) => void;
    const arrived = new Promise<{
      readonly method: string;
      readonly receivedAtHr: bigint;
      readonly outboundStartNs: bigint;
    }>((r) => {
      resolveArrived = r;
    });
    let releaseFn!: () => void;
    const releasePromise = new Promise<void>((r) => {
      releaseFn = r;
    });
    const gateObj = {
      predicate,
      resolveArrived,
      releasePromise,
      released: false,
      release: (): void => {
        if (gateObj.released) return;
        gateObj.released = true;
        clearTimeout(safetyTimer);
        releaseFn();
      },
    };
    const safetyTimer = setTimeout(() => {
      gateObj.release();
    }, 4_000);
    activeGate = gateObj;
    return {
      arrived,
      isReleased: () => gateObj.released,
      release: gateObj.release,
    };
  }

  function evaluateAuthorization(rec: StoredLaunchRecord): { status: number; authorized?: boolean } {
    if (rec.authorizeBehavior === "503") return { status: 503 };
    if (rec.authorizeBehavior === "false") return { status: 200, authorized: false };
    if (rec.authorizeBehavior === "true") return { status: 200, authorized: true };
    return { status: 200, authorized: evaluateMutableAuthority(rec) };
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const receivedAt = Date.now();
      const receivedAtHr = process.hrtime.bigint();

      const finish = (
        record: RecordedBotApiCall,
        status: number,
        responseBody: unknown,
        extraHeaders: Record<string, string> = {},
      ): void => {
        record.status = status;
        record.responseBody = responseBody;
        record.responseSentAt = Date.now();
        record.responseSentAtHr = process.hrtime.bigint();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
        res.end(JSON.stringify(responseBody));
        notifyWaiters();
      };

      // --- Identity Claim Creation (/api/platform/identity/claims) ---
      if (req.method === "POST" && url.pathname === "/api/platform/identity/claims") {
        const auth = req.headers.authorization;
        const headers = {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
        };
        if (auth !== `Bearer ${claimBearer}`) {
          res.writeHead(401, headers);
          res.end(JSON.stringify({
            profile: "atum.claims/1",
            error: "unauthorized",
            message: "Authentication is required.",
            retryable: false,
            request_id: randomUUID(),
          }));
          return;
        }
        let claimBody: Record<string, unknown>;
        try {
          claimBody = (await readJsonBody(req)) as Record<string, unknown>;
        } catch {
          res.writeHead(400, headers);
          res.end(JSON.stringify({ profile: "atum.claims/1", error: "invalid_request", retryable: false, request_id: randomUUID() }));
          return;
        }
        const profile = claimBody.profile === "atum.claims/2" ? "atum.claims/2" : claimBody.profile === "atum.claims/1" ? "atum.claims/1" : null;
        const refHash = typeof claimBody.external_account_ref_hash === "string" ? claimBody.external_account_ref_hash : "";
        const idempKey = typeof claimBody.idempotency_key === "string" ? claimBody.idempotency_key : "";
        const ttl = typeof claimBody.ttl_seconds === "number" ? claimBody.ttl_seconds : 0;
        const returnUri = typeof claimBody.return_uri === "string" ? claimBody.return_uri : "";
        if (
          !profile ||
          (profile === "atum.claims/2"
            ? typeof claimBody.link_attempt !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(claimBody.link_attempt)
            : claimBody.link_attempt !== undefined) ||
          !/^[A-Za-z0-9_-]{43}$/u.test(refHash) ||
          idempKey.length < 8 ||
          !Number.isInteger(ttl) ||
          ttl < 60 ||
          ttl > 900 ||
          !returnUri.startsWith("https://")
        ) {
          res.writeHead(400, headers);
          res.end(JSON.stringify({ profile: "atum.claims/1", error: "invalid_request", retryable: false, request_id: randomUUID() }));
          return;
        }
        const existingClaim = claimIdempotency.get(idempKey);
        if (existingClaim) {
          res.writeHead(200, headers);
          res.end(JSON.stringify({
            profile,
            claim_id: existingClaim.claimId,
            expires_at: existingClaim.expiresAt,
            token_returned: false,
          }));
          return;
        }
        const claimId = randomUUID();
        const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
        const claimToken = randomBytes(32).toString("base64url");
        claimIdempotency.set(idempKey, { claimId, expiresAt });
        res.writeHead(201, headers);
        res.end(JSON.stringify({
          profile,
          claim_id: claimId,
          claim_token: claimToken,
          status: "pending",
          expires_at: expiresAt,
          redemption_uri: `${issuer}/link/claim`,
        }));
        return;
      }

      // --- Developer Intake Routes (/api/apps/v1/submissions...) ---
      if (url.pathname === "/api/apps/v1/submissions" || url.pathname.startsWith("/api/apps/v1/submissions/")) {
        const intakeHeaders = {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        };
        const sendIntakeError = (
          error: string,
          extra: { issues?: { path: string; message: string }[]; missing?: MockIntakeFileRecord[]; retry_after_seconds?: number } = {},
        ): void => {
          const status = options.protocol.api.APP_INTAKE_ERROR_STATUS?.[error] ?? 400;
          const payload = {
            error,
            request_id: `req_${randomBytes(6).toString("hex")}`,
            ...extra,
          };
          res.writeHead(status, intakeHeaders);
          res.end(JSON.stringify(payload));
        };

        if (req.headers.authorization !== `Bearer ${developerToken}`) {
          sendIntakeError("unauthorized");
          return;
        }

        // GET /api/apps/v1/submissions
        if (req.method === "GET" && url.pathname === "/api/apps/v1/submissions") {
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({ submissions: [...intakeSubmissions.values()] }));
          return;
        }

        // POST /api/apps/v1/submissions (begin)
        if (req.method === "POST" && url.pathname === "/api/apps/v1/submissions") {
          let rawBegin: unknown;
          try {
            rawBegin = await readJsonBody(req);
          } catch {
            sendIntakeError("invalid_request", { issues: [{ path: "", message: "invalid JSON body" }] });
            return;
          }
          if (!options.protocol.api.AppIntakeBeginRequestSchema || !options.protocol.api.appSubmissionBundleV2ExpectedFiles || !options.protocol.api.appSubmissionBundleV2ManifestText) {
            sendIntakeError("temporarily_unavailable");
            return;
          }
          const parsed = options.protocol.api.AppIntakeBeginRequestSchema.safeParse(rawBegin);
          if (!parsed.success) {
            const issues = (parsed.error.issues ?? []).slice(0, 64).map((i) => ({
              path: i.path.join("."),
              message: i.message,
            }));
            sendIntakeError("invalid_request", {
              issues: issues.length > 0 ? issues : [{ path: "", message: String(parsed.error) }],
            });
            return;
          }
          const envelope = parsed.data as {
            submission: {
              declared_origin: string;
              app_revision: string;
              identity: { requested_slug: string };
            };
            manifest: {
              bundle_id: string;
              submission_digest: string;
            };
            predecessor_version_id?: string | null;
            supersedes_submission_id?: string | null;
          };

          const openStates = new Set(["uploading", "received", "awaiting_domain_proof", "pending_review"]);
          const existingOpen = [...intakeSubmissions.values()].find(
            (s) => s.bundle_id === envelope.manifest.bundle_id && openStates.has(s.state),
          );
          if (existingOpen) {
            res.writeHead(200, intakeHeaders);
            res.end(JSON.stringify({ submission: existingOpen }));
            return;
          }

          const manifestText = options.protocol.api.appSubmissionBundleV2ManifestText(envelope.manifest);
          const manifestSha = createHash("sha256").update(manifestText, "utf8").digest("hex");
          const expectedFiles = options.protocol.api.appSubmissionBundleV2ExpectedFiles(envelope.manifest);
          const nowIso = new Date().toISOString();
          const id = randomUUID();
          const created: MockIntakeSubmissionRecord = {
            id,
            state: "uploading",
            origin: envelope.submission.declared_origin,
            requested_slug: envelope.submission.identity.requested_slug,
            app_revision: envelope.submission.app_revision,
            submission_digest: envelope.manifest.submission_digest,
            bundle_id: envelope.manifest.bundle_id,
            manifest_sha256: manifestSha,
            predecessor_version_id: envelope.predecessor_version_id ?? null,
            supersedes_submission_id: envelope.supersedes_submission_id ?? null,
            files: expectedFiles.map((f) => ({
              role: f.role,
              path: f.path,
              sha256: f.sha256,
              bytes: f.bytes,
              storage_state: "expected",
            })),
            domain_proof: null,
            decision: null,
            problems: [],
            withdrawal_requested_at: null,
            begun_at: nowIso,
            received_at: null,
            state_changed_at: nowIso,
          };
          intakeSubmissions.set(id, created);
          res.writeHead(201, intakeHeaders);
          res.end(JSON.stringify({ submission: created }));
          return;
        }

        const subMatch = /^\/api\/apps\/v1\/submissions\/([0-9a-f-]{36})(?:\/(.+))?$/u.exec(url.pathname);
        if (!subMatch) {
          sendIntakeError("not_found");
          return;
        }
        const subId = subMatch[1]!;
        const tail = subMatch[2] ?? "";
        const sub = intakeSubmissions.get(subId);
        if (!sub) {
          sendIntakeError("not_found");
          return;
        }

        // GET /api/apps/v1/submissions/{id}
        if (req.method === "GET" && tail === "") {
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({ submission: sub }));
          return;
        }

        // PUT /api/apps/v1/submissions/{id}/files/{sha256}
        const fileMatch = /^files\/([0-9a-f]{64})$/u.exec(tail);
        if (req.method === "PUT" && fileMatch) {
          const targetSha = fileMatch[1]!;
          if (sub.state !== "uploading") {
            sendIntakeError("invalid_state");
            return;
          }
          const matching = sub.files.filter((f) => f.sha256 === targetSha);
          if (matching.length === 0) {
            sendIntakeError("file_not_expected", {
              issues: [{ path: "sha256", message: `file hash ${targetSha} is not expected for this submission` }],
            });
            return;
          }
          const rawBytes = await readRawBody(req);
          const actualSha = createHash("sha256").update(rawBytes).digest("hex");
          const expectedBytes = matching[0]!.bytes;
          if (actualSha !== targetSha || rawBytes.byteLength !== expectedBytes) {
            sendIntakeError("file_mismatch", {
              issues: [{ path: "body", message: `uploaded bytes hash/size (${actualSha}/${rawBytes.byteLength}) do not match expected (${targetSha}/${expectedBytes})` }],
            });
            return;
          }
          intakeStoredBytes.set(`${sub.id}/${targetSha}`, rawBytes);
          const paths: string[] = [];
          for (const f of matching) {
            f.storage_state = "stored";
            paths.push(f.path);
          }
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({
            stored: { sha256: actualSha, bytes: rawBytes.byteLength, paths },
            submission: sub,
          }));
          return;
        }

        // POST /api/apps/v1/submissions/{id}/complete
        if (req.method === "POST" && tail === "complete") {
          try {
            const parsedEmpty = options.protocol.api.AppIntakeEmptyRequestSchema?.safeParse(await readJsonBody(req));
            if (parsedEmpty && !parsedEmpty.success) {
              sendIntakeError("invalid_request", { issues: [{ path: "", message: "complete expects empty object" }] });
              return;
            }
          } catch {
            sendIntakeError("invalid_request", { issues: [{ path: "", message: "invalid JSON" }] });
            return;
          }
          if (sub.state !== "uploading") {
            sendIntakeError("invalid_state");
            return;
          }
          const missing = sub.files.filter((f) => f.storage_state !== "stored");
          if (missing.length > 0) {
            sendIntakeError("files_incomplete", { missing });
            return;
          }
          const nowIso = new Date().toISOString();
          sub.state = "received";
          sub.received_at = nowIso;
          sub.state_changed_at = nowIso;
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({ submission: sub }));
          return;
        }

        // POST /api/apps/v1/submissions/{id}/verify-domain
        if (req.method === "POST" && tail === "verify-domain") {
          let verifyBody: { reissue?: boolean } = {};
          try {
            const rawBody = await readJsonBody(req);
            const parsed = options.protocol.api.AppIntakeVerifyDomainRequestSchema?.safeParse(rawBody);
            if (parsed && !parsed.success) {
              sendIntakeError("invalid_request", { issues: [{ path: "", message: "invalid verify-domain body" }] });
              return;
            }
            verifyBody = (parsed?.success ? parsed.data : rawBody) as { reissue?: boolean };
          } catch {
            sendIntakeError("invalid_request", { issues: [{ path: "", message: "invalid JSON" }] });
            return;
          }
          if (sub.state !== "received" && sub.state !== "awaiting_domain_proof") {
            sendIntakeError("invalid_state");
            return;
          }
          const proofPath =
            options.protocol.api.appIntakeDomainProofPath?.(sub.id) ??
            `/.well-known/atum-app-verification/${sub.id}`;
          const nowIso = new Date().toISOString();

          if (sub.state === "received" || verifyBody.reissue) {
            const token = randomBytes(32).toString("base64url");
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
            intakeChallengeTokens.set(sub.id, token);
            sub.state = "awaiting_domain_proof";
            sub.state_changed_at = nowIso;
            sub.domain_proof = {
              path: proofPath,
              expires_at: expiresAt,
              attempts_remaining: 10,
              proven_at: null,
            };
            res.writeHead(200, intakeHeaders);
            res.end(JSON.stringify({
              submission: sub,
              challenge: { path: proofPath, token, expires_at: expiresAt },
            }));
            return;
          }

          // Second call verifies the pending challenge in mock mode and transitions to pending_review.
          sub.state = "pending_review";
          sub.state_changed_at = nowIso;
          sub.domain_proof = {
            path: proofPath,
            expires_at: sub.domain_proof?.expires_at ?? nowIso,
            attempts_remaining: Math.max(0, (sub.domain_proof?.attempts_remaining ?? 10) - 1),
            proven_at: nowIso,
          };
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({ submission: sub, challenge: null }));
          return;
        }

        // POST /api/apps/v1/submissions/{id}/withdraw
        if (req.method === "POST" && tail === "withdraw") {
          const nowIso = new Date().toISOString();
          if (sub.state === "live") {
            sub.withdrawal_requested_at = nowIso;
          } else {
            sub.state = "withdrawn";
            sub.state_changed_at = nowIso;
          }
          res.writeHead(200, intakeHeaders);
          res.end(JSON.stringify({ submission: sub }));
          return;
        }

        sendIntakeError("not_found");
        return;
      }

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
          receivedAt,
          receivedAtHr,
          outboundStartNs: receivedAtHr,
        };
        calls.push(record);
        notifyWaiters();

        if (auth !== `Bearer ${launchV1BearerToken}`) {
          finish(record, 401, { error: "app_credential_invalid" });
          return;
        }

        if (method === "v1.redeem") {
          const reqBody = body as { profile?: string; code?: string; idempotency_key?: string };
          record.code = typeof reqBody.code === "string" ? reqBody.code : undefined;
          const stored = typeof reqBody.code === "string" ? launchesByCode.get(reqBody.code) : undefined;
          if (!stored || stored.version !== "v1" || reqBody.profile !== "atum.app-launch-redeem/1") {
            finish(record, 400, { error: "launch_code_invalid" });
            return;
          }
          record.launchId = stored.launchId;
          if (stored.pendingSignatureCount > 0) {
            stored.pendingSignatureCount -= 1;
            finish(
              record,
              503,
              { error: "temporarily_unavailable" },
              { "Retry-After": String(stored.retryAfterSeconds) },
            );
            return;
          }
          finish(record, 200, stored.wire);
          return;
        }

        // v1.session
        const reqBody = body as { profile?: string; launch_id?: string };
        record.launchId = typeof reqBody.launch_id === "string" ? reqBody.launch_id : undefined;
        const stored = typeof reqBody.launch_id === "string" ? launchesById.get(reqBody.launch_id) : undefined;
        if (!stored || stored.version !== "v1" || reqBody.profile !== "atum.app-launch-session/1") {
          record.authorized = false;
          finish(record, 200, { profile: "atum.app-launch-session/1", authorized: false });
          return;
        }
        const evalResult = evaluateAuthorization(stored);
        if (evalResult.status === 503) {
          finish(record, 503, { error: "temporarily_unavailable" });
          return;
        }
        const authorized = Boolean(evalResult.authorized);
        record.authorized = authorized;
        finish(record, 200, { profile: "atum.app-launch-session/1", authorized });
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
        receivedAt,
        receivedAtHr,
        outboundStartNs: receivedAtHr,
      };
      calls.push(record);
      notifyWaiters();

      if (
        OUTBOUND_REPLY_METHODS.has(method) &&
        activeGate &&
        (!activeGate.predicate || activeGate.predicate(method, body))
      ) {
        const gate = activeGate;
        activeGate = null;
        gate.resolveArrived({ method, receivedAtHr, outboundStartNs: receivedAtHr });
        await gate.releasePromise;
      }

      if (!schemaValid) {
        finish(record, 400, {
          ok: false,
          error_code: 400,
          description: `Bad Request: ${schemaError ?? "invalid request"}`,
        });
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
        record.code = reqBody.code;
        const stored = launchesByCode.get(reqBody.code);
        if (!stored || stored.version !== "v2") {
          finish(record, 200, { ok: true, result: { outcome: "invalid" } });
          return;
        }
        record.launchId = stored.launchId;

        if (stored.pendingSignatureCount > 0) {
          stored.pendingSignatureCount -= 1;
          finish(
            record,
            503,
            {
              ok: false,
              error_code: 503,
              description: "Service Unavailable: launch signature pending",
              parameters: { retry_after: stored.retryAfterSeconds },
            },
            { "Retry-After": String(stored.retryAfterSeconds) },
          );
          return;
        }

        if (!stored.skipPlatformChecks) {
          const stateOk =
            evaluateMutableAuthority(stored) &&
            reqBody.app_version_id === stored.appVersionId &&
            reqBody.audience === stored.expectedAudience &&
            (reqBody.route_id === undefined || reqBody.route_id === stored.routeId);
          if (!stateOk) {
            finish(record, 200, { ok: true, result: { outcome: "invalid" } });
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
            finish(record, 200, { ok: true, result: { outcome: "invalid" } });
            return;
          } else {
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

        // Dynamically mutate authority state AFTER redeem succeeds (e.g., consent withdrawn between redeem & authorize).
        if (!replay) {
          if (stored.withdrawConsentAfterRedeem && stored.botId !== null && stored.userId !== null) {
            setUserConsent(stored.botId, stored.userId, false);
          }
          stored.onAfterRedeem?.(stored.launchId);
        }

        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "authorizeLaunch") {
        const reqBody = body as { launch_id: string };
        record.launchId = reqBody.launch_id;
        const stored = launchesById.get(reqBody.launch_id);
        if (!stored || stored.version !== "v2") {
          record.authorized = false;
          finish(record, 200, { ok: true, result: false });
          return;
        }
        const evalResult = evaluateAuthorization(stored);
        if (evalResult.status === 503) {
          finish(record, 503, {
            ok: false,
            error_code: 503,
            description: "Service Unavailable: launch authorization unavailable",
          });
          return;
        }
        const authorized = Boolean(evalResult.authorized);
        record.authorized = authorized;
        const responseEnvelope = { ok: true, result: authorized };
        options.protocol.api.BotApiMethodResponseSchemas.authorizeLaunch?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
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
            chat: { id: chatId, type: "private", first_name: "Ada" },
            from: { id: 99_001, is_bot: true, first_name: "Atum Devkit Mock" },
            text: payload.text,
          },
        };
        options.protocol.api.BotApiMethodResponseSchemas.sendMessage?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "sendPhoto") {
        const payload = body as { chat_id: number | string; caption?: string };
        const chatId = typeof payload.chat_id === "string" ? Number(payload.chat_id) : payload.chat_id;
        const responseEnvelope = {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1000),
            chat: { id: chatId, type: "private", first_name: "Ada" },
            from: { id: 99_001, is_bot: true, first_name: "Atum Devkit Mock" },
            photo: [
              {
                file_id: "file_devkit_mock_photo_0001",
                file_unique_id: "fu_devkit_mock_photo_0001",
                width: 640,
                height: 480,
              },
            ],
            ...(payload.caption ? { caption: payload.caption } : {}),
          },
        };
        options.protocol.api.BotApiMethodResponseSchemas.sendPhoto?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "setWebhook") {
        const payload = body as {
          url: string;
          secret_token?: string;
          allowed_updates?: readonly string[];
          max_connections?: number;
        };
        const requested = payload.allowed_updates ?? ["message"];
        const allowedUpdates = ALLOWED_UPDATE_ORDER.filter((kind) => requested.includes(kind));
        if (allowedUpdates.includes("chip_refresh") && !chipRefreshAvailable) {
          finish(record, 400, { ok: false, error_code: 400, description: "Bad Request: invalid parameters" });
          return;
        }
        webhookRegistration =
          payload.url === ""
            ? null
            : {
                url: payload.url,
                secretToken: payload.secret_token ?? "",
                allowedUpdates,
                maxConnections: payload.max_connections ?? 8,
              };
        finish(record, 200, { ok: true, result: true });
        return;
      }

      if (method === "deleteWebhook") {
        webhookRegistration = null;
        finish(record, 200, { ok: true, result: true });
        return;
      }

      if (method === "getWebhookInfo") {
        const responseEnvelope = {
          ok: true,
          result: {
            url: webhookRegistration?.url ?? "",
            has_custom_certificate: false,
            pending_update_count: 0,
            allowed_updates: webhookRegistration?.allowedUpdates ?? ["message"],
            ...(webhookRegistration ? { max_connections: webhookRegistration.maxConnections } : {}),
          },
        };
        options.protocol.api.BotApiMethodResponseSchemas.getWebhookInfo?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "reportBinding") {
        const payload = body as {
          user_id: number;
          state: "linked" | "unlinked";
          report_id: string;
          report_seq: number;
        };
        const prior = bindingReports.get(payload.user_id);
        let outcome: "applied" | "stale" | "duplicate";
        if (prior && payload.report_seq < prior.lastReportSeq) {
          outcome = "stale";
        } else if (prior && payload.report_seq === prior.lastReportSeq) {
          if (prior.lastReportId !== payload.report_id || prior.lastState !== payload.state) {
            finish(record, 409, { ok: false, error_code: 409, description: "Conflict: report_seq_conflict" });
            return;
          }
          outcome = "duplicate";
        } else {
          const linked = payload.state === "linked";
          const generationChanged = !prior || prior.linked !== linked;
          bindingReports.set(payload.user_id, {
            userId: payload.user_id,
            lastReportSeq: payload.report_seq,
            lastReportId: payload.report_id,
            lastState: payload.state,
            bindingRevision: generationChanged ? (prior?.bindingRevision ?? 0) + 1 : prior.bindingRevision,
            linked,
            linkConfirmed: linked,
          });
          // A new link generation starts with no chips; only a newer applied `linked` report lifts a fence.
          if (generationChanged) chatChips.delete(payload.user_id);
          if (linked) refreshFences.delete(payload.user_id);
          outcome = "applied";
        }
        const current = bindingReports.get(payload.user_id)!;
        const responseEnvelope = {
          ok: true,
          result: {
            applied: outcome === "applied",
            stale: outcome === "stale",
            duplicate: outcome === "duplicate",
            binding_revision: current.bindingRevision,
            linked: current.linked,
            link_confirmed: current.linkConfirmed,
          },
        };
        options.protocol.api.BotApiMethodResponseSchemas.reportBinding?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "setChatChips") {
        const payload = body as {
          chat_id: number | string;
          chips: readonly unknown[];
          expected_revision?: number;
          expected_binding_revision?: number;
        };
        const chatId = typeof payload.chat_id === "string" ? Number(payload.chat_id) : payload.chat_id;
        const current = chatChips.get(chatId) ?? { revision: 0, chips: [] };
        const binding = bindingReports.get(chatId)?.bindingRevision ?? 0;
        const bindingMismatch = payload.expected_binding_revision !== undefined && payload.expected_binding_revision !== binding;
        const unchanged = current.revision > 0 && JSON.stringify(current.chips) === JSON.stringify(payload.chips);
        const revisionMismatch = payload.expected_revision !== undefined && payload.expected_revision !== current.revision
          && !(unchanged && current.revision === payload.expected_revision + 1);
        if (bindingMismatch || revisionMismatch) {
          // The mock's only chip writer is setChatChips.
          const attributed = !bindingMismatch && current.revision > 0 && webhookRegistration?.allowedUpdates.includes("chip_refresh");
          finish(record, 409, {
            ok: false,
            error_code: 409,
            description: bindingMismatch ? "Conflict: binding_revision_mismatch" : "Conflict: revision_mismatch",
            parameters: {
              current_revision: current.revision,
              current_binding_revision: binding,
              ...(attributed && { current_revision_source: "set" }),
            },
          });
          return;
        }
        const revision = unchanged ? current.revision : current.revision + 1;
        chatChips.set(chatId, { revision, chips: payload.chips });
        const responseEnvelope = { ok: true, result: { revision, unchanged } };
        options.protocol.api.BotApiMethodResponseSchemas.setChatChips?.parse(responseEnvelope);
        finish(record, 200, responseEnvelope);
        return;
      }

      if (method === "getCapabilities") {
        finish(record, 200, {
          ok: true,
          result: {
            spec_level: "atum.bot-api/1.3",
            features: [
              "rich",
              "chat_chips",
              ...(webhookRegistration?.allowedUpdates.includes("chip_refresh") ? ["chip_refresh"] : []),
              ...(options.panelContextAvailable ? ["panel_context"] : []),
            ],
          },
        });
        return;
      }

      if (method === "sendChatAction") {
        finish(record, 200, { ok: true, result: true });
        return;
      }

      finish(record, 501, {
        ok: false,
        error_code: 501,
        description: `Unsupported mock method: ${method}`,
      });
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

  async function waitForMatchingCall(
    predicate: (call: RecordedBotApiCall) => boolean,
    description: string,
    timeoutMs = 3_000,
  ): Promise<RecordedBotApiCall> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = calls.find(predicate);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for mock platform call matching: ${description}`);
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

  async function postToRegisteredWebhook(
    update: Record<string, unknown>,
    registration: MockWebhookRegistration,
  ): Promise<number | null> {
    const res = await fetch(registration.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": registration.secretToken,
      },
      body: JSON.stringify(update),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    await res.arrayBuffer();
    return res.status;
  }

  async function refreshChips(
    chatId: number,
    reason: MockChipRefreshReason,
    refreshOptions: MockRefreshChipsOptions = {},
  ): Promise<MockRefreshChipsResult> {
    const registration = webhookRegistration;
    if (!registration || !registration.allowedUpdates.includes("chip_refresh")) {
      return { sent: false, skipped: "not_subscribed" };
    }
    const forced = refreshOptions.force === true;
    if (!forced) {
      const report = bindingReports.get(chatId);
      if (!report || !report.linked || !report.linkConfirmed) return { sent: false, skipped: "not_linked" };
      if (refreshFences.has(chatId)) return { sent: false, skipped: "fenced" };
    }
    const revision = chatChips.get(chatId)?.revision ?? 0;
    if ((reason === "never_set") !== (revision === 0)) {
      throw new Error(
        `refreshChips: reason "${reason}" does not fit chat ${chatId} at chip revision ${revision} (never_set travels with revision 0 only)`,
      );
    }
    const update: Record<string, unknown> = {
      update_id: refreshOptions.updateId ?? nextRefreshUpdateId++,
      chip_refresh: {
        chat: { id: chatId, type: "private", first_name: "Ada" },
        from: { id: chatId, is_bot: false, first_name: "Ada" },
        date: Math.floor(Date.now() / 1000),
        reason,
        revision,
      },
    };
    options.protocol.api.BotApiUpdateSchema.parse(update);
    // Lease-time fence: armed before the attempt, removed only by a committed 2xx.
    const lease = Symbol();
    if (!forced) refreshFences.set(chatId, lease);
    let status: number | null;
    try {
      status = await (refreshOptions.deliver ?? postToRegisteredWebhook)(update, registration);
    } catch {
      status = null;
    }
    if (refreshFences.get(chatId) === lease && status !== null && status >= 200 && status <= 299) {
      refreshFences.delete(chatId);
    }
    return { sent: true, update, status, fenced: refreshFences.has(chatId) };
  }

  async function sendText(
    chatId: number,
    text: string,
    textOptions: MockSendTextOptions = {},
  ): Promise<MockSendTextResult> {
    const registration = webhookRegistration;
    if (!registration || !registration.allowedUpdates.includes("message")) {
      throw new Error("sendText: the app has no webhook registered for messages");
    }
    const message = {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private", first_name: "Ada" },
      from: { id: chatId, is_bot: false, first_name: "Ada" },
      text,
    };
    const updateId = textOptions.updateId ?? nextTextUpdateId++;
    // Checked without the context: protocol releases before Bot API 1.7 refuse the key.
    options.protocol.api.BotApiUpdateSchema.parse({ update_id: updateId, message });
    const update = {
      update_id: updateId,
      message: {
        ...message,
        ...(textOptions.panelContext === undefined ? {} : { atum_panel_context: textOptions.panelContext }),
      },
    };
    try {
      return { update, status: await (textOptions.deliver ?? postToRegisteredWebhook)(update, registration) };
    } catch {
      return { update, status: null };
    }
  }

  async function pressReply(
    chatId: number,
    buttonText: string,
    textOptions?: MockSendTextOptions,
  ): Promise<MockSendTextResult> {
    type Button = { readonly text?: unknown; readonly atum_reply?: { readonly text?: unknown } };
    type Sent = { readonly chat_id?: unknown; readonly reply_markup?: { readonly inline_keyboard?: readonly (readonly Button[])[] } };
    const buttons = calls
      .filter((call) => OUTBOUND_MESSAGING_METHODS.has(call.method) && call.status === 200)
      .map((call) => call.body as Sent)
      .filter((body) => body.chat_id === chatId)
      .flatMap((body) => body.reply_markup?.inline_keyboard?.flat() ?? []);
    const button = buttons.reverse().find(({ text, atum_reply: reply }) => text === buttonText && reply !== undefined);
    if (!button) throw new Error(`pressReply: chat ${chatId} has no reply button "${buttonText}"`);
    // Without its own text, a reply button sends its label.
    const reply = button.atum_reply?.text;
    return sendText(chatId, typeof reply === "string" ? reply : buttonText, textOptions);
  }

  function getChatChips(chatId: number): { readonly revision: number; readonly chips: readonly unknown[] } {
    return chatChips.get(chatId) ?? { revision: 0, chips: [] };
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
    claimBearer,
    developerToken,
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
    issuedCodes,
    issuedLaunchIds,
    intakeSubmissions,
    intakeStoredBytes,
    markIntakeFileMissing,
    setActiveVersionId,
    setBotAccessActive,
    setEligible,
    setUserBinding,
    setUserConsent,
    setUserBindingRevision,
    setUserLinked,
    issueV2Launch,
    issueV1Launch,
    setLaunchConsent,
    setLaunchAuthorizeBehavior,
    signLifecycleV2,
    holdNextOutboundReply,
    holdNextSendMessage: holdNextOutboundReply,
    get webhookRegistration() {
      return webhookRegistration;
    },
    getChatChips,
    getBindingReport: (userId: number) => bindingReports.get(userId),
    refreshChips,
    sendText,
    pressReply,
    waitForCallCount,
    waitForMatchingCall,
    close,
  };
}
