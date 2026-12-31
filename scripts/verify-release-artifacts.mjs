import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { rolldown } from "rolldown";
import { releasePackages } from "./release-packages.mjs";

const root = resolve(import.meta.dirname, "..");
// The public Atum specialist contract, from npm by default. Before it is
// published, point this at a packed archive: EXPERT_SDK_PROTOCOL_SPEC=file:/path.tgz
const protocolSpec =
  process.env.EXPERT_SDK_PROTOCOL_SPEC ?? "@atum-platform/specialist-protocol@^0.1.0";
const releaseDirectory = process.env.EXPERT_SDK_RELEASE_DIR;
const minimumZod = [4, 6, 6];
const temporary = mkdtempSync(join(tmpdir(), "expert-sdk-release-"));
const requiredFiles = ["package.json", "README.md", "LICENSE", "NOTICE"];

function run(command, args, cwd = root) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pack(workspace) {
  const output = run("npm", [
    "pack",
    "--ignore-scripts",
    "--workspace",
    workspace,
    "--json",
    "--pack-destination",
    temporary,
  ]);
  const result = JSON.parse(output);
  if (!Array.isArray(result) || result.length !== 1 || !result[0]?.filename) {
    throw new Error(`Unexpected npm pack result for ${workspace}`);
  }
  const path = join(temporary, result[0].filename);
  const files = run("tar", ["-tzf", path]).split("\n").filter(Boolean).sort();
  if (files.some((file) =>
    !file.startsWith("package/dist/") &&
    !requiredFiles.some((name) => file === `package/${name}`)
  )) {
    throw new Error(`${workspace} archive contains a non-release file`);
  }
  for (const name of requiredFiles) {
    if (!files.includes(`package/${name}`)) {
      throw new Error(`${workspace} archive is missing ${name}`);
    }
  }
  const manifest = JSON.parse(run("tar", ["-xOzf", path, "package/package.json"]));
  if (manifest.license !== "Apache-2.0") {
    throw new Error(`${workspace} archive must declare Apache-2.0`);
  }
  const license = readFileSync(join(root, "LICENSE"), "utf8").trim();
  if (run("tar", ["-xOzf", path, "package/LICENSE"]) !== license) {
    throw new Error(
      `${workspace} archive LICENSE differs from the repository copy`,
    );
  }
  const baseNotice = readFileSync(join(root, "NOTICE"), "utf8").trim();
  const packageNotice = readFileSync(
    join(root, workspace, "NOTICE"),
    "utf8",
  ).trim();
  if (
    packageNotice !== baseNotice &&
    !packageNotice.startsWith(`${baseNotice}\n\n`)
  ) {
    throw new Error(`${workspace} NOTICE must retain the repository notice`);
  }
  if (run("tar", ["-xOzf", path, "package/NOTICE"]) !== packageNotice) {
    throw new Error(
      `${workspace} archive NOTICE differs from the workspace copy`,
    );
  }
  return { path, sha256: digest(path), files };
}

function installConsumer(name, manifest) {
  const directory = join(temporary, name);
  execFileSync("mkdir", [directory]);
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  run("npm", ["install", "--ignore-scripts", "--no-package-lock"], directory);
  return directory;
}

/** Server-render the action cards and the panel hook, as any React host does. */
function checkReactRendering(directory, reactVersion) {
  run("node", [
    "--input-type=module",
    "-e",
    `const { createElement: h, version } = await import("react");
    const { renderToString } = await import("react-dom/server");
    const sdk = await import("@anka-ventures/expert-react");
    if (version !== ${JSON.stringify(reactVersion)}) throw new Error("Unexpected React " + version);
    if (sdk.ExpertActionReceiptCard !== sdk.ExpertActionReceipt) throw new Error("Receipt alias differs");
    const Page = () => { sdk.useAtumPanelContext({ kind: "report", id: "1" }); return h("p", null, "page"); };
    const html = renderToString(h("div", null,
      h(Page),
      h(sdk.ExpertActionConfirmCard, {
        confirmation: {
          confirmationId: "AAAAAAAAAAAAAAAAAAAAAA", expiresAt: "2999-01-01T00:00:00.000Z",
          title: "Delete the note", lines: ["One note"], confirmLabel: "Confirm", cancelLabel: "Keep",
        },
        submit: () => Promise.reject(new Error("not used")),
      }),
      h(sdk.ExpertActionReceipt, { status: "executed", summary: "Note saved.", link: { label: "Open", path: "/notes" } })));
    for (const part of ["<p>page</p>", "Delete the note", "One note", 'data-action-state="idle"', "Note saved.", 'href="/notes"'])
      if (!html.includes(part)) throw new Error("Rendered markup is missing " + part);`,
  ], directory);
}

/** Bundle packed entry points for a browser. Anything left to load at run time must be React. */
async function checkBrowserBundle(directory, specifiers) {
  const entry = join(directory, "browser-entry.mjs");
  writeFileSync(entry, specifiers.map((name, index) => `export * as m${index} from "${name}";\n`).join(""));
  const bundle = await rolldown({ input: entry, platform: "browser", external: /^react(?:\/|$)/, logLevel: "warn" });
  const { output } = await bundle.generate({ format: "esm" });
  await bundle.close();
  const left = output.flatMap((file) => file.type === "chunk" ? [...file.imports, ...file.dynamicImports] : [])
    .filter((name) => !/^react(?:\/|$)/.test(name) && !output.some((file) => file.fileName === name));
  if (left.length > 0) throw new Error(`Browser bundle still needs ${left.join(", ")}`);
}

try {
  if (existsSync(join(root, "vendor"))) {
    throw new Error("vendor/ must not exist in the public tree");
  }

  const runtime = pack("packages/runtime");
  const adapter = pack("packages/atum");
  const atumId = pack("packages/atum-id");
  const consent = pack("packages/consent");
  const memory = pack("packages/memory");
  const commerce = pack("packages/commerce");
  const consolePkg = pack("packages/console");
  const workflows = pack("packages/workflows");
  const telegram = pack("packages/telegram");
  const zalo = pack("packages/zalo");
  const react = pack("packages/react");
  const devkit = pack("packages/atum-devkit");

  if (!devkit.files.includes("package/dist/cli.js") ||
      !devkit.files.includes("package/dist/template/package.json")) {
    throw new Error("packages/atum-devkit archive is missing dist/cli.js or dist/template/package.json");
  }

  const core = installConsumer("core", {
    name: "expert-runtime-release-check",
    private: true,
    type: "module",
    dependencies: {
      "@anka-ventures/expert-runtime": `file:${runtime.path}`,
    },
  });
  if (existsSync(join(core, "node_modules", "@atum-platform"))) {
    throw new Error("Core-only installation unexpectedly contains Atum");
  }
  run("node", [
    "--input-type=module",
    "-e",
    "const [m,p]=await Promise.all([import('@anka-ventures/expert-runtime'),import('@anka-ventures/expert-runtime/proxy')]);if(typeof m.createExpertRuntime!=='function'||typeof m.defineSkill!=='function'||typeof m.parseOpenRouterAccounting!=='function'||typeof p.exactHttpsOrigin!=='function'||typeof p.createDualSessionResolver!=='function')process.exit(1)",
  ], core);
  run("node", [
    "--input-type=module",
    "-e",
    `const a = await import("@anka-ventures/expert-runtime/actions");
    const t = await import("@anka-ventures/expert-runtime/server-truth");
    const input = { type: "object", properties: {}, additionalProperties: false };
    const capabilities = a.defineAppCapabilities({
      appName: "Check",
      routes: [{ id: "notes", path: "/notes", label: "Notes", description: "Notes", whenToSuggest: "always" }],
      actions: [{
        id: "clear_notes", label: "Clear notes", description: "Clears notes.", whenToUse: "On request.", effect: "delete",
        policy: "confirm_first", screen: "notes", input, claimPatterns: [/deleted your notes/iu],
        prepare: () => ({ summary: { title: "Clear notes", lines: ["All"] }, fingerprint: "v1" }),
        handler: () => { writes += 1; return { status: "ok", summary: "Notes cleared." }; },
      }],
    });
    let writes = 0;
    const executor = a.createAppActionExecutor({
      capabilities, origin: "https://app.example.test", pendingStore: a.createMemoryPendingActionStore(),
    });
    const turn = {
      commerceFree: true, shared: false, channel: "web", locale: "en", bindingRevision: "1", turnId: "1", host: null,
      authorize: () => true,
      scope: { kind: "ordinary-private", appId: "a", accountId: "b", conversationId: "c" },
    };
    const session = executor.forTurn(turn);
    const proposed = await session.execute("clear_notes", {});
    const ref = { id: session.receipts[0].confirmation.confirmationId };
    if (proposed.status !== "confirmation_required" || writes !== 0) process.exit(1);
    const guard = t.createServerTruthGuard(t.guardOptionsFromCapabilities(capabilities));
    const guarded = await guard.guard({ text: "Hello. I deleted your notes.", receipts: session.receipts });
    if (guarded.text.trim() !== "Hello.") process.exit(1);
    const results = await Promise.all([executor.confirm({ ...turn, ref }), executor.confirm({ ...turn, ref })]);
    if (writes !== 1 || !results.some((result) => result.status === "executed")) process.exit(1);`,
  ], core);

  const appConsent = installConsumer("consent", {
    name: "expert-consent-release-check",
    private: true,
    type: "module",
    dependencies: {
      "@anka-ventures/expert-runtime": `file:${runtime.path}`,
      "@anka-ventures/expert-consent": `file:${consent.path}`,
    },
  });
  if (existsSync(join(appConsent, "node_modules", "@atum-platform"))) {
    throw new Error("Consent installation unexpectedly contains Atum");
  }
  run("node", [
    "--input-type=module",
    "-e",
    `const { requireConsent, digestNotice } = await import("@anka-ventures/expert-consent");
    if (typeof requireConsent !== "function" ||
      !/^[0-9a-f]{64}$/.test(await digestNotice("notice"))) process.exit(1);`,
  ], appConsent);

  const reactOnly = installConsumer("react-only", {
    name: "expert-react-release-check",
    private: true,
    type: "module",
    dependencies: {
      "@anka-ventures/expert-react": `file:${react.path}`,
      react: "18.3.1",
      "react-dom": "18.3.1",
    },
  });
  for (const name of ["expert-runtime", "expert-atum"]) {
    if (existsSync(join(reactOnly, "node_modules", "@anka-ventures", name))) {
      throw new Error(`React-only installation unexpectedly contains ${name}`);
    }
  }
  run("node", [
    "--input-type=module",
    "-e",
    "const m=await import('@anka-ventures/expert-react');if(typeof m.ExpertChat!=='function'||typeof m.createExpertChatController!=='function'||typeof m.ExpertAppShell!=='function'||typeof m.detectEmbeddedSurface!=='function'||typeof m.useMobileChatViewport!=='function'||typeof m.lockBodyScroll!=='function'||typeof m.ExpertMissionControl!=='function')process.exit(1)",
  ], reactOnly);
  checkReactRendering(reactOnly, "18.3.1");

  const devkitOnly = installConsumer("devkit-only", {
    name: "expert-atum-devkit-release-check",
    private: true,
    type: "module",
    devDependencies: {
      "@anka-ventures/expert-atum-devkit": `file:${devkit.path}`,
    },
  });
  run("node", [join(devkitOnly, "node_modules", ".bin", "atum-app"), "--help"], devkitOnly);

  const full = installConsumer("full", {
    name: "expert-atum-release-check",
    private: true,
    type: "module",
    dependencies: {
      "@anka-ventures/expert-runtime": `file:${runtime.path}`,
      "@anka-ventures/expert-atum": `file:${adapter.path}`,
      "@anka-ventures/expert-atum-id": `file:${atumId.path}`,
      "@anka-ventures/expert-consent": `file:${consent.path}`,
      "@anka-ventures/expert-memory": `file:${memory.path}`,
      "@anka-ventures/expert-commerce": `file:${commerce.path}`,
      "@anka-ventures/expert-console": `file:${consolePkg.path}`,
      "@anka-ventures/expert-workflows": `file:${workflows.path}`,
      "@anka-ventures/expert-telegram": `file:${telegram.path}`,
      "@anka-ventures/expert-zalo": `file:${zalo.path}`,
      "@anka-ventures/expert-react": `file:${react.path}`,
      "@atum-platform/specialist-protocol": protocolSpec.startsWith("file:")
        ? protocolSpec
        : protocolSpec.replace(/^@atum-platform\/specialist-protocol@/, ""),
      "react": "19.3.1",
      "react-dom": "19.3.1",
    },
  });
  run("node", [
    "--input-type=module",
    "-e",
    "const [a,r,c,w,t,z,u,p]=await Promise.all([import('@anka-ventures/expert-atum'),import('@anka-ventures/expert-runtime'),import('@anka-ventures/expert-commerce'),import('@anka-ventures/expert-workflows'),import('@anka-ventures/expert-telegram'),import('@anka-ventures/expert-zalo'),import('@anka-ventures/expert-react'),import('@atum-platform/specialist-protocol')]);if(typeof a.createAtumPrivateTurnRoute!=='function'||typeof r.createExpertRuntime!=='function'||typeof c.runCommerceOperation!=='function'||typeof w.runDurableArtifactWorkflow!=='function'||typeof t.deliverTelegramReply!=='function'||typeof z.deliverZaloReply!=='function'||typeof u.createExpertChatController!=='function'||!p.TurnMemoryRequestSchema)process.exit(1)",
  ], full);
  run("node", [
    "--input-type=module",
    "-e",
    `const { createLocalMemory, createAtumMemoryClient, sharedMemoryForTurn } =
      await import("@anka-ventures/expert-memory");
    if ([createLocalMemory, createAtumMemoryClient, sharedMemoryForTurn]
      .some((exported) => typeof exported !== "function")) process.exit(1);`,
  ], full);
  run("node", [
    "--input-type=module", "-e",
    // Client bundles must be able to resolve @anka-ventures/expert-atum/bot-api without Node built-ins.
    `import { register, builtinModules } from "node:module";
    const guard = "const builtins = new Set(" + JSON.stringify(builtinModules) + ");" +
      "export function resolve(id, context, next) {" +
      "if (id.startsWith('node:') || builtins.has(id)) throw Error('Node-only SDK import: ' + id);" +
      "return next(id, context); }";
    register("data:text/javascript," + encodeURIComponent(guard), import.meta.url);
    const { createAtumBotClient, readAtumStartParam } = await import("@anka-ventures/expert-atum/bot-api");
    const client = createAtumBotClient({ token: "release_check_token" });
    if (typeof createAtumBotClient !== "function" || typeof client.redeemLaunch !== "function" ||
      typeof client.authorizeLaunch !== "function" || readAtumStartParam("#atum_start_param=sample") !== "sample")
      process.exit(1);
    const actions = await import("@anka-ventures/expert-atum/actions");
    const panel = await import("@anka-ventures/expert-atum/panel-context");
    const { readAtumPanelContext, toAtumReplyMarkup } = await import("@anka-ventures/expert-atum/bot-api");
    if (toAtumReplyMarkup !== actions.toAtumReplyMarkup || panel.publishAtumPanelContext({}) !== false) process.exit(1);
    const code = "0123456789ABCDEF";
    const markup = toAtumReplyMarkup([{ id: "c", kind: "confirm", label: "x", code, commerce: false }], { commerceFree: true });
    if (actions.readAtumActionReply(markup.inline_keyboard[0][0].atum_reply.text)?.code !== code) process.exit(1);
    const read = (context) => JSON.stringify(readAtumPanelContext({ update_id: 4812, message: {
      message_id: 977, date: 1766391000, text: "how about this?",
      chat: { id: 88123456789, type: "private", first_name: "Minh" },
      from: { id: 88123456789, is_bot: false, first_name: "Minh" },
      atum_panel_context: context,
    } }));
    const context = { surface: "panel", route_id: "market", path: "/atum/market/FPT",
      entity: { kind: "ticker", id: "FPT", label: "FPT" } };
    if (read(context) !== '{"surface":"panel","routeId":"market","path":"/atum/market/FPT","entity":{"kind":"ticker","id":"FPT","label":"FPT"}}' ||
      read({ ...context, path: "/a?b" }) !== "null") process.exit(1);`,
  ], full);
  checkReactRendering(full, "19.3.1");
  const browserEntries = [
    "@anka-ventures/expert-atum/bot-api",
    "@anka-ventures/expert-atum/actions",
    "@anka-ventures/expert-atum/panel-context",
    "@anka-ventures/expert-react",
  ];
  await checkBrowserBundle(full, browserEntries);
  await checkBrowserBundle(reactOnly, ["@anka-ventures/expert-react"]);
  run("node", [
    "--input-type=module", "-e",
    `const [wh, launch, lc, cl, ph, payos, con, aid, aidLc] = await Promise.all([
      import("@anka-ventures/expert-atum/bot-webhook"),
      import("@anka-ventures/expert-atum/launch"),
      import("@anka-ventures/expert-atum/lifecycle"),
      import("@anka-ventures/expert-atum/claims"),
      import("@anka-ventures/expert-atum/panel-html"),
      import("@anka-ventures/expert-commerce/payos"),
      import("@anka-ventures/expert-console"),
      import("@anka-ventures/expert-atum-id"),
      import("@anka-ventures/expert-atum-id/lifecycle"),
    ]);
    if (
      typeof wh.createAtumTextWebhook !== "function" ||
      typeof launch.verifyPanelLaunchEnvelope !== "function" ||
      typeof launch.redeemAndAuthorizePanelLaunch !== "function" ||
      typeof lc.verifyLifecycleV2Envelope !== "function" ||
      typeof cl.issueAccountClaim !== "function" ||
      typeof ph.buildPanelCsp !== "function" ||
      typeof payos.verifyPayosWebhookSignature !== "function" ||
      typeof con.computePnlReport !== "function" ||
      typeof aid.createAtumIdClient !== "function" ||
      typeof aid.generateClientKeyPair !== "function" ||
      aidLc.createAtumLifecycleHandler !== lc.createAtumLifecycleHandler
    ) process.exit(1);`,
  ], full);
  const installedZod = JSON.parse(
    readFileSync(join(full, "node_modules", "zod", "package.json"), "utf8"),
  ).version;
  const zodParts = installedZod.split(/[.-]/).slice(0, 3).map(Number);
  const zodOk = zodParts[0] === minimumZod[0] && (zodParts[1] > minimumZod[1] ||
    (zodParts[1] === minimumZod[1] && zodParts[2] >= minimumZod[2]));
  if (!zodOk) {
    throw new Error(`Unsafe or unexpected Zod version: ${installedZod}`);
  }

  if (releaseDirectory) {
    mkdirSync(releaseDirectory);
    const artifacts = {
      runtime, commerce, console: consolePkg, workflows, react, consent, memory,
      atum: adapter, "atum-id": atumId, "atum-devkit": devkit,
    };
    const checksums = releasePackages.map((workspace) => artifacts[workspace])
      .map(({ path, sha256 }) => {
        const filename = basename(path);
        copyFileSync(path, join(releaseDirectory, filename));
        return `${sha256}  ${filename}`;
      });
    writeFileSync(join(releaseDirectory, "SHA256SUMS"), `${checksums.join("\n")}\n`);
  }

  process.stdout.write(`${JSON.stringify({
    runtime: { sha256: runtime.sha256, files: runtime.files.length },
    adapter: { sha256: adapter.sha256, files: adapter.files.length },
    atumId: { sha256: atumId.sha256, files: atumId.files.length },
    consent: { sha256: consent.sha256, files: consent.files.length },
    memory: { sha256: memory.sha256, files: memory.files.length },
    commerce: { sha256: commerce.sha256, files: commerce.files.length },
    console: { sha256: consolePkg.sha256, files: consolePkg.files.length },
    workflows: { sha256: workflows.sha256, files: workflows.files.length },
    telegram: { sha256: telegram.sha256, files: telegram.files.length },
    zalo: { sha256: zalo.sha256, files: zalo.files.length },
    react: { sha256: react.sha256, files: react.files.length },
    devkit: { sha256: devkit.sha256, files: devkit.files.length },
    protocol: { spec: protocolSpec, zod: installedZod },
    coreAtumFree: true,
    consentAtumFree: true,
    react18RuntimeFree: true,
    react18AtumFree: true,
    reactServerRendered: ["18.3.1", "19.3.1"],
    browserBundled: browserEntries,
  }, null, 2)}\n`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

