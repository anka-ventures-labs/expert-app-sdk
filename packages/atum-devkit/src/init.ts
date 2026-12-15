import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import {
  loadAndVerifyBootstrapManifest,
  type OwnedVendorManifest,
  type ProtocolArchiveMode,
} from "./bootstrap.js";
import {
  ADAPTER_PACKAGE_NAME,
  DEVKIT_PACKAGE_NAME,
  PROTOCOL_PACKAGE_NAME,
} from "./protocol.js";

export type StarterAppProfile = "account-linking" | "chat-only";
export type StarterSubmissionVersion = 1 | 2;

export interface InitOptions {
  readonly targetDir: string;
  readonly slug?: string | undefined;
  readonly name?: string | undefined;
  readonly origin?: string | undefined;
  readonly port?: number | undefined;
  readonly profile?: StarterAppProfile | undefined;
  readonly submissionVersion?: StarterSubmissionVersion | undefined;
  readonly bootstrapDir?: string | undefined;
  readonly bootstrapManifest?: string | undefined;
  readonly useRegistry?: boolean | undefined;
  readonly registry?: string | undefined;
  readonly skipLock?: boolean | undefined;
  readonly force?: boolean | undefined;
}

export interface InitResult {
  readonly targetDir: string;
  readonly slug: string;
  readonly name: string;
  readonly origin: string;
  readonly port: number;
  readonly profile: StarterAppProfile;
  readonly submissionVersion: StarterSubmissionVersion;
  readonly protocolMode: ProtocolArchiveMode | "registry";
  readonly lockfileGenerated: boolean;
  readonly vendoredFiles: readonly string[];
}

const DOTFILE_RENAMES: Readonly<Record<string, string>> = {
  _gitignore: ".gitignore",
  _env: ".env",
  "_env.example": ".env.example",
  "_env.test": ".env.test",
};

const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff2"]);

const CANONICAL_ORIGIN_RE =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?$/u;

const SLUG_V2_RE = /^[a-z][a-z0-9]{1,31}$/u;
const SLUG_V1_RE = /^[a-z][a-z0-9-]{1,31}$/u;

function isCanonicalOriginNoSlash(value: string): boolean {
  if (value.length > 2_048) return false;
  const match = CANONICAL_ORIGIN_RE.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (port < 1 || port > 65_535 || port === 443) return false;
  }
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.pathname === "/" && u.search === "" && u.hash === "" && value === u.origin;
  } catch {
    return false;
  }
}

function sanitizeSlug(raw: string, submissionVersion: StarterSubmissionVersion): string {
  if (submissionVersion === 2) {
    const lowered = raw.toLowerCase().replace(/[^a-z0-9]+/gu, "").slice(0, 32);
    if (SLUG_V2_RE.test(lowered)) return lowered;
    const prefixed = `a${lowered}`.slice(0, 32);
    if (SLUG_V2_RE.test(prefixed)) return prefixed;
    return "myatumapp";
  }
  const lowered = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (SLUG_V1_RE.test(lowered)) return lowered;
  return "my-atum-app";
}

function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function resolveTemplateDir(): string {
  const distTemplate = join(import.meta.dirname, "template");
  if (existsSync(distTemplate)) return distTemplate;
  const srcTemplate = resolve(import.meta.dirname, "..", "template");
  if (existsSync(srcTemplate)) return srcTemplate;
  throw new Error("Template directory not found in devkit installation.");
}

function escapeJsonStringContent(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function escapeJsDoubleQuotedContent(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

function escapeHtmlInTemplateLiteral(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;")
    .replace(/\\/gu, "\\\\")
    .replace(/`/gu, "\\`")
    .replace(/\$\{/gu, "\\${")
    .replace(/\r/gu, "\\r")
    .replace(/\n/gu, "\\n")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

function encodeTemplateValue(relPath: string, value: string): string {
  const normalized = relPath.split("\\").join("/");
  const ext = extname(normalized).toLowerCase();
  if (ext === ".json") {
    return escapeJsonStringContent(value);
  }
  if (ext === ".ts" || ext === ".js" || ext === ".mjs") {
    if (normalized.startsWith("src/pages/")) {
      return escapeHtmlInTemplateLiteral(value);
    }
    return escapeJsDoubleQuotedContent(value);
  }
  if (ext === ".md") {
    return value.replace(/[\r\n]+/gu, " ");
  }
  return value;
}

function shouldSkipTemplateFile(
  relPath: string,
  profile: StarterAppProfile,
  submissionVersion: StarterSubmissionVersion,
): boolean {
  const normalized = relPath.split("\\").join("/");
  if (submissionVersion === 1) {
    if (normalized === "atum/app.json" || normalized === "atum/icon.png") {
      return true;
    }
  }
  if (profile === "chat-only") {
    const omittedForChatOnly = new Set([
      "atum/surface.json",
      "atum/launch.json",
      "atum/manage.json",
      "atum/panel.json",
      "atum/about.json",
      "src/atum/launch.ts",
      "src/atum/lifecycle.ts",
      "src/atum/link.ts",
      "src/pages/account.ts",
      "src/pages/library.ts",
      "src/pages/library-reader.ts",
      "src/pages/settings.ts",
    ]);
    if (omittedForChatOnly.has(normalized)) {
      return true;
    }
  }
  return false;
}

function copyTemplateTree(
  srcDir: string,
  destDir: string,
  replacements: Readonly<Record<string, string>>,
  profile: StarterAppProfile,
  submissionVersion: StarterSubmissionVersion,
  templateRoot: string = srcDir,
): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const outName = DOTFILE_RENAMES[entry.name] ?? entry.name;
    const destPath = join(destDir, outName);
    const relPath = relative(templateRoot, srcPath).split("\\").join("/");
    if (entry.isDirectory()) {
      copyTemplateTree(srcPath, destPath, replacements, profile, submissionVersion, templateRoot);
      continue;
    }
    if (!entry.isFile()) continue;
    if (shouldSkipTemplateFile(relPath, profile, submissionVersion)) {
      continue;
    }
    const ext = extname(relPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      copyFileSync(srcPath, destPath);
      continue;
    }
    let content = readFileSync(srcPath, "utf8");
    for (const [token, value] of Object.entries(replacements)) {
      content = content.split(token).join(encodeTemplateValue(relPath, value));
    }
    writeFileSync(destPath, content, "utf8");
  }
}

function writeChatOnlyOverrides(
  targetDir: string,
  params: { slug: string; name: string; origin: string; port: number },
): void {
  // 1. atum/app.json for chat-only (no authorize_path, no lifecycle_path, no launch_path, no return_paths)
  const chatOnlyAppJson = {
    profile: "atum.app-submission/2",
    declared_origin: params.origin,
    identity: {
      requested_slug: params.slug,
      name: params.name,
      name_i18n: { vi: params.name, en: params.name },
      subtitle: {
        vi: `Trợ lý ${params.name} trên Atum`,
        en: `${params.name} on Atum`,
      },
      description: null,
      accent: "#1D4ED8",
      icon: { file: "icon.png" },
    },
    legal: {
      terms_url: `${params.origin}/terms`,
      privacy_url: `${params.origin}/privacy`,
      support_url: `${params.origin}/support`,
    },
    endpoints: {
      authorize_path: null,
      lifecycle_path: null,
      launch_path: null,
      return_paths: [],
    },
    transport: "bot_api",
    requests: {
      capabilities: ["response.streaming"],
      memory_categories: [],
    },
  };
  writeFileSync(
    join(targetDir, "atum", "app.json"),
    `${JSON.stringify(chatOnlyAppJson, null, 2)}\n`,
    "utf8",
  );

  // 2. Chat-only inventory.md
  const chatOnlyInventory = [
    `# ${params.name} — Atum surface inventory (chat-only)`,
    "",
    "| Route ID | Path | Required account state | Atum placement |",
    "| --- | --- | --- | --- |",
    "| `chat` | `/chat` | Guest | Primary bot chat (no embedded panel) |",
    "",
    "## Held back / omitted destinations",
    "",
    "| Destination | Reason |",
    "| --- | --- |",
    "| Account linking & embedded panel | Chat-only profile has no account-linking endpoints, lifecycle receiver, or panel surface. |",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, "atum", "inventory.md"), chatOnlyInventory, "utf8");

  // 3. Minimal chat-only src/server.ts (no authorize, return, launch, or lifecycle handlers!)
  const safeAppName = escapeJsDoubleQuotedContent(params.name);
  const chatOnlyServerTs = `import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./atum/config.ts";
import { createAppStore, type AppStore } from "./atum/store.ts";
import { createWebhookRuntime, type WebhookRuntime } from "./atum/webhook.ts";
import { handleChatPage } from "./pages/chat.ts";

export interface AppServerHandle {
  readonly server: Server;
  readonly config: AppConfig;
  readonly store: AppStore;
  readonly webhook: WebhookRuntime;
  close(): Promise<void>;
}

export function createAppServer(config: AppConfig = loadConfig()): AppServerHandle {
  const store = createAppStore(config);
  const webhook = createWebhookRuntime(config);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/healthz" || pathname === "/api/atum/health") {
      const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Atum-Declarations-Sha256": config.declarationsSha256,
      };
      if (config.appRevision) {
        headers["X-Atum-App-Revision"] = config.appRevision;
      }
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          status: "ready",
          declarations_sha256: config.declarationsSha256,
          ...(config.appRevision ? { revision: config.appRevision } : {}),
        }),
      );
      return;
    }

    if (pathname === "/atum/webhook") {
      void webhook.handle(req, res);
      return;
    }

    if (pathname === "/" || pathname === "/chat") {
      handleChatPage(req, res);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  async function close(): Promise<void> {
    await Promise.allSettled([...webhook.pendingDeliveries]);
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    });
  }

  return { server, config, store, webhook, close };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

const APP_NAME = "${safeAppName}";

if (isEntrypoint) {
  const handle = createAppServer(loadConfig());
  handle.server.listen(handle.config.port, "127.0.0.1", () => {
    const address = handle.server.address();
    const boundPort = typeof address === "object" && address ? address.port : handle.config.port;
    console.log(\`\${APP_NAME} listening on http://127.0.0.1:\${boundPort}\`);
  });
}
`;
  writeFileSync(join(targetDir, "src", "server.ts"), chatOnlyServerTs, "utf8");

  // 4. Clean chat-only .env.example and .env.test (NO lifecycle or claim credentials!)
  const envExample = [
    "# Synthetic defaults for local development (chat-only profile). Replace with real values in production.",
    `PORT=${params.port}`,
    `ATUM_APP_ORIGIN=${params.origin}`,
    "ATUM_ISSUER=https://platform.devkit.atum.test",
    "ATUM_APP_ID=00000000-0000-4000-8000-000000000001",
    "ATUM_APP_VERSION_ID=00000000-0000-4000-8000-000000000010",
    "ATUM_BOT_ID=00000000-0000-4000-8000-000000000002",
    "ATUM_BOT_TOKEN=atum_SYNTHETIC0000_0000000000000000000000000000000000000000000",
    "ATUM_WEBHOOK_SECRET=whsec_synthetic_local_dev_token_0001",
    "ATUM_BOT_API_TRANSPORT_URL=",
    "ATUM_BOT_TRANSPORT_MODE=bot_api",
    "ATUM_APP_REVISION=",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env.example"), envExample, "utf8");

  const envTest = [
    "# Synthetic test configuration (chat-only profile).",
    `PORT=${params.port}`,
    `ATUM_APP_ORIGIN=${params.origin}`,
    "ATUM_ISSUER=https://platform.devkit.atum.test",
    "ATUM_APP_ID=00000000-0000-4000-8000-000000000001",
    "ATUM_APP_VERSION_ID=00000000-0000-4000-8000-000000000010",
    "ATUM_BOT_ID=00000000-0000-4000-8000-000000000002",
    "ATUM_BOT_TOKEN=atum_SYNTHETICTEST_0000000000000000000000000000000000000000000",
    "ATUM_WEBHOOK_SECRET=whsec_synthetic_devkit_test_secret_0001",
    "ATUM_BOT_API_TRANSPORT_URL=",
    "ATUM_BOT_TRANSPORT_MODE=bot_api",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env.test"), envTest, "utf8");
}

function readDevkitVersion(): string {
  const pkgPath = resolve(import.meta.dirname, "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  return pkg.version ?? "0.4.0";
}

export function runInit(options: InitOptions): InitResult {
  const targetDir = resolve(options.targetDir);
  if (existsSync(targetDir) && !options.force) {
    const entries = readdirSync(targetDir);
    if (entries.length > 0) {
      throw new Error(
        `Target directory ${targetDir} is not empty. Choose an empty directory or pass --force.`,
      );
    }
  }

  const profile: StarterAppProfile = options.profile ?? "account-linking";
  if (profile !== "account-linking" && profile !== "chat-only") {
    throw new Error(`Invalid --profile ${JSON.stringify(profile)}: expected "account-linking" or "chat-only".`);
  }

  const submissionVersion: StarterSubmissionVersion = options.submissionVersion ?? 2;
  if (submissionVersion !== 1 && submissionVersion !== 2) {
    throw new Error(`Invalid --submission-version ${String(submissionVersion)}: expected 1 or 2.`);
  }
  if (submissionVersion === 1 && profile === "chat-only") {
    throw new Error('The "chat-only" profile requires submission version 2 (default).');
  }

  const slug = options.slug ? options.slug.trim() : sanitizeSlug(basename(targetDir), submissionVersion);
  const slugPattern = submissionVersion === 2 ? SLUG_V2_RE : SLUG_V1_RE;
  if (!slugPattern.test(slug)) {
    throw new Error(
      submissionVersion === 2
        ? `Invalid --slug ${JSON.stringify(slug)}: /2 slugs must match /^[a-z][a-z0-9]{1,31}$/ (lowercase alphanumeric, no hyphens)`
        : `Invalid --slug ${JSON.stringify(slug)}: must match /^[a-z][a-z0-9-]{1,31}$/`,
    );
  }
  const name = options.name?.trim() || titleCaseSlug(slug);
  const origin = options.origin?.trim() || `https://${slug}.example.test`;
  if (!isCanonicalOriginNoSlash(origin)) {
    throw new Error(`Invalid --origin ${JSON.stringify(origin)}: must be a canonical HTTPS origin without trailing slash`);
  }
  const port = options.port ?? 3000;
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error(`Invalid --port ${String(port)}: must be an integer between 1024 and 65535`);
  }

  const bootstrapDir = options.bootstrapDir ?? process.env.ATUM_DEVKIT_BOOTSTRAP_DIR;
  const bootstrapManifest = options.bootstrapManifest ?? process.env.ATUM_DEVKIT_BOOTSTRAP_MANIFEST;

  if (!bootstrapDir && !bootstrapManifest && !options.useRegistry) {
    throw new Error(
      `Missing pre-npm bootstrap bundle. Pass "--bootstrap-dir <dir>" (or "--bootstrap-manifest <file>") ` +
        `built with "node scripts/build-devkit-bootstrap.mjs --out <dir>", or pass "--use-registry" once packages are on npm.`,
    );
  }
  if ((bootstrapDir || bootstrapManifest) && options.useRegistry) {
    throw new Error("Specify either --bootstrap-dir/--bootstrap-manifest or --use-registry, not both.");
  }

  let protocolSpec: string;
  let adapterSpec: string;
  let devkitSpec: string;
  let protocolMode: ProtocolArchiveMode | "registry";
  let vendoredFiles: string[] = [];

  if (bootstrapDir || bootstrapManifest) {
    const loaded = loadAndVerifyBootstrapManifest({
      bootstrapDir,
      bootstrapManifest,
    });
    const { protocol, adapter, devkit } = loaded.manifest.packages;
    protocolMode = loaded.manifest.protocol_mode;

    mkdirSync(targetDir, { recursive: true });
    const vendorAtumDir = join(targetDir, "vendor", "atum");
    mkdirSync(vendorAtumDir, { recursive: true });

    for (const pkg of [protocol, adapter, devkit]) {
      copyFileSync(join(loaded.manifestDir, pkg.filename), join(vendorAtumDir, pkg.filename));
    }
    vendoredFiles = [protocol.filename, adapter.filename, devkit.filename];

    const owned: OwnedVendorManifest = {
      profile: "atum.devkit-owned-vendor/1",
      protocol_mode: loaded.manifest.protocol_mode,
      managed_by: DEVKIT_PACKAGE_NAME,
      files: {
        [protocol.filename]: {
          name: protocol.name,
          version: protocol.version,
          sha256: protocol.sha256,
          integrity: protocol.integrity,
          tarSha256: protocol.tarSha256,
          mode: protocol.mode,
        },
        [adapter.filename]: {
          name: adapter.name,
          version: adapter.version,
          sha256: adapter.sha256,
          integrity: adapter.integrity,
        },
        [devkit.filename]: {
          name: devkit.name,
          version: devkit.version,
          sha256: devkit.sha256,
          integrity: devkit.integrity,
        },
      },
    };
    writeFileSync(join(vendorAtumDir, "OWNED.json"), `${JSON.stringify(owned, null, 2)}\n`, "utf8");

    protocolSpec = `file:vendor/atum/${protocol.filename}`;
    adapterSpec = `file:vendor/atum/${adapter.filename}`;
    devkitSpec = `file:vendor/atum/${devkit.filename}`;
  } else {
    const devkitVersion = readDevkitVersion();
    protocolMode = "registry";
    protocolSpec = "^0.4.0";
    adapterSpec = "^0.4.0";
    devkitSpec = `^${devkitVersion}`;
    mkdirSync(targetDir, { recursive: true });
  }

  const templateDir = resolveTemplateDir();
  copyTemplateTree(
    templateDir,
    targetDir,
    {
      "{{APP_SLUG}}": slug,
      "{{APP_NAME}}": name,
      "{{APP_ORIGIN}}": origin,
      "{{APP_PORT}}": String(port),
      "{{PROTOCOL_SPEC}}": protocolSpec,
      "{{ADAPTER_SPEC}}": adapterSpec,
      "{{DEVKIT_SPEC}}": devkitSpec,
    },
    profile,
    submissionVersion,
  );

  if (profile === "chat-only") {
    writeChatOnlyOverrides(targetDir, { slug, name, origin, port });
  }

  const pkgPath = join(targetDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  pkg.dependencies[PROTOCOL_PACKAGE_NAME] = protocolSpec;
  pkg.dependencies[ADAPTER_PACKAGE_NAME] = adapterSpec;
  pkg.devDependencies[DEVKIT_PACKAGE_NAME] = devkitSpec;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  let lockfileGenerated = false;
  if (!options.skipLock) {
    const args = ["install", "--package-lock-only", "--ignore-scripts"];
    if (options.registry) {
      args.push("--registry", options.registry);
    }
    execFileSync("npm", args, {
      cwd: targetDir,
      env: {
        ...process.env,
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
      stdio: "inherit",
    });
    lockfileGenerated = existsSync(join(targetDir, "package-lock.json"));
  }

  process.stdout.write(
    [
      `Initialized Atum app "${name}" (${slug}, profile=${profile}, submission=v${submissionVersion}) in ${targetDir}`,
      `Protocol mode: ${protocolMode}`,
      lockfileGenerated
        ? `Next steps:\n  cd ${targetDir}\n  npm ci --ignore-scripts\n  npm run atum:verify`
        : `Next steps:\n  cd ${targetDir}\n  npm install --ignore-scripts\n  npm run atum:verify`,
      "",
    ].join("\n"),
  );

  return {
    targetDir,
    slug,
    name,
    origin,
    port,
    profile,
    submissionVersion,
    protocolMode,
    lockfileGenerated,
    vendoredFiles,
  };
}
