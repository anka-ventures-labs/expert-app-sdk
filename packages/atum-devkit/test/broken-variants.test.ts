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

describe("atum-app verify broken-variant detection (S2 full L2, §5.3 row 15)", () => {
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

  function replaceInFile(filePath: string, target: string, replacement: string): void {
    const orig = readFileSync(filePath, "utf8");
    if (!orig.includes(target)) {
      throw new Error(`Target snippet not found in ${filePath}: ${target}`);
    }
    writeFileSync(filePath, orig.replaceAll(target, replacement), "utf8");
  }

  it("passes full L2 cleanly on the unmodified starter template", async () => {
    const res = await runVerify({ appDir: baseAppDir, writeReport: false });
    expect(res.exitCode).toBe(0);
    expect(res.report.level).toBe("L2");
    expect(res.report.partial).toBe(false);
    expect(res.report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(res.report.checks.filter((c) => c.status === "unavailable")).toEqual([]);
    expect(res.report.checks.find((c) => c.id === "S11")?.status).toBe("platform_side");
  }, 45_000);

  it("fails S1/S3 on App-Review-excluded glyph 'gift'", async () => {
    const dir = cloneVariant("s1-gift");
    const surfacePath = join(dir, "atum", "surface.json");
    const surface = JSON.parse(readFileSync(surfacePath, "utf8")) as {
      panel_menu: { id: string; icon: string }[];
    };
    surface.panel_menu[0]!.icon = "gift";
    writeFileSync(surfacePath, JSON.stringify(surface, null, 2));

    const res = await runVerify({ appDir: dir, writeReport: false });
    expect(res.exitCode).toBe(1);
    expect(res.report.checks.find((c) => c.id === "S1")?.status).toBe("fail");
    expect(res.report.checks.find((c) => c.id === "S3")?.status).toBe("fail");
  }, 45_000);

  it("fails S2 on mismatched origin and S10 on operator-only keys (web_origin / audience)", async () => {
    const dirOrigin = cloneVariant("s2-origin");
    const resOrigin = await runVerify({
      appDir: dirOrigin,
      origin: "https://other-origin.example.test",
      writeReport: false,
    });
    expect(resOrigin.exitCode).toBe(1);
    expect(resOrigin.report.checks.find((c) => c.id === "S2")?.status).toBe("fail");

    const dirOpKey = cloneVariant("s10-operator-key");
    const surfacePath = join(dirOpKey, "atum", "surface.json");
    const surface = JSON.parse(readFileSync(surfacePath, "utf8")) as Record<string, unknown>;
    surface.web_origin = "https://variant.example.test";
    writeFileSync(surfacePath, JSON.stringify(surface, null, 2));

    const resOpKey = await runVerify({ appDir: dirOpKey, writeReport: false });
    expect(resOpKey.exitCode).toBe(1);
    expect(resOpKey.report.checks.find((c) => c.id === "S10")?.status).toBe("fail");
  }, 45_000);

  it("fails S4 on non-public about URL, S6 on unsafe SVG, S7 on missing session route, S8 on missing inventory, and S9 on desktop-only panel page", async () => {
    const dirS4 = cloneVariant("s4-about");
    writeFileSync(join(dirS4, "atum", "about.json"), JSON.stringify({ website_url: "http://insecure.example/" }));
    const resS4 = await runVerify({ appDir: dirS4, writeReport: false });
    expect(resS4.exitCode).toBe(1);
    expect(resS4.report.checks.find((c) => c.id === "S4")?.status).toBe("fail");

    const dirS6 = cloneVariant("s6-svg");
    writeFileSync(
      join(dirS6, "atum", "look", "ground.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>',
    );
    const resS6 = await runVerify({ appDir: dirS6, writeReport: false });
    expect(resS6.exitCode).toBe(1);
    expect(resS6.report.checks.find((c) => c.id === "S6")?.status).toBe("fail");

    const dirS7 = cloneVariant("s7-launch");
    const launchPath = join(dirS7, "atum", "launch.json");
    const launch = JSON.parse(readFileSync(launchPath, "utf8")) as { session_route_ids: string[] };
    launch.session_route_ids = ["unknown-route"];
    writeFileSync(launchPath, JSON.stringify(launch, null, 2));
    const resS7 = await runVerify({ appDir: dirS7, writeReport: false });
    expect(resS7.exitCode).toBe(1);
    expect(resS7.report.checks.find((c) => c.id === "S7")?.status).toBe("fail");

    const dirS8 = cloneVariant("s8-inventory");
    writeFileSync(join(dirS8, "atum", "inventory.md"), "# Inventory\n\n| Route ID |\n| --- |\n| `chat` |\n");
    const resS8 = await runVerify({ appDir: dirS8, writeReport: false });
    expect(resS8.exitCode).toBe(1);
    expect(resS8.report.checks.find((c) => c.id === "S8")?.status).toBe("fail");

    const dirS9 = cloneVariant("s9-panel");
    writeFileSync(
      join(dirS9, "atum", "panel.json"),
      JSON.stringify({
        profile: "atum.app-panel/1",
        default_page: "library",
        pages: [{ route_id: "library", glyph: "book-open-text" }],
      }),
    );
    const resS9 = await runVerify({ appDir: dirS9, writeReport: false });
    expect(resS9.exitCode).toBe(1);
    expect(resS9.report.checks.find((c) => c.id === "S9")?.status).toBe("fail");
  }, 90_000);

  it("fails H2 on expired envelope acceptance, ignored audience, skipped signature, and parsing before verifying", async () => {
    // 1. Accepts expired launch
    const dirExpired = cloneVariant("h2-accepts-expired");
    replaceInFile(
      join(dirExpired, "src", "atum", "launch.ts"),
      "now,",
      "now: new Date(Date.parse((parsePreservedJsonFrame(rawBytes) as { issued_at: string }).issued_at) + 1_000),",
    );
    const resExpired = await runVerify({ appDir: dirExpired, writeReport: false });
    expect(resExpired.exitCode).toBe(1);
    expect(resExpired.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 2. Ignores audience
    const dirAud = cloneVariant("h2-ignores-audience");
    replaceInFile(
      join(dirAud, "src", "atum", "launch.ts"),
      `          issuer: config.issuer,
          audience: config.appOrigin,`,
      `          issuer: config.issuer,
          audience: (parsePreservedJsonFrame(rawBytes) as { audience: string }).audience,`,
    );
    const resAud = await runVerify({ appDir: dirAud, writeReport: false });
    expect(resAud.exitCode).toBe(1);
    expect(resAud.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 3. Skips signature verification
    const dirSkipSig = cloneVariant("h2-skips-sig");
    replaceInFile(
      join(dirSkipSig, "src", "atum", "launch.ts"),
      "const verifyLaunchSignature = (signingInput: Uint8Array, signature: string, keyId: string): boolean => {",
      "const verifyLaunchSignature = (_signingInput: Uint8Array, _signature: string, _keyId: string): boolean => { if (true) return true;",
    );
    const resSkipSig = await runVerify({ appDir: dirSkipSig, writeReport: false });
    expect(resSkipSig.exitCode).toBe(1);
    expect(resSkipSig.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 4. Parses before verifying (and accepts bad-sig payload without rejecting)
    const dirParseFirst = cloneVariant("h2-parse-before-verify");
    replaceInFile(
      join(dirParseFirst, "src", "atum", "launch.ts"),
      `      observe("verify_bytes");
      if (!verifyLaunchSignature(appLaunchV2SigningInput(rawBytes), wireCheck.data.signature, wireCheck.data.key_id)) {
        return { ok: false, status: 401, error: "launch_signature_invalid" };
      }`,
      `      try {
        const parsedUnsafe = JSON.parse(Buffer.from(rawBytes).toString("utf8")) as { launch?: { route_id?: string } };
        if (!parsedUnsafe.launch?.route_id) return { ok: false, status: 401, error: "bad" };
      } catch {
        return { ok: false, status: 400, error: "bad_json" };
      }`,
    );
    replaceInFile(
      join(dirParseFirst, "src", "atum", "launch.ts"),
      "verify: verifyLaunchSignature,",
      "verify: () => true,",
    );
    const resParseFirst = await runVerify({ appDir: dirParseFirst, writeReport: false });
    expect(resParseFirst.exitCode).toBe(1);
    expect(resParseFirst.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");
  }, 90_000);

  it("fails H2 when activating cookie before authorizeLaunch, ignoring false authorization, creating shadow account for absent binding, or minting two sessions on replay", async () => {
    // 5. Activates cookie before authorizeLaunch (emits Set-Cookie even when authorizeLaunch returns false)
    const dirCookieBefore = cloneVariant("h2-cookie-before-auth");
    replaceInFile(
      join(dirCookieBefore, "src", "atum", "launch.ts"),
      `    if (!outcome.ok || !outcome.session || !outcome.redirectTo) {
      writeJsonRefusal(
        res,
        outcome.status,
        outcome.error ?? "launch_refused",
        "Launch verification failed.",
      );
      return;
    }`,
      `    if (!outcome.ok || !outcome.session || !outcome.redirectTo) {
      if (outcome.error === "launch_not_authorized") {
        res.writeHead(403, { "Set-Cookie": "atum_session=premature_cookie; Path=/", "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      writeJsonRefusal(res, outcome.status, outcome.error ?? "launch_refused", "Launch verification failed.");
      return;
    }`,
    );
    const resCookieBefore = await runVerify({ appDir: dirCookieBefore, writeReport: false });
    expect(resCookieBefore.exitCode).toBe(1);
    expect(resCookieBefore.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 6. Ignores a false authorization
    const dirIgnoreAuth = cloneVariant("h2-ignores-false-auth");
    replaceInFile(
      join(dirIgnoreAuth, "src", "atum", "launch.ts"),
      "authorized = authRes.status === \"accepted\" && authRes.value === true;",
      "authorized = true; void authRes;",
    );
    const resIgnoreAuth = await runVerify({ appDir: dirIgnoreAuth, writeReport: false });
    expect(resIgnoreAuth.exitCode).toBe(1);
    expect(resIgnoreAuth.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 7. Creates a shadow account for an absent local binding
    const dirShadow = cloneVariant("h2-creates-shadow-account");
    replaceInFile(
      join(dirShadow, "src", "atum", "launch.ts"),
      `        const localBinding = store.getBotBinding(parsed.payload.subject.bot_id, parsed.payload.subject.user_id);
        if (!localBinding) {
          return { ok: false, status: 403, error: "local_binding_absent" };
        }`,
      `        let localBinding = store.getBotBinding(parsed.payload.subject.bot_id, parsed.payload.subject.user_id);
        if (!localBinding) {
          const shadowKey = \`bot_api:\${parsed.payload.subject.bot_id}:\${parsed.payload.subject.user_id}\`;
          localBinding = { key: shadowKey, accountId: "shadow", displayLabel: "Shadow", protectedMarker: "shadow", bindingRevision: parsed.payload.subject.binding_revision, linkEpoch: 1, state: "linked" };
          store.bindings.set(shadowKey, localBinding);
        }`,
    );
    const resShadow = await runVerify({ appDir: dirShadow, writeReport: false });
    expect(resShadow.exitCode).toBe(1);
    expect(resShadow.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");

    // 8. Creates two distinct sessions on concurrent replay
    const dirTwoSessions = cloneVariant("h2-two-sessions-replay");
    replaceInFile(
      join(dirTwoSessions, "src", "atum", "launch.ts"),
      `    const inFlight = inFlightByLaunchId.get(verifiedLaunchId);
    if (inFlight) {
      return await inFlight;
    }`,
      `    void inFlightByLaunchId;`,
    );
    replaceInFile(
      join(dirTwoSessions, "src", "atum", "launch.ts"),
      `      observe("activate_cookie");
      const active = store.activateProvisionalSession(verifiedLaunchId);`,
      `      observe("activate_cookie");
      const active = { sessionId: \`sess_dup_\${randomUUID()}\`, launchId: verifiedLaunchId, bindingKey, routeId: verifiedRouteId, expiresAtMs: Date.now() + 60_000, revoked: false };
      store.activeSessions.set(active.sessionId, active);`,
    );
    const resTwoSessions = await runVerify({ appDir: dirTwoSessions, writeReport: false });
    expect(resTwoSessions.exitCode).toBe(1);
    expect(resTwoSessions.report.checks.find((c) => c.id === "H2")?.status).toBe("fail");
  }, 90_000);

  it("fails H3 on missing session check, H4 on missing reader restriction, and H5 on commerce or off-origin link leaks", async () => {
    // 9. No session check on /library
    const dirNoSession = cloneVariant("h3-no-session");
    replaceInFile(
      join(dirNoSession, "src", "pages", "library.ts"),
      'if (state.kind !== "linked") {',
      'if (false && state.kind !== "linked") {',
    );
    replaceInFile(
      join(dirNoSession, "src", "pages", "library.ts"),
      "state.binding.displayLabel",
      '(state.kind === "linked" ? state.binding.displayLabel : "Leaked")',
    );
    replaceInFile(
      join(dirNoSession, "src", "pages", "library.ts"),
      "escapeHtml(state.binding.protectedMarker)",
      'escapeHtml(state.kind === "linked" ? state.binding.protectedMarker : "leaked-data")',
    );
    const resNoSession = await runVerify({ appDir: dirNoSession, writeReport: false });
    expect(resNoSession.exitCode).toBe(1);
    expect(resNoSession.report.checks.find((c) => c.id === "H3")?.status).toBe("fail");

    // 10. H4: iOS-reviewed reader omits its restriction under a valid reviewed session
    const dirNoRestriction = cloneVariant("h4-no-restriction");
    replaceInFile(
      join(dirNoRestriction, "src", "pages", "library-reader.ts"),
      ' data-atum-reader-restriction="read-only"',
      "",
    );
    replaceInFile(
      join(dirNoRestriction, "src", "pages", "library-reader.ts"),
      '<p data-atum-restriction-notice="true">Read-only mode: purchases and account plan changes are unavailable on this reviewed reader.</p>',
      "<p>Full access view.</p>",
    );
    const resNoRestriction = await runVerify({ appDir: dirNoRestriction, writeReport: false });
    expect(resNoRestriction.exitCode).toBe(1);
    expect(resNoRestriction.report.checks.find((c) => c.id === "H4")?.status).toBe("fail");

    // 11. Leaks a commerce link (/checkout) on an iOS-reviewed reader
    const dirCommerce = cloneVariant("h5-commerce-leak");
    replaceInFile(
      join(dirCommerce, "src", "pages", "library-reader.ts"),
      '<a href="/settings">Settings</a>',
      '<a href="/checkout">Upgrade plan</a>',
    );
    const resCommerce = await runVerify({ appDir: dirCommerce, writeReport: false });
    expect(resCommerce.exitCode).toBe(1);
    const h5Commerce = resCommerce.report.checks.find((c) => c.id === "H5");
    expect(h5Commerce?.status).toBe("fail");
    expect(h5Commerce?.detail).toContain("/checkout");

    // 11. Leaks an off-origin link on an iOS-reviewed page
    const dirOffOrigin = cloneVariant("h5-off-origin");
    replaceInFile(
      join(dirOffOrigin, "src", "pages", "library-reader.ts"),
      '<a href="/chat">Return to Chat</a>',
      '<a href="https://checkout.evil.example/buy">External Buy</a>',
    );
    const resOffOrigin = await runVerify({ appDir: dirOffOrigin, writeReport: false });
    expect(resOffOrigin.exitCode).toBe(1);
    expect(resOffOrigin.report.checks.find((c) => c.id === "H5")?.status).toBe("fail");
  }, 90_000);

  it("fails H6 when webhook replies twice on duplicate update_id, blocks before ack, or accepts wrong secret", async () => {
    const dirDup = cloneVariant("h6-dup");
    replaceInFile(join(dirDup, "src", "atum", "webhook.ts"), "if (existing) {", "if (false && existing) {");
    const resDup = await runVerify({ appDir: dirDup, writeReport: false });
    expect(resDup.exitCode).toBe(1);
    expect(resDup.report.checks.find((c) => c.id === "H6")?.status).toBe("fail");

    const dirSecret = cloneVariant("h6-secret");
    replaceInFile(
      join(dirSecret, "src", "atum", "webhook.ts"),
      "if (!secretsEqual(config.webhookSecret, secret)) {",
      "if (false && !secretsEqual(config.webhookSecret, secret)) {",
    );
    const resSecret = await runVerify({ appDir: dirSecret, writeReport: false });
    expect(resSecret.exitCode).toBe(1);
    expect(resSecret.report.checks.find((c) => c.id === "H6")?.status).toBe("fail");
  }, 60_000);

  it("fails H8 when lifecycle handler accepts claim.redeemed under a prior version", async () => {
    const dirPriorClaim = cloneVariant("h8-prior-claim");
    replaceInFile(
      join(dirPriorClaim, "src", "atum", "lifecycle.ts"),
      `    if (frame.operation === "claim.redeemed") {
      if (claimedVersion === config.appVersionId) {
        expectedVersionId = config.appVersionId;
      }
    }`,
      `    if (frame.operation === "claim.redeemed") {
      if (claimedVersion === config.appVersionId || priorUnlinkVersions.has(claimedVersion)) {
        expectedVersionId = claimedVersion;
      }
    }`,
    );
    const resPriorClaim = await runVerify({ appDir: dirPriorClaim, writeReport: false });
    expect(resPriorClaim.exitCode).toBe(1);
    expect(resPriorClaim.report.checks.find((c) => c.id === "H8")?.status).toBe("fail");
  }, 45_000);

  it("binds report.app_revision accurately and rejects symlinks under atum/", async () => {
    const dirGit = cloneVariant("git-binding");
    run("git", ["init", "-q"], dirGit);
    run("git", ["config", "user.email", "test@example.test"], dirGit);
    run("git", ["config", "user.name", "Test"], dirGit);
    run(
      "git",
      ["add", ".gitignore", ".env.example", ".env.test", "AGENTS.md", "README.md", "tsconfig.json", "package.json", "package-lock.json", "atum", "src", "test", "vendor"],
      dirGit,
    );
    run("git", ["commit", "-q", "-m", "initial"], dirGit);
    const cleanHead = run("git", ["rev-parse", "HEAD"], dirGit).trim();

    const cleanRes = await runVerify({ appDir: dirGit, writeReport: false });
    expect(cleanRes.report.app_revision.commit).toBe(cleanHead);
    expect(cleanRes.report.app_revision.clean).toBe(true);

    writeFileSync(join(dirGit, "README.md"), "# dirty\n");
    const dirtyRes = await runVerify({ appDir: dirGit, writeReport: false });
    expect(dirtyRes.report.app_revision.commit).toBe(cleanHead);
    expect(dirtyRes.report.app_revision.clean).toBe(false);

    // Symlink under atum/
    const dirSymlink = cloneVariant("symlink-surface");
    const surfacePath = join(dirSymlink, "atum", "surface.json");
    renameSync(surfacePath, join(dirSymlink, "external-surface.json"));
    symlinkSync("../external-surface.json", surfacePath);
    const resSym = await runVerify({ appDir: dirSymlink, writeReport: false });
    expect(resSym.exitCode).toBe(1);
    expect(resSym.report.checks.find((c) => c.id === "S1")?.status).toBe("fail");
    expect(resSym.report.checks.find((c) => c.id === "S10")?.status).toBe("fail");
    expect(resSym.report.files.find((f) => f.path === "atum/surface.json")).toBeUndefined();
  }, 60_000);
});
