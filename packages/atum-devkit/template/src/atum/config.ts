import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  APP_LAUNCH_PROFILE,
  APP_LAUNCH_V2_PROFILE,
  AppSubmissionLaunchSchema,
  AppSurfaceDeclarationSchema,
  isCanonicalAppLaunchOrigin,
  lookPackCanonicalJson,
} from "@atum-platform/app-protocol";
import { z } from "zod";

const uuidSchema = z.string().uuid();
const publicKeyMapSchema = z.record(z.string().min(1).max(128), z.string().regex(/^[A-Za-z0-9_-]{43}$/u));

export type EndpointProfile = "account_linking" | "chat_only";

export interface SeedBindingConfig {
  readonly botId?: string | undefined;
  readonly userId?: number | undefined;
  readonly pairwiseSubject?: string | undefined;
  readonly bindingRevision: number;
  readonly linkEpoch?: number | undefined;
  readonly accountId: string;
  readonly displayLabel: string;
  readonly protectedMarker: string;
}

export interface AppConfig {
  readonly appDir: string;
  readonly port: number;
  readonly appOrigin: string;
  readonly appRevision: string | undefined;
  readonly declarationsSha256: string;
  readonly endpointProfile: EndpointProfile;
  readonly authorizePath: string | null;
  readonly lifecyclePath: string | null;
  readonly returnPaths: readonly string[];
  readonly issuer: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly botId: string;
  readonly lifecyclePriorAppVersionIds: readonly string[];
  readonly lifecycleBearer: string | undefined;
  readonly lifecyclePriorBearers: readonly string[];
  readonly claimBearer: string | undefined;
  readonly claimTransportUrl: string;
  readonly storePath: string | undefined;
  readonly botToken: string;
  readonly webhookSecret: string;
  readonly botApiTransportUrl: string | undefined;
  readonly launchV1BearerToken: string | undefined;
  readonly launchV1TransportUrl: string | undefined;
  readonly launchProfile: typeof APP_LAUNCH_PROFILE | typeof APP_LAUNCH_V2_PROFILE;
  readonly launchPath: string | null;
  readonly sessionRouteIds: readonly string[];
  readonly sessionTtlMs: number;
  readonly allowInsecureLoopbackCookie: boolean;
  /** Opt-in: subscribe to `chip_refresh` hints and report every link change. */
  readonly chipRefreshEnabled: boolean;
  readonly routePaths: ReadonlyMap<string, string>;
  readonly launchKeys: ReadonlyMap<string, string>;
  readonly lifecycleKeys: ReadonlyMap<string, string>;
  readonly seedBindings: readonly SeedBindingConfig[];
}

function parsePriorVersions(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((value) => uuidSchema.parse(value));
}

function parseBearerList(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseKeyRing(raw: string | undefined): ReadonlyMap<string, string> {
  if (!raw || raw.trim() === "") return new Map();
  const parsed = publicKeyMapSchema.parse(JSON.parse(raw));
  return new Map(Object.entries(parsed));
}

function parseSeedBindings(raw: string | undefined): readonly SeedBindingConfig[] {
  if (!raw || raw.trim() === "") return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new TypeError("ATUM_SEED_BINDINGS_JSON must be a JSON array");
  }
  return parsed as SeedBindingConfig[];
}

export function computeAppDeclarationsSha256(appDir: string): string {
  const root = resolve(appDir);
  const atumDir = join(root, "atum");
  const files: { path: string; sha256: string; bytes: number }[] = [];

  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(root, full).split("\\").join("/");
      if (rel === "atum/conformance-report.json" || rel === "atum/submission" || rel.startsWith("atum/submission/")) {
        continue;
      }
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const bytes = readFileSync(full);
        files.push({
          path: rel,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.byteLength,
        });
      }
    }
  }

  walk(atumDir);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return createHash("sha256").update(lookPackCanonicalJson(files), "utf8").digest("hex");
}

function loadDeclaredMetadata(appDir: string): {
  endpointProfile: EndpointProfile;
  authorizePath: string | null;
  lifecyclePath: string | null;
  returnPaths: readonly string[];
  launchProfile: typeof APP_LAUNCH_PROFILE | typeof APP_LAUNCH_V2_PROFILE;
  launchPath: string | null;
  sessionRouteIds: readonly string[];
  routePaths: ReadonlyMap<string, string>;
} {
  let endpointProfile: EndpointProfile = "account_linking";
  let authorizePath: string | null = "/atum/connect";
  let lifecyclePath: string | null = "/atum/lifecycle";
  let returnPaths: readonly string[] = ["/atum/callback"];
  let declaredLaunchPath: string | null | undefined;

  const appJsonPath = resolve(appDir, "atum", "app.json");
  if (existsSync(appJsonPath)) {
    const rawApp = JSON.parse(readFileSync(appJsonPath, "utf8")) as {
      endpoints?: {
        authorize_path?: unknown;
        lifecycle_path?: unknown;
        launch_path?: unknown;
        return_paths?: unknown;
      };
    };
    const ep = rawApp.endpoints;
    if (ep && typeof ep === "object") {
      authorizePath = typeof ep.authorize_path === "string" ? ep.authorize_path : null;
      lifecyclePath = typeof ep.lifecycle_path === "string" ? ep.lifecycle_path : null;
      returnPaths = Array.isArray(ep.return_paths)
        ? ep.return_paths.filter((p): p is string => typeof p === "string")
        : [];
      declaredLaunchPath = typeof ep.launch_path === "string" ? ep.launch_path : null;
      endpointProfile = authorizePath === null && lifecyclePath === null ? "chat_only" : "account_linking";
    }
  }

  const routePaths = new Map<string, string>(
    endpointProfile === "chat_only"
      ? [["chat", "/chat"]]
      : [
          ["chat", "/chat"],
          ["library", "/library"],
          ["library-reader", "/reader/library"],
          ["account", "/account"],
          ["settings", "/settings"],
        ],
  );

  const surfacePath = resolve(appDir, "atum", "surface.json");
  if (existsSync(surfacePath)) {
    const rawSurface = JSON.parse(readFileSync(surfacePath, "utf8")) as Record<string, unknown>;
    const { declared_origin: _ignored, ...surfaceBody } = rawSurface;
    const parsedSurface = AppSurfaceDeclarationSchema.safeParse(surfaceBody);
    if (parsedSurface.success) {
      routePaths.clear();
      for (const item of [...parsedSurface.data.panel_menu, ...parsedSurface.data.composer_actions]) {
        routePaths.set(item.id, item.path);
        if (item.ios_route) {
          routePaths.set(item.ios_route.id, item.ios_route.path);
        }
      }
    }
  }

  let launchProfile: typeof APP_LAUNCH_PROFILE | typeof APP_LAUNCH_V2_PROFILE = APP_LAUNCH_V2_PROFILE;
  let launchPath: string | null =
    declaredLaunchPath !== undefined ? declaredLaunchPath : endpointProfile === "chat_only" ? null : "/atum/launch";
  let sessionRouteIds: readonly string[] =
    endpointProfile === "chat_only" ? [] : ["library", "library-reader", "account", "settings"];

  const launchFile = resolve(appDir, "atum", "launch.json");
  if (existsSync(launchFile)) {
    const parsedLaunch = AppSubmissionLaunchSchema.safeParse(
      JSON.parse(readFileSync(launchFile, "utf8")),
    );
    if (parsedLaunch.success) {
      launchProfile = parsedLaunch.data.profile;
      launchPath = parsedLaunch.data.path;
      sessionRouteIds = parsedLaunch.data.session_route_ids;
    }
  }

  return {
    endpointProfile,
    authorizePath,
    lifecyclePath,
    returnPaths,
    launchProfile,
    launchPath,
    sessionRouteIds,
    routePaths,
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  appDir: string = resolve(import.meta.dirname, "..", ".."),
): AppConfig {
  const portRaw = env.PORT ?? "{{APP_PORT}}";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`Invalid PORT: ${portRaw}`);
  }

  const appOrigin = (env.ATUM_APP_ORIGIN ?? "{{APP_ORIGIN}}").trim();
  if (!isCanonicalAppLaunchOrigin(appOrigin) || appOrigin.endsWith("/")) {
    throw new TypeError(
      `ATUM_APP_ORIGIN must be a canonical HTTPS origin without trailing slash: ${appOrigin}`,
    );
  }

  const issuer = (env.ATUM_ISSUER ?? "https://platform.devkit.atum.test").trim();
  if (!isCanonicalAppLaunchOrigin(issuer) || issuer.endsWith("/")) {
    throw new TypeError(`ATUM_ISSUER must be a canonical HTTPS origin: ${issuer}`);
  }

  const appId = uuidSchema.parse(env.ATUM_APP_ID ?? "00000000-0000-4000-8000-000000000001");
  const appVersionId = uuidSchema.parse(
    env.ATUM_APP_VERSION_ID ?? "00000000-0000-4000-8000-000000000010",
  );
  const botId = uuidSchema.parse(env.ATUM_BOT_ID ?? "00000000-0000-4000-8000-000000000002");
  const lifecyclePriorAppVersionIds = parsePriorVersions(env.ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS);

  const botToken = (
    env.ATUM_BOT_TOKEN ?? "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000"
  ).trim();
  if (!botToken || /[^A-Za-z0-9_-]/u.test(botToken)) {
    throw new TypeError("ATUM_BOT_TOKEN must be a valid Bot API token");
  }

  const webhookSecret = (
    env.ATUM_WEBHOOK_SECRET ?? "whsec_synthetic_devkit_test_secret_0001"
  ).trim();
  if (!webhookSecret || webhookSecret.length > 256 || /[^A-Za-z0-9_-]/u.test(webhookSecret)) {
    throw new TypeError("ATUM_WEBHOOK_SECRET must match [A-Za-z0-9_-]{1,256}");
  }

  const transportRaw = env.ATUM_BOT_API_TRANSPORT_URL?.trim();
  const botApiTransportUrl = transportRaw && transportRaw.length > 0 ? transportRaw : undefined;

  const launchV1BearerRaw = env.ATUM_LAUNCH_V1_BEARER_TOKEN?.trim();
  const launchV1BearerToken =
    launchV1BearerRaw && launchV1BearerRaw.length > 0 ? launchV1BearerRaw : undefined;

  const launchV1TransportRaw = env.ATUM_LAUNCH_V1_TRANSPORT_URL?.trim();
  const launchV1TransportUrl =
    launchV1TransportRaw && launchV1TransportRaw.length > 0
      ? launchV1TransportRaw
      : botApiTransportUrl;

  const declared = loadDeclaredMetadata(appDir);

  // P0-3: An account-linking app MUST refuse to start without ATUM_LIFECYCLE_BEARER.
  const linking = declared.endpointProfile === "account_linking";
  const lifecycleBearerRaw = linking ? env.ATUM_LIFECYCLE_BEARER?.trim() : undefined;
  const lifecycleBearer =
    lifecycleBearerRaw && lifecycleBearerRaw.length > 0 ? lifecycleBearerRaw : undefined;
  if (declared.endpointProfile === "account_linking" && !lifecycleBearer) {
    throw new TypeError(
      "ATUM_LIFECYCLE_BEARER is required for account-linking apps (refusing to start without lifecycle delivery bearer).",
    );
  }
  const lifecyclePriorBearers = linking ? parseBearerList(env.ATUM_LIFECYCLE_PRIOR_BEARERS) : [];

  const claimBearerRaw = linking ? env.ATUM_CLAIM_BEARER?.trim() : undefined;
  const claimBearer = claimBearerRaw && claimBearerRaw.length > 0 ? claimBearerRaw : undefined;

  const claimTransportRaw =
    env.ATUM_CLAIM_TRANSPORT_URL?.trim() ||
    env.ATUM_PLATFORM_API_URL?.trim() ||
    issuer;
  const claimTransportUrl = claimTransportRaw.replace(/\/+$/u, "");
  if (claimBearer) {
    const target = new URL(claimTransportUrl);
    const local = target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
    if (target.origin !== claimTransportUrl || (target.protocol !== "https:" && !local)) {
      throw new TypeError("Claim transport must be an HTTPS origin or a local mock.");
    }
  }

  const storePathRaw = env.ATUM_STORE_PATH?.trim();
  const storePath = storePathRaw && storePathRaw.length > 0 ? resolve(appDir, storePathRaw) : undefined;

  const profileOverride = env.ATUM_LAUNCH_PROFILE?.trim();
  const launchProfile =
    profileOverride === APP_LAUNCH_PROFILE || profileOverride === APP_LAUNCH_V2_PROFILE
      ? profileOverride
      : declared.launchProfile;

  const appRevisionRaw = env.ATUM_APP_REVISION?.trim();
  const appRevision = appRevisionRaw && appRevisionRaw.length > 0 ? appRevisionRaw : undefined;

  const declarationsOverride = env.ATUM_DECLARATIONS_SHA256?.trim();
  const declarationsSha256 =
    declarationsOverride && /^[0-9a-f]{64}$/u.test(declarationsOverride)
      ? declarationsOverride
      : computeAppDeclarationsSha256(appDir);

  const sessionTtlRaw = env.ATUM_SESSION_TTL_MS?.trim();
  let sessionTtlMs = 30 * 60 * 1000;
  if (sessionTtlRaw && sessionTtlRaw.length > 0) {
    const parsedTtl = Number.parseInt(sessionTtlRaw, 10);
    if (!Number.isInteger(parsedTtl) || parsedTtl < 500 || parsedTtl > 86_400_000) {
      throw new RangeError(`Invalid ATUM_SESSION_TTL_MS: ${sessionTtlRaw}`);
    }
    sessionTtlMs = parsedTtl;
  }

  const allowInsecureLoopbackCookie =
    env.ATUM_ALLOW_INSECURE_LOOPBACK_COOKIE === "1" ||
    env.ATUM_ALLOW_INSECURE_LOOPBACK_COOKIE === "true";

  const chipRefreshEnabled =
    env.ATUM_CHIP_REFRESH_ENABLED === "1" || env.ATUM_CHIP_REFRESH_ENABLED === "true";

  return {
    appDir,
    port,
    appOrigin,
    appRevision,
    declarationsSha256,
    endpointProfile: declared.endpointProfile,
    authorizePath: declared.authorizePath,
    lifecyclePath: declared.lifecyclePath,
    returnPaths: declared.returnPaths,
    issuer,
    appId,
    appVersionId,
    botId,
    lifecyclePriorAppVersionIds,
    lifecycleBearer,
    lifecyclePriorBearers,
    claimBearer,
    claimTransportUrl,
    storePath,
    botToken,
    webhookSecret,
    botApiTransportUrl,
    launchV1BearerToken,
    launchV1TransportUrl,
    launchProfile,
    launchPath: declared.launchPath,
    sessionRouteIds: declared.sessionRouteIds,
    sessionTtlMs,
    allowInsecureLoopbackCookie,
    chipRefreshEnabled,
    routePaths: declared.routePaths,
    launchKeys: parseKeyRing(env.ATUM_LAUNCH_PUBLIC_KEYS_JSON),
    lifecycleKeys: parseKeyRing(env.ATUM_LIFECYCLE_PUBLIC_KEYS_JSON),
    seedBindings: parseSeedBindings(env.ATUM_SEED_BINDINGS_JSON),
  };
}
