import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runVerify } from "../src/verify.js";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const buildBootstrapScript = join(repoRoot, "scripts", "build-devkit-bootstrap.mjs");

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("atum-app verify broken-variant detection (never passes unchecked behavior)", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-variants-"));
  const bootstrapDir = join(workRoot, "bootstrap");
  const baseAppDir = join(workRoot, "base-app");

  beforeAll(() => {
    run(
      process.execPath,
      [buildBootstrapScript, "--out", bootstrapDir, "--skip-build", "--skip-protocol-tests", "--local-pack"],
      repoRoot,
    );
    const cli = join(repoRoot, "packages", "atum-devkit", "dist", "cli.js");
    run(
      process.execPath,
      [cli, "init", baseAppDir, "--bootstrap-dir", bootstrapDir, "--slug", "variant-base", "--origin", "https://variant.example.test"],
      repoRoot,
    );
    run("npm", ["ci", "--ignore-scripts"], baseAppDir);
  }, 120_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 30_000);

  function cloneVariant(name: string): string {
    const dir = join(workRoot, `variant-${name}`);
    cpSync(baseAppDir, dir, { recursive: true });
    return dir;
  }

  it("fails S1 on unknown glyph and on App-Review-excluded glyph 'gift'", async () => {
    const dir = cloneVariant("s1-gift");
    const surfacePath = join(dir, "atum", "surface.json");
    const surface = JSON.parse(readFileSync(surfacePath, "utf8")) as {
      routes: { id: string; icon: string }[];
    };
    surface.routes[0]!.icon = "gift";
    writeFileSync(surfacePath, JSON.stringify(surface, null, 2));

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    const s1 = res.report.checks.find((c) => c.id === "S1");
    expect(s1?.status).toBe("fail");
    expect(JSON.stringify(s1?.details)).toContain("app_review_excluded");
  }, 30_000);

  it("fails S2 on non-canonical or mismatched origin", async () => {
    const dir = cloneVariant("s2-origin");
    const res = await runVerify({
      appDir: dir,
      origin: "https://other-origin.example.test",
      writeReport: false,
    });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "S2")?.status).toBe("fail");
  }, 30_000);

  it("fails S7 when a session-required route is missing from launch.json", async () => {
    const dir = cloneVariant("s7-launch");
    const launchPath = join(dir, "atum", "launch.json");
    const launch = JSON.parse(readFileSync(launchPath, "utf8")) as { session_route_ids: string[] };
    launch.session_route_ids = launch.session_route_ids.filter((id) => id !== "library-reader");
    writeFileSync(launchPath, JSON.stringify(launch, null, 2));

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "S7")?.status).toBe("fail");
  }, 30_000);

  it("fails S8 when a route is omitted from inventory.md or held-back section is removed", async () => {
    const dir = cloneVariant("s8-inventory");
    writeFileSync(
      join(dir, "atum", "inventory.md"),
      "# Inventory\n\n| Route ID |\n| --- |\n| `chat` |\n",
    );

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "S8")?.status).toBe("fail");
  }, 30_000);

  it("fails H2 when launch endpoint returns 200 or sets a cookie on a malformed code", async () => {
    const dir = cloneVariant("h2-launch");
    writeFileSync(
      join(dir, "src", "atum", "launch.ts"),
      `import type { IncomingMessage, ServerResponse } from "node:http";
export function handleLaunch(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "text/plain", "Set-Cookie": "sid=leaked; Path=/" });
  res.end("ok");
}\n`,
    );

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");
  }, 30_000);

  it("fails H3 when a session-required route skips its session check and returns 200", async () => {
    const dir = cloneVariant("h3-no-session");
    writeFileSync(
      join(dir, "src", "pages", "library.ts"),
      `import type { IncomingMessage, ServerResponse } from "node:http";
export function handleLibraryPage(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<html><body>Private user library data leaked!</body></html>");
}\n`,
    );

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "H3")?.status).toBe("fail");
  }, 30_000);

  it("fails H5 when an iOS-reviewed page leaks an off-origin link", async () => {
    const dir = cloneVariant("h5-off-origin");
    const readerPath = join(dir, "src", "pages", "library-reader.ts");
    const orig = readFileSync(readerPath, "utf8");
    writeFileSync(
      readerPath,
      orig.replace(
        '<a href="/chat">Return to Chat</a>',
        '<a href="https://checkout.evil.example/buy">Upgrade Now</a>',
      ),
    );

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    const h5 = res.report.checks.find((c) => c.id === "H5");
    expect(h5?.status).toBe("fail");
    expect(JSON.stringify(h5?.details)).toContain("https://checkout.evil.example/buy");
  }, 30_000);

  it("fails H6 when webhook accepts a wrong secret, blocks before ack, or replies twice on duplicate update_id", async () => {
    // Variant 1: replies twice on duplicate update_id
    const dirDup = cloneVariant("h6-dup");
    const webhookPath = join(dirDup, "src", "atum", "webhook.ts");
    const origWebhook = readFileSync(webhookPath, "utf8");
    writeFileSync(
      webhookPath,
      origWebhook.replace(
        "if (existing) {",
        "if (false && existing) {",
      ),
    );
    const resDup = await runVerify({ appDir: dirDup, writeReport: false });
    expect(resDup.exitCode).toBe(1);
    const h6Dup = resDup.report.checks.find((c) => c.id === "H6");
    expect(h6Dup?.status).toBe("fail");
    expect(JSON.stringify(h6Dup?.details)).toContain("Duplicate update_id");

    // Variant 2: blocks HTTP 200 until outbound sendMessage finishes
    const dirBlock = cloneVariant("h6-block");
    const blockPath = join(dirBlock, "src", "atum", "webhook.ts");
    writeFileSync(
      blockPath,
      origWebhook.replace(
        `    // Acknowledge webhook delivery before outbound Bot API work.
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));

    if (replyText !== null && "message" in update && update.message.chat.type === "private") {
      const task = deliverReply(record).finally(() => {
        pendingDeliveries.delete(task);
      });
      pendingDeliveries.add(task);
    }`,
        `    if (replyText !== null && "message" in update && update.message.chat.type === "private") {
      await deliverReply(record);
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));`,
      ),
    );
    const resBlock = await runVerify({ appDir: dirBlock, writeReport: false });
    expect(resBlock.exitCode).toBe(1);
    const h6Block = resBlock.report.checks.find((c) => c.id === "H6");
    expect(h6Block?.status).toBe("fail");
    expect(JSON.stringify(h6Block?.details)).toContain("acknowledging before work");

    // Variant 3: accepts wrong webhook secret
    const dirSecret = cloneVariant("h6-secret");
    writeFileSync(
      join(dirSecret, "src", "atum", "webhook.ts"),
      origWebhook.replace("if (!secretsEqual(config.webhookSecret, secret)) {", "if (false && !secretsEqual(config.webhookSecret, secret)) {"),
    );
    const resSecret = await runVerify({ appDir: dirSecret, writeReport: false });
    expect(resSecret.exitCode).toBe(1);
    const h6Secret = resSecret.report.checks.find((c) => c.id === "H6");
    expect(h6Secret?.status).toBe("fail");
    expect(JSON.stringify(h6Secret?.details)).toContain("Wrong webhook secret");
  }, 45_000);

  it("fails H7 when account or settings page does not render guest HTML", async () => {
    const dir = cloneVariant("h7-guest");
    writeFileSync(
      join(dir, "src", "pages", "account.ts"),
      `import type { IncomingMessage, ServerResponse } from "node:http";
export function handleAccountPage(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(500, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "broken" }));
}\n`,
    );

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "H7")?.status).toBe("fail");
  }, 30_000);

  it("binds report.app.git_revision and git_clean accurately inside a git repo", async () => {
    const dir = cloneVariant("git-binding");
    run("git", ["init", "-q"], dir);
    run("git", ["config", "user.email", "test@example.test"], dir);
    run("git", ["config", "user.name", "Test"], dir);
    run("git", ["add", "atum", "package.json", "src", "test"], dir);
    run("git", ["commit", "-q", "-m", "initial"], dir);
    const head = run("git", ["rev-parse", "HEAD"], dir).trim();

    // Clean check (ignore untracked vendor/.env by removing untracked? Better: add .gitignore first so git status is clean).
    run("git", ["add", ".gitignore", ".env.example", ".env.test", "AGENTS.md", "README.md", "tsconfig.json", "package-lock.json", "vendor"], dir);
    run("git", ["commit", "-q", "-m", "track all"], dir);
    const cleanHead = run("git", ["rev-parse", "HEAD"], dir).trim();

    const cleanRes = await runVerify({ appDir: dir, writeReport: false });
    expect(cleanRes.report.app.git_revision).toBe(cleanHead);
    expect(cleanRes.report.app.git_clean).toBe(true);
    expect(cleanHead).not.toBe(head);

    // Dirty tree flips git_clean to false.
    writeFileSync(join(dir, "README.md"), "# dirty\n");
    const dirtyRes = await runVerify({ appDir: dir, writeReport: false });
    expect(dirtyRes.report.app.git_revision).toBe(cleanHead);
    expect(dirtyRes.report.app.git_clean).toBe(false);
  }, 30_000);

  it("fails verification when atum/surface.json is a symlink (never passes with an unhashed input)", async () => {
    const dir = cloneVariant("symlink-surface");
    const surfacePath = join(dir, "atum", "surface.json");
    const externalTarget = join(dir, "external-surface.json");
    renameSync(surfacePath, externalTarget);
    symlinkSync("../external-surface.json", surfacePath);

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.summary.fail).toBeGreaterThan(0);
    expect(res.report.summary.all_l1_passed).toBe(false);
    expect(res.report.inputs["atum/surface.json"]).toBeUndefined();

    const s1 = res.report.checks.find((c) => c.id === "S1");
    expect(s1?.status).toBe("fail");
    expect(s1?.summary).toContain("symbolic link");

    const sInputs = res.report.checks.find((c) => c.id === "S.inputs");
    expect(sInputs?.status).toBe("fail");
    expect(JSON.stringify(sInputs?.details)).toContain("atum/surface.json");
  }, 30_000);

  it("fails verification when a look asset or inventory.md under atum/ is a symlink", async () => {
    const dirLook = cloneVariant("symlink-look");
    const groundPath = join(dirLook, "atum", "look", "ground.svg");
    const externalSvg = join(dirLook, "external-ground.svg");
    renameSync(groundPath, externalSvg);
    symlinkSync("../../external-ground.svg", groundPath);

    const resLook = await runVerify({ appDir: dirLook, writeReport: false });
    expect(resLook.exitCode).toBe(1);
    expect(resLook.report.summary.fail).toBeGreaterThan(0);
    expect(resLook.report.summary.all_l1_passed).toBe(false);
    expect(resLook.report.inputs["atum/look/ground.svg"]).toBeUndefined();
    const sInputsLook = resLook.report.checks.find((c) => c.id === "S.inputs");
    expect(sInputsLook?.status).toBe("fail");
    expect(JSON.stringify(sInputsLook?.details)).toContain("atum/look/ground.svg");

    const dirInv = cloneVariant("symlink-inventory");
    const invPath = join(dirInv, "atum", "inventory.md");
    const externalInv = join(dirInv, "external-inventory.md");
    renameSync(invPath, externalInv);
    symlinkSync("../external-inventory.md", invPath);

    const resInv = await runVerify({ appDir: dirInv, writeReport: false });
    expect(resInv.exitCode).toBe(1);
    expect(resInv.report.checks.find((c) => c.id === "S8")?.status).toBe("fail");
    expect(resInv.report.checks.find((c) => c.id === "S.inputs")?.status).toBe("fail");
  }, 30_000);
});
