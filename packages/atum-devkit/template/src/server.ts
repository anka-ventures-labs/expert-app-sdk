import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./atum/config.ts";
import { createLaunchRuntime, type LaunchRuntime, type LaunchRuntimeOptions } from "./atum/launch.ts";
import { createLifecycleRuntime, type LifecycleRuntime } from "./atum/lifecycle.ts";
import { createLinkRuntime, type LinkRuntime, type ResolveAccount } from "./atum/link.ts";
import { createAppStore, type AppStore } from "./atum/store.ts";
import { createWebhookRuntime, type WebhookRuntime } from "./atum/webhook.ts";
import { handleAccountPage } from "./pages/account.ts";
import { handleChatPage } from "./pages/chat.ts";
import { handleLibraryPage } from "./pages/library.ts";
import { handleLibraryReaderPage } from "./pages/library-reader.ts";
import { handleSettingsPage } from "./pages/settings.ts";

export interface AppServerHandle {
  readonly server: Server;
  readonly config: AppConfig;
  readonly store: AppStore;
  readonly launch: LaunchRuntime | null;
  readonly lifecycle: LifecycleRuntime | null;
  readonly link: LinkRuntime | null;
  readonly webhook: WebhookRuntime;
  close(): Promise<void>;
}

export function createAppServer(
  config: AppConfig = loadConfig(),
  launchOptions: LaunchRuntimeOptions = {},
  resolveAccount?: ResolveAccount,
): AppServerHandle {
  const store = createAppStore(config);
  const isAccountLinking = config.endpointProfile === "account_linking";
  const launch = config.launchPath ? createLaunchRuntime(config, store, launchOptions) : null;
  const lifecycle = isAccountLinking && config.lifecyclePath ? createLifecycleRuntime(config, store) : null;
  const link = isAccountLinking && config.authorizePath ? createLinkRuntime(config, store, resolveAccount) : null;
  const webhook = createWebhookRuntime(config, store);
  const returnPathSet = new Set(config.returnPaths);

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

    if (launch && config.launchPath && pathname === config.launchPath) {
      void launch.handle(req, res);
      return;
    }

    if (lifecycle && config.lifecyclePath && pathname === config.lifecyclePath) {
      // A link change queues its report in the store; send it once the receipt is written.
      void lifecycle.handle(req, res).then(() => webhook.flushBindingReports());
      return;
    }

    if (link && config.authorizePath && pathname === config.authorizePath) {
      void link.handleAuthorize(req, res);
      return;
    }

    if (link && returnPathSet.has(pathname)) {
      void link.handleReturn(req, res);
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

    if (isAccountLinking) {
      if (pathname === "/library") {
        handleLibraryPage(req, res, store);
        return;
      }

      if (pathname === "/reader/library") {
        handleLibraryReaderPage(req, res, store);
        return;
      }

      if (pathname === "/account") {
        handleAccountPage(req, res, store);
        return;
      }

      if (pathname === "/settings") {
        handleSettingsPage(req, res, store);
        return;
      }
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

  return { server, config, store, launch, lifecycle, link, webhook, close };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

const APP_NAME = "{{APP_NAME}}";

if (isEntrypoint) {
  const handle = createAppServer(loadConfig());
  // Both are no-ops unless ATUM_CHIP_REFRESH_ENABLED is on.
  await handle.webhook.registerWebhook();
  void handle.webhook.flushBindingReports();
  handle.server.listen(handle.config.port, "127.0.0.1", () => {
    const address = handle.server.address();
    const boundPort = typeof address === "object" && address ? address.port : handle.config.port;
    console.log(`${APP_NAME} listening on http://127.0.0.1:${boundPort}`);
  });
}
