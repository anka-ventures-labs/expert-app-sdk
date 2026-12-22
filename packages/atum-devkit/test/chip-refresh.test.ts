import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAtumBotClient, readAtumActionReply, toAtumReplyMarkup } from "@anka-ventures/expert-atum/bot-api";
import { createAtumTextWebhook, type AtumPrivateText } from "@anka-ventures/expert-atum/bot-webhook";
import {
  OUTBOUND_MESSAGING_METHODS,
  OUTBOUND_REPLY_METHODS,
  startMockAtumPlatform,
  type MockAtumPlatform,
} from "../src/mock-atum.js";
import { runInit } from "../src/init.js";
import { resolveAppProtocol } from "../src/protocol.js";
import { REQUIRED_L2_PASS_CHECK_IDS, requiredL2PassCheckIds } from "../src/report.js";
import { formatVerifySummary, runVerify } from "../src/verify.js";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const buildBootstrapScript = join(repoRoot, "scripts", "build-devkit-bootstrap.mjs");
const botToken = "atum_SYNTHETICTEST_0000000000000000000000000000000000000000000";
const webhookUrl = "https://chiprefresh.example.test/atum/webhook";
const chip = { id: "continue", text: "Continue", atum_reply: {} };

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

/** The real adapter client, pointed at the mock instead of production. */
function clientFor(mock: MockAtumPlatform) {
  return createAtumBotClient({
    token: botToken,
    fetch: (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`${mock.origin}${url.pathname}`, init);
    },
  });
}

async function raw(
  mock: MockAtumPlatform,
  method: string,
  body: unknown,
): Promise<{ status: number; json: { ok: boolean; result?: unknown; description?: string; parameters?: unknown } }> {
  const res = await fetch(`${mock.origin}/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as never };
}

describe("chip_refresh: mock platform, H9 and the starter", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "atum-devkit-chip-refresh-"));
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
      [cli, "init", baseAppDir, "--bootstrap-dir", bootstrapDir, "--slug", "chiprefresh", "--origin", "https://chiprefresh.example.test"],
      repoRoot,
    );
    run("npm", ["ci", "--ignore-scripts"], baseAppDir);
  }, 300_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 120_000);

  /** A copy of the starter with the subscription switched on, plus optional source edits. Removed after use. */
  async function withSubscribedVariant<T>(
    name: string,
    edits: readonly { file: string; target: string; replacement: string }[],
    use: (dir: string) => Promise<T>,
  ): Promise<T> {
    const dir = join(workRoot, `variant-${name}`);
    cpSync(baseAppDir, dir, { recursive: true });
    try {
      const envPath = join(dir, ".env.test");
      const envText = readFileSync(envPath, "utf8");
      expect(envText).toContain("ATUM_CHIP_REFRESH_ENABLED=\n");
      writeFileSync(envPath, envText.replace("ATUM_CHIP_REFRESH_ENABLED=\n", "ATUM_CHIP_REFRESH_ENABLED=1\n"), "utf8");
      for (const edit of edits) {
        const filePath = join(dir, edit.file);
        const original = readFileSync(filePath, "utf8");
        if (!original.includes(edit.target)) {
          throw new Error(`Target snippet not found in ${filePath}: ${edit.target}`);
        }
        writeFileSync(filePath, original.replaceAll(edit.target, edit.replacement), "utf8");
      }
      return await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("mock registers the webhook, advertises chip_refresh only when subscribed, and keeps real chip revisions", async () => {
    const protocol = resolveAppProtocol(baseAppDir);
    const mock = await startMockAtumPlatform({ protocol, botToken });
    try {
      const bot = clientFor(mock);
      expect(mock.webhookRegistration).toBeNull();
      expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips"] });

      expect(
        await bot.setWebhook(webhookUrl, {
          secretToken: "whsec_chip_refresh_test_0001",
          allowedUpdates: ["chip_refresh", "message"],
          maxConnections: 3,
        }),
      ).toEqual({ status: "accepted", value: { allowedUpdates: ["message", "chip_refresh"] } });
      expect(mock.webhookRegistration).toEqual({
        url: webhookUrl,
        secretToken: "whsec_chip_refresh_test_0001",
        allowedUpdates: ["message", "chip_refresh"],
        maxConnections: 3,
      });
      expect(await bot.getCapabilities()).toEqual({
        status: "accepted",
        value: ["rich", "chat_chips", "chip_refresh"],
      });
      const info = await raw(mock, "getWebhookInfo", {});
      protocol.api.BotApiMethodResponseSchemas.getWebhookInfo!.parse(info.json);
      expect(info.json.result).toMatchObject({ url: webhookUrl, allowed_updates: ["message", "chip_refresh"], max_connections: 3 });

      // deleteWebhook resets the subscription to messages only.
      expect((await raw(mock, "deleteWebhook", {})).json).toEqual({ ok: true, result: true });
      expect(mock.webhookRegistration).toBeNull();
      expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips"] });
      expect((await raw(mock, "getWebhookInfo", {})).json.result).toMatchObject({ url: "", allowed_updates: ["message"] });
      expect(await mock.refreshChips(32, "never_set", { force: true })).toEqual({ sent: false, skipped: "not_subscribed" });

      // setChatChips keeps a real revision and tolerates a missing expected_revision.
      expect((await raw(mock, "setChatChips", { chat_id: 32, chips: [chip] })).json.result).toEqual({ revision: 1, unchanged: false });
      expect((await raw(mock, "setChatChips", { chat_id: 32, chips: [chip], expected_revision: 1 })).json.result)
        .toEqual({ revision: 1, unchanged: true });
      const mismatch = await raw(mock, "setChatChips", { chat_id: 32, chips: [], expected_revision: 0 });
      expect(mismatch.status).toBe(409);
      expect(mismatch.json).toMatchObject({ description: "Conflict: revision_mismatch", parameters: { current_revision: 1 } });
      expect((await raw(mock, "setChatChips", { chat_id: 32, chips: [], expected_revision: 1 })).json.result)
        .toEqual({ revision: 2, unchanged: false });
      expect(mock.getChatChips(32)).toEqual({ revision: 2, chips: [] });
      expect(mock.getChatChips(33)).toEqual({ revision: 0, chips: [] });

      // A method the mock does not implement still answers 501.
      expect((await raw(mock, "getMe", {})).status).toBe(501);

      // setChatChips is a reply method but not a message.
      expect(OUTBOUND_REPLY_METHODS.has("setChatChips")).toBe(true);
      expect(OUTBOUND_MESSAGING_METHODS.has("setChatChips")).toBe(false);
      expect([...OUTBOUND_MESSAGING_METHODS].sort()).toEqual(
        [...OUTBOUND_REPLY_METHODS].filter((m) => m !== "setChatChips").sort(),
      );
    } finally {
      await mock.close();
    }
  });

  it("mock delivers a text with its panel context, and an action button comes back as the person's reply", async () => {
    const protocol = resolveAppProtocol(baseAppDir);
    const mock = await startMockAtumPlatform({ protocol, botToken, panelContextAvailable: true });
    try {
      const bot = clientFor(mock);
      const secretToken = "whsec_chip_refresh_test_0001";
      expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips", "panel_context"] });
      await expect(mock.sendText(32, "hello")).rejects.toThrow("no webhook registered");
      await bot.setWebhook(webhookUrl, { secretToken, allowedUpdates: ["message"] });

      const admitted: AtumPrivateText[] = [];
      const route = createAtumTextWebhook({ secret: secretToken, admit: async (text) => { admitted.push(text); } });
      const deliver = async (update: Record<string, unknown>, registration: { url: string; secretToken: string }) =>
        (await route(new Request(registration.url, {
          method: "POST",
          headers: { "x-telegram-bot-api-secret-token": registration.secretToken },
          body: JSON.stringify(update),
        }))).status;

      const context = { surface: "panel", route_id: "market", path: "/atum/market/FPT", entity: { kind: "ticker", id: "FPT" } };
      expect((await mock.sendText(32, "how about this?", { panelContext: context, deliver })).status).toBe(204);
      // An app must take the message and ignore a context that breaks the contract.
      expect((await mock.sendText(32, "and this?", { panelContext: { ...context, path: "/a?b" }, deliver })).status).toBe(204);
      expect((await mock.sendText(32, "plain", { deliver })).status).toBe(204);
      expect(admitted.map(({ text, panelContext }) => [text, panelContext])).toEqual([
        ["how about this?", { surface: "panel", routeId: "market", path: "/atum/market/FPT", entity: { kind: "ticker", id: "FPT" } }],
        ["and this?", undefined],
        ["plain", undefined],
      ]);

      const code = "0123456789ABCDEF";
      const markup = toAtumReplyMarkup(
        (["confirm", "cancel"] as const).map((kind) => ({ id: kind, kind, label: kind, code, commerce: false })),
        { commerceFree: true },
      );
      if (!markup) throw new Error("No buttons");
      expect(await bot.sendMessage(32, { text: "Delete the note?", reply_markup: markup }, "action:1")).toMatchObject({ status: "accepted" });
      await expect(mock.pressReply(33, "Xác nhận", { deliver })).rejects.toThrow("no reply button");
      expect((await mock.pressReply(32, "Xác nhận", { deliver })).status).toBe(204);
      expect((await mock.pressReply(32, "Hủy", { deliver })).status).toBe(204);
      expect(admitted.slice(3).map(({ text }) => readAtumActionReply(text))).toEqual([
        { decision: "confirm", code },
        { decision: "cancel", code },
      ]);
    } finally {
      await mock.close();
    }
  });

  it("mock orders binding reports and fences a chat after any hint that is not answered 2xx", async () => {
    const protocol = resolveAppProtocol(baseAppDir);
    const mock = await startMockAtumPlatform({ protocol, botToken });
    try {
      const bot = clientFor(mock);
      await bot.setWebhook(webhookUrl, { secretToken: "whsec_chip_refresh_test_0001", allowedUpdates: ["message", "chip_refresh"] });
      const report = (state: "linked" | "unlinked", reportId: string, reportSeq: number) =>
        bot.reportBinding({ userId: 77, state, reportId, reportSeq });
      const answers = (status: number | null) => ({ deliver: async () => status });

      // No report yet: the platform holds no confirmed link and sends nothing.
      expect(await mock.refreshChips(77, "never_set", answers(200))).toEqual({ sent: false, skipped: "not_linked" });

      expect(await report("linked", "report-aaaaaaaaaaaa", 10)).toEqual({
        status: "accepted",
        value: { applied: true, stale: false, duplicate: false, bindingRevision: 1, linked: true, linkConfirmed: true },
      });
      expect(await report("linked", "report-aaaaaaaaaaaa", 10)).toMatchObject({ value: { duplicate: true, applied: false } });
      expect(await report("unlinked", "report-bbbbbbbbbbbb", 10)).toEqual({ status: "conflict" });
      expect(await report("unlinked", "report-cccccccccccc", 9)).toMatchObject({
        value: { stale: true, applied: false, linked: true, linkConfirmed: true, bindingRevision: 1 },
      });
      const conflictCall = mock.calls.find((c) => c.method === "reportBinding" && c.status === 409)!;
      expect(conflictCall.responseBody).toEqual({ ok: false, error_code: 409, description: "Conflict: report_seq_conflict" });

      // A 2xx leaves the chat open; any other answer, or none, fences it.
      const delivered = await mock.refreshChips(77, "never_set", answers(204));
      expect(delivered).toMatchObject({ sent: true, status: 204, fenced: false });
      protocol.api.BotApiUpdateSchema.parse((delivered as { update: unknown }).update);
      expect(await mock.refreshChips(77, "never_set", answers(503))).toMatchObject({ sent: true, status: 503, fenced: true });
      expect(await mock.refreshChips(77, "never_set", answers(200))).toEqual({ sent: false, skipped: "fenced" });

      // Stale and duplicate reports never lift the fence; neither does an unlink.
      await report("linked", "report-dddddddddddd", 5);
      await report("linked", "report-aaaaaaaaaaaa", 10);
      expect(await mock.refreshChips(77, "never_set", answers(200))).toEqual({ sent: false, skipped: "fenced" });
      expect(await report("unlinked", "report-eeeeeeeeeeee", 11)).toMatchObject({
        value: { applied: true, linked: false, linkConfirmed: false, bindingRevision: 2 },
      });
      expect(await mock.refreshChips(77, "never_set", answers(200))).toEqual({ sent: false, skipped: "not_linked" });

      // A newer applied `linked` report does.
      expect(await report("linked", "report-ffffffffffff", 12)).toMatchObject({
        value: { applied: true, linked: true, linkConfirmed: true, bindingRevision: 3 },
      });
      expect(await mock.refreshChips(77, "never_set", answers(200))).toMatchObject({ sent: true, fenced: false });

      // An uncertain delivery (no answer) fences too, and a re-report of the same link lifts it.
      expect(
        await mock.refreshChips(77, "never_set", { deliver: async () => { throw new Error("socket hang up"); } }),
      ).toMatchObject({ sent: true, status: null, fenced: true });
      expect(await report("linked", "report-gggggggggggg", 13)).toMatchObject({ value: { applied: true, bindingRevision: 3 } });
      expect(await mock.refreshChips(77, "never_set", answers(200))).toMatchObject({ sent: true, fenced: false });
      expect(mock.getBindingReport(77)).toMatchObject({ lastReportSeq: 13, linked: true, linkConfirmed: true });

      // never_set travels with revision 0 only.
      await expect(mock.refreshChips(77, "expired", answers(200))).rejects.toThrow(/never_set travels with revision 0/u);
      await raw(mock, "setChatChips", { chat_id: 77, chips: [chip], expected_revision: 0 });
      expect(await mock.refreshChips(77, "expired", answers(200))).toMatchObject({
        sent: true,
        update: { chip_refresh: { reason: "expired", revision: 1 } },
      });
      // A new link generation starts with no chips again.
      await report("unlinked", "report-hhhhhhhhhhhh", 14);
      await report("linked", "report-iiiiiiiiiiii", 15);
      expect(mock.getChatChips(77).revision).toBe(0);

      // `force` reaches a chat the platform would never hint, replays an update id, and leaves the fence alone.
      const forced = await mock.refreshChips(88, "never_set", { force: true, updateId: 4242, deliver: async () => 410 });
      expect(forced).toMatchObject({ sent: true, status: 410, fenced: false, update: { update_id: 4242 } });
    } finally {
      await mock.close();
    }
  });

  it("exercises the generated starter's link and refresh tests", () => {
    execFileSync(process.execPath, ["--test", "--test-name-pattern=chip_refresh", "test/atum.test.ts"], {
      cwd: baseAppDir, stdio: "inherit",
    });
  }, 30_000);

  it("keeps a later failed hint fenced when a superseded delivery completes", async () => {
    const mock = await startMockAtumPlatform({ protocol: resolveAppProtocol(baseAppDir), botToken });
    try {
      const bot = clientFor(mock);
      await bot.setWebhook(webhookUrl, { secretToken: "fixture", allowedUpdates: ["message", "chip_refresh"] });
      const link = (reportSeq: number) => bot.reportBinding({
        userId: 77, reportSeq, reportId: `link-report-0000${reportSeq}`, state: "linked",
      });
      await link(1);
      let accept!: (status: number) => void;
      const pending = new Promise<number>((resolve) => { accept = resolve; });
      const older = mock.refreshChips(77, "never_set", { deliver: () => pending });
      await link(2);
      expect(await mock.refreshChips(77, "never_set", { deliver: async () => 503 })).toMatchObject({ fenced: true });
      accept(200);
      await older;
      expect(await mock.refreshChips(77, "never_set", { deliver: async () => 200 })).toEqual({ sent: false, skipped: "fenced" });
    } finally {
      await mock.close();
    }
  });

  it("returns the binding and subscribed set attribution on a chip revision conflict", async () => {
    const mock = await startMockAtumPlatform({ protocol: resolveAppProtocol(baseAppDir), botToken });
    try {
      const bot = clientFor(mock);
      await bot.setWebhook(webhookUrl, { secretToken: "fixture", allowedUpdates: ["message", "chip_refresh"] });
      await bot.reportBinding({ userId: 77, reportSeq: 1, reportId: "link-report-00001", state: "linked" });
      await raw(mock, "setChatChips", { chat_id: 77, chips: [chip] });
      const publish = (binding: number) => bot.setChatChips(77, { chips: [], expected_revision: 0, expected_binding_revision: binding });
      expect(await publish(1)).toEqual({ status: "conflict", currentBindingRevision: 1, currentRevision: 1, currentRevisionSource: "set" });
      expect(await publish(0)).toEqual({ status: "conflict", currentBindingRevision: 1, currentRevision: 1 });
      expect(mock.calls.at(-1)?.responseBody).toMatchObject({ description: "Conflict: binding_revision_mismatch" });
      await raw(mock, "deleteWebhook", {});
      expect(await publish(1)).toEqual({ status: "conflict", currentBindingRevision: 1, currentRevision: 1 });
    } finally {
      await mock.close();
    }
  });

  it("a platform without chip_refresh refuses the subscription and the client registers once more without it", async () => {
    const protocol = resolveAppProtocol(baseAppDir);
    const mock = await startMockAtumPlatform({ protocol, botToken, chipRefreshAvailable: false });
    try {
      const bot = clientFor(mock);
      expect(
        await bot.setWebhook(webhookUrl, {
          secretToken: "whsec_chip_refresh_test_0001",
          allowedUpdates: ["message", "chip_dismiss", "chip_refresh"],
          maxConnections: 2,
        }),
      ).toEqual({ status: "accepted", value: { allowedUpdates: ["message", "chip_dismiss"] } });
      const attempts = mock.calls.filter((c) => c.method === "setWebhook");
      expect(attempts.map((c) => c.status)).toEqual([400, 200]);
      expect(attempts.every((c) => c.schemaValid)).toBe(true);
      expect(attempts[0]!.responseBody).toEqual({ ok: false, error_code: 400, description: "Bad Request: invalid parameters" });
      expect(attempts[1]!.body).toEqual({ ...(attempts[0]!.body as object), allowed_updates: ["message", "chip_dismiss"] });
      expect(mock.webhookRegistration).toMatchObject({ allowedUpdates: ["message", "chip_dismiss"], maxConnections: 2 });
      expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips"] });
      expect(await mock.refreshChips(77, "never_set", { force: true })).toEqual({ sent: false, skipped: "not_subscribed" });
    } finally {
      await mock.close();
    }
  });

  it("registry-mode init asks for the 0.4.0 protocol and the 0.5.0 adapter and ships the subscription switched off", () => {
    const dir = join(workRoot, "registry-init");
    const result = runInit({
      targetDir: dir,
      useRegistry: true,
      skipLock: true,
      slug: "chipregistry",
      origin: "https://chipregistry.example.test",
    });
    expect(result.protocolMode).toBe("registry");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    // A caret on 0.3.0 would exclude 0.4.0 and install a pair without chip_refresh.
    expect(pkg.dependencies["@atum-platform/app-protocol"]).toBe("^0.4.0");
    expect(pkg.dependencies["@anka-ventures/expert-atum"]).toBe("^0.5.0");
    expect(pkg.devDependencies["@anka-ventures/expert-atum-devkit"]).toBe("^0.5.0");
    expect(readFileSync(join(dir, ".env.test"), "utf8")).toContain("ATUM_CHIP_REFRESH_ENABLED=\n");
    expect(readFileSync(join(dir, ".env.example"), "utf8")).toContain("ATUM_CHIP_REFRESH_ENABLED=\n");
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves H9 out of the report for an unsubscribed starter and says so in the CLI summary", async () => {
    const res = await runVerify({ appDir: baseAppDir, writeReport: false });
    expect(res.exitCode).toBe(0);
    expect(res.report.level).toBe("L2");
    expect(res.checks.some((c) => c.id === "H9")).toBe(false);
    expect(res.report.checks.some((c) => c.id === "H9")).toBe(false);
    for (const id of REQUIRED_L2_PASS_CHECK_IDS) {
      expect(res.report.checks.find((c) => c.id === id)?.status, id).toBe("pass");
    }
    expect(formatVerifySummary(res.report, null)).toContain("H9 skipped: app does not subscribe to chip_refresh");
    expect(requiredL2PassCheckIds(false)).toEqual([...REQUIRED_L2_PASS_CHECK_IDS]);
    expect(requiredL2PassCheckIds(true)).toEqual([...REQUIRED_L2_PASS_CHECK_IDS, "H9"]);
  }, 300_000);

  it("runs H9 for a subscribed starter that really registers chip_refresh, and passes", async () => {
    await withSubscribedVariant("subscribed", [], async (dir) => {
      const res = await runVerify({ appDir: dir, writeReport: false });
      const h9 = res.checks.find((c) => c.id === "H9");
      expect(h9, "H9 must run when the app subscribes").toBeDefined();
      expect(h9!.status, h9!.summary).toBe("pass");
      expect(h9!.level).toBe("L2");
      // H9 exists only because the mock observed this registration from the running app.
      expect(h9!.details).toMatchObject({
        webhook_path: "/atum/webhook",
        allowed_updates: ["message", "chip_refresh"],
        not_exercised: ["lookup_failure_503"],
      });
      expect((h9!.details as { exercised: string[] }).exercised).toEqual([
        "never-linked chat answered 410",
        "reportBinding sequence strictly increased across link, unlink and relink",
        "linked chat answered 2xx within 5000 ms",
        "duplicate update_id harmless",
        "mixed and malformed hints answered 400",
      ]);
      expect(res.exitCode).toBe(0);
      expect(res.report.level).toBe("L2");
      expect(res.report.checks.find((c) => c.id === "H9")?.status).toBe("pass");
      for (const id of requiredL2PassCheckIds(true)) {
        expect(res.report.checks.find((c) => c.id === id)?.status, id).toBe("pass");
      }
      expectWireCheckIds(res.report.checks.map((c) => c.id));
      expect(formatVerifySummary(res.report, null)).not.toContain("H9 skipped");
    });
  }, 300_000);

  it.each([
    ["mixed", "if (!parsedUpdate.success) {", "if (!parsedUpdate.success) { writeJson(res, 200, { ok: true }); return;", /400/],
    ["repeat", "if (!firstDelivery) return;", "", /duplicate update_id/],
    ["stale-link", 'if (!binding || binding.state !== "linked") return null;', "if (!binding) return null;", /unlink/],
  ] as const)("H9 rejects a broken %s handler", async (name, target, replacement, expected) => {
    await withSubscribedVariant(name, [{ file: "src/atum/webhook.ts", target, replacement }], async (dir) => {
      const res = await runVerify({ appDir: dir, writeReport: false });
      const h9 = res.checks.find((check) => check.id === "H9");
      expect(h9?.status, h9?.summary).toBe("fail");
      expect(h9?.summary).toMatch(expected);
      expect(res.exitCode).toBe(1);
    });
  }, 300_000);

  it("cannot certify a subscriber with no lifecycle to exercise link ordering", async () => {
    const targetDir = join(workRoot, "chatonly");
    runInit({ targetDir, profile: "chat-only", bootstrapDir, slug: "chatonly", origin: "https://chatonly.example.test" });
    run("npm", ["ci", "--ignore-scripts"], targetDir);
    const server = join(targetDir, "src/server.ts");
    writeFileSync(server, readFileSync(server, "utf8")
      .replace("createWebhookRuntime(config)", "createWebhookRuntime(config, store)")
      .replace("handle.server.listen(", "await handle.webhook.registerWebhook(); handle.server.listen("));
    const env = join(targetDir, ".env.test");
    writeFileSync(env, readFileSync(env, "utf8") + "\nATUM_CHIP_REFRESH_ENABLED=1\n");
    const result = await runVerify({ appDir: targetDir, writeReport: false });
    expect(result.checks.find((c) => c.id === "H9")?.status).toBe("unavailable");
    expect(result.report.partial).toBe(true);
  }, 120_000);

  it("fails H9, and only H9, when a subscribed starter breaks one of the hint obligations", async () => {
    const cases = [
      {
        name: "acks-unlinked",
        edits: [{
          file: "src/atum/webhook.ts",
          target: 'writeJson(res, 410, { ok: false, error: "chat_not_linked" });',
          replacement: "writeJson(res, 200, { ok: true });",
        }],
        expected: /never-linked chat was answered HTTP 200: a 2xx states that the link was verified/u,
      },
      {
        name: "sends-message",
        edits: [{
          file: "src/atum/webhook.ts",
          target: "    await botClient.setChatChips(chatId, snapshot);",
          replacement:
            '    await botClient.setChatChips(chatId, snapshot);\n    await botClient.sendMessage(chatId, { text: "Your suggestions were refreshed." }, `refresh:${chatId}:${hint.revision}`);',
        }],
        expected: /app called sendMessage in response to chip_refresh/u,
      },
      {
        name: "empties-never-set",
        edits: [
          {
            file: "src/atum/webhook.ts",
            target: '    if (chips.length === 0 && hint.reason === "never_set") return;\n',
            replacement: "",
          },
          {
            file: "src/atum/webhook.ts",
            target: 'return [{ id: "continue", text: "Continue", lang: "en", atum_reply: { text: "Continue" } }];',
            replacement: "return [];",
          },
        ],
        expected: /published an empty chip list on never_set/u,
      },
      {
        name: "never-reports",
        edits: [{
          file: "src/atum/webhook.ts",
          target: "if (!store || !config.chipRefreshEnabled) return;",
          replacement: "if (store) return;",
        }],
        expected: /did not call reportBinding with state "linked"/u,
      },
    ] as const;

    for (const variant of cases) {
      await withSubscribedVariant(variant.name, variant.edits, async (dir) => {
        const res = await runVerify({ appDir: dir, writeReport: false });
        const h9 = res.checks.find((c) => c.id === "H9");
        expect(h9?.status, `${variant.name}: ${h9?.summary}`).toBe("fail");
        expect(h9!.summary, variant.name).toMatch(variant.expected);
        expect(res.exitCode, variant.name).toBe(1);
        expect(
          res.checks.filter((c) => c.status === "fail").map((c) => c.id),
          variant.name,
        ).toEqual(["H9"]);
      });
    }
  }, 900_000);
});

/** The submission profile accepts check ids shaped `S<n>` or `H<n>`, so H9 travels on the wire as-is. */
function expectWireCheckIds(ids: readonly string[]): void {
  for (const id of ids) expect(id).toMatch(/^[SH][1-9][0-9]?$/u);
}
