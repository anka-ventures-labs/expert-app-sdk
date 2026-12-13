import { isCanonicalAppLaunchOrigin } from "@atum-platform/app-protocol";
import { z } from "zod";

const uuidSchema = z.string().uuid();

export interface AppConfig {
  readonly port: number;
  readonly appOrigin: string;
  readonly appId: string;
  readonly appVersionId: string;
  readonly lifecyclePriorAppVersionIds: readonly string[];
  readonly botToken: string;
  readonly webhookSecret: string;
  readonly botApiTransportUrl: string | undefined;
}

function parsePriorVersions(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === "") return [];
  const parts = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parts.map((value) => uuidSchema.parse(value));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const portRaw = env.PORT ?? "{{APP_PORT}}";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`Invalid PORT: ${portRaw}`);
  }

  const appOrigin = (env.ATUM_APP_ORIGIN ?? "{{APP_ORIGIN}}").trim();
  if (!isCanonicalAppLaunchOrigin(appOrigin) || appOrigin.endsWith("/")) {
    throw new TypeError(`ATUM_APP_ORIGIN must be a canonical HTTPS origin without trailing slash: ${appOrigin}`);
  }

  const appId = uuidSchema.parse(env.ATUM_APP_ID ?? "00000000-0000-4000-8000-000000000001");
  const appVersionId = uuidSchema.parse(
    env.ATUM_APP_VERSION_ID ?? "00000000-0000-4000-8000-000000000010",
  );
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

  return {
    port,
    appOrigin,
    appId,
    appVersionId,
    lifecyclePriorAppVersionIds,
    botToken,
    webhookSecret,
    botApiTransportUrl,
  };
}
