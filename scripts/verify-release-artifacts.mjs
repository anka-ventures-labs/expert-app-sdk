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

import {
  CONTRACT_PACKAGES,
  candidateArchive,
  contractSpec,
  verifyInstalledArchive,
} from "./contract-candidates.mjs";

const root = resolve(import.meta.dirname, "..");
// The public Atum contracts, from npm by default. Before one is published, or
// to test an Atum candidate, point its variable at a packed archive:
// EXPERT_SDK_PROTOCOL_SPEC=file:/path.tgz (specialist-protocol) and
// EXPERT_SDK_APP_PROTOCOL_SPEC=file:/path.tgz (app-protocol).
const contracts = CONTRACT_PACKAGES.map((contract) => {
  const spec = contractSpec(contract);
  const archive = candidateArchive(spec);
  return {
    ...contract,
    spec,
    archive,
    dependency: archive ? `file:${archive}` : spec.slice(contract.name.length + 1),
  };
});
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

try {
  if (existsSync(join(root, "vendor"))) {
    throw new Error("vendor/ must not exist in the public tree");
  }

  const runtime = pack("packages/runtime");
  const adapter = pack("packages/atum");
  const consent = pack("packages/consent");
  const memory = pack("packages/memory");
  const commerce = pack("packages/commerce");
  const workflows = pack("packages/workflows");
  const telegram = pack("packages/telegram");
  const zalo = pack("packages/zalo");
  const react = pack("packages/react");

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
    "const m=await import('@anka-ventures/expert-runtime');if(typeof m.createExpertRuntime!=='function'||typeof m.defineSkill!=='function')process.exit(1)",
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
    },
  });
  if (existsSync(join(reactOnly, "node_modules", "@anka-ventures", "expert-runtime"))) {
    throw new Error("React-only installation unexpectedly contains the runtime");
  }
  run("node", [
    "--input-type=module",
    "-e",
    "const m=await import('@anka-ventures/expert-react');if(typeof m.ExpertChat!=='function'||typeof m.createExpertChatController!=='function')process.exit(1)",
  ], reactOnly);

  const full = installConsumer("full", {
    name: "expert-atum-release-check",
    private: true,
    type: "module",
    dependencies: {
      "@anka-ventures/expert-runtime": `file:${runtime.path}`,
      "@anka-ventures/expert-atum": `file:${adapter.path}`,
      "@anka-ventures/expert-consent": `file:${consent.path}`,
      "@anka-ventures/expert-memory": `file:${memory.path}`,
      "@anka-ventures/expert-commerce": `file:${commerce.path}`,
      "@anka-ventures/expert-workflows": `file:${workflows.path}`,
      "@anka-ventures/expert-telegram": `file:${telegram.path}`,
      "@anka-ventures/expert-zalo": `file:${zalo.path}`,
      "@anka-ventures/expert-react": `file:${react.path}`,
      ...Object.fromEntries(contracts.map(({ name, dependency }) => [name, dependency])),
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
    `const { createAtumBotClient, readAtumStartParam } = await import("@anka-ventures/expert-atum/bot-api");
    if (typeof createAtumBotClient !== "function" || readAtumStartParam("#atum_start_param=sample") !== "sample")
      process.exit(1);`,
  ], full);
  // A candidate archive must be what the consumer actually installed.
  const candidates = contracts.filter(({ archive }) => archive).map(({ name, archive }) =>
    verifyInstalledArchive(archive, join(full, "node_modules", name), name));
  // Replay the contract's behavioural vectors through the packed client.
  for (const script of ["bot-api-vectors.mjs", "packed-bot-api-check.mjs"]) {
    copyFileSync(join(root, "scripts", script), join(full, script));
  }
  const botApi = JSON.parse(run("node", ["packed-bot-api-check.mjs"], full));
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
    const checksums = [runtime, commerce, workflows, telegram, zalo, react, consent, memory, adapter]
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
    consent: { sha256: consent.sha256, files: consent.files.length },
    memory: { sha256: memory.sha256, files: memory.files.length },
    commerce: { sha256: commerce.sha256, files: commerce.files.length },
    workflows: { sha256: workflows.sha256, files: workflows.files.length },
    telegram: { sha256: telegram.sha256, files: telegram.files.length },
    zalo: { sha256: zalo.sha256, files: zalo.files.length },
    react: { sha256: react.sha256, files: react.files.length },
    protocol: {
      specs: Object.fromEntries(contracts.map(({ name, spec }) => [name, spec])),
      candidates,
      zod: installedZod,
    },
    botApi,
    coreAtumFree: true,
    consentAtumFree: true,
    react18RuntimeFree: true,
  }, null, 2)}\n`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

