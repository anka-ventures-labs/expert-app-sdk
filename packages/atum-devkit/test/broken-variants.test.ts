import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
      [cli, "init", baseAppDir, "--bootstrap-dir", bootstrapDir, "--slug", "variantbase", "--origin", "https://variant.example.test"],
      repoRoot,
    );
    run("npm", ["ci", "--ignore-scripts"], baseAppDir);
  }, 120_000);

  const createdVariants: string[] = [];

  afterEach(() => {
    while (createdVariants.length > 0) {
      const dir = createdVariants.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  afterAll(() => {
    rmSync(workRoot, { recursive: true, force: true });
  }, 120_000);

  function cloneVariant(name: string): string {
    const dir = join(workRoot, `variant-${name}`);
    cpSync(baseAppDir, dir, { recursive: true });
    createdVariants.push(dir);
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

    // S6 with optional look pack omitted: replays frozen unsafe SVG vectors and reports accurately
    const dirS6Omitted = cloneVariant("s6-omitted");
    rmSync(join(dirS6Omitted, "atum", "look"), { recursive: true, force: true });
    const resS6Omitted = await runVerify({ appDir: dirS6Omitted, writeReport: false });
    expect(resS6Omitted.exitCode).toBe(0);
    const s6Omitted = resS6Omitted.report.checks.find((c) => c.id === "S6");
    expect(s6Omitted?.status).toBe("pass");
    expect(s6Omitted?.detail).toContain("No optional look pack declared; replayed");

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

  it("fails H1 when session cookies omit Secure, and fails H2 on expired envelope acceptance, ignored audience, or skipped signature", async () => {
    // 0. H1: Omits Secure cookie attribute on HTTPS origin
    const dirNoSecure = cloneVariant("h1-no-secure-cookie");
    replaceInFile(
      join(dirNoSecure, "src", "atum", "launch.ts"),
      'const secureAttr = shouldEmitSecureCookie(config, req) ? "; Secure" : "";',
      'const secureAttr = ""; void shouldEmitSecureCookie;',
    );
    const resNoSecure = await runVerify({ appDir: dirNoSecure, writeReport: false });
    expect(resNoSecure.exitCode).toBe(1);
    expect(resNoSecure.report.checks.find((c) => c.id === "H1")?.status).toBe("fail");
    expect(resNoSecure.report.checks.find((c) => c.id === "H1")?.detail).toContain("Secure");

    // 0b. H1 (P1-3): Omits Path=/ so RFC 6265 default path (/atum) does not cover /library -> MUST FAIL H1!
    const dirOmitPath = cloneVariant("h1-omit-cookie-path");
    replaceInFile(
      join(dirOmitPath, "src", "atum", "launch.ts"),
      '"Set-Cookie": `${SESSION_COOKIE_NAME}=${outcome.session.sessionId}; Path=/; HttpOnly; SameSite=Lax${secureAttr}`,',
      '"Set-Cookie": `${SESSION_COOKIE_NAME}=${outcome.session.sessionId}; HttpOnly; SameSite=Lax${secureAttr}`,',
    );
    const resOmitPath = await runVerify({ appDir: dirOmitPath, writeReport: false });
    expect(resOmitPath.exitCode).toBe(1);
    expect(resOmitPath.report.checks.find((c) => c.id === "H1")?.status).toBe("fail");
    expect(resOmitPath.report.checks.find((c) => c.id === "H1")?.detail).toContain("Path=/atum");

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
  }, 120_000);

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
      const active = { sessionId: \`sess_dup_\${randomUUID()}\`, launchId: verifiedLaunchId, bindingKey, bindingEpoch: store.bindings.get(bindingKey)?.linkEpoch ?? 1, routeId: verifiedRouteId, expiresAtMs: Date.now() + 60_000, revoked: false };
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

    // 10. H4: iOS-reviewed reader hides restriction inside an HTML comment (unanchored text must FAIL H4!)
    const dirCommentRestriction = cloneVariant("h4-comment-restriction");
    replaceInFile(
      join(dirCommentRestriction, "src", "pages", "library-reader.ts"),
      ' data-atum-reader-restriction="read-only"',
      "",
    );
    replaceInFile(
      join(dirCommentRestriction, "src", "pages", "library-reader.ts"),
      '<p data-atum-restriction-notice="true">Read-only mode: purchases and account plan changes are unavailable on this reviewed reader.</p>',
      "<!-- read-only restriction -->\n    <p>Full access view.</p>",
    );
    const resCommentRestriction = await runVerify({ appDir: dirCommentRestriction, writeReport: false });
    expect(resCommentRestriction.exitCode).toBe(1);
    expect(resCommentRestriction.report.checks.find((c) => c.id === "H4")?.status).toBe("fail");

    // 10b. H3: §4.3 restricted 200 guest shell with zero protected data PASSES H3!
    const dirGuestShell = cloneVariant("h3-guest-shell");
    replaceInFile(
      join(dirGuestShell, "src", "pages", "library.ts"),
      `    res.writeHead(401, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });`,
      `    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });`,
    );
    const resGuestShell = await runVerify({ appDir: dirGuestShell, writeReport: false });
    expect(resGuestShell.report.checks.find((c) => c.id === "H3")?.status).toBe("pass");

    // 11. H5: Leaks a relative commerce link (../checkout), inline <script> commerce nav, or off-origin link
    const dirRelCommerce = cloneVariant("h5-relative-commerce");
    replaceInFile(
      join(dirRelCommerce, "src", "pages", "library-reader.ts"),
      '<a href="/settings">Settings</a>',
      '<a href="../checkout">Upgrade plan</a>',
    );
    const resRelCommerce = await runVerify({ appDir: dirRelCommerce, writeReport: false });
    expect(resRelCommerce.exitCode).toBe(1);
    const h5Rel = resRelCommerce.report.checks.find((c) => c.id === "H5");
    expect(h5Rel?.status).toBe("fail");
    expect(h5Rel?.detail).toContain("../checkout");

    const dirInlineScript = cloneVariant("h5-inline-script");
    replaceInFile(
      join(dirInlineScript, "src", "pages", "library-reader.ts"),
      "</nav>",
      '</nav><script>window.location = "../billing";</script>',
    );
    const resInlineScript = await runVerify({ appDir: dirInlineScript, writeReport: false });
    expect(resInlineScript.exitCode).toBe(1);
    const h5Script = resInlineScript.report.checks.find((c) => c.id === "H5");
    expect(h5Script?.status).toBe("fail");
    expect(h5Script?.detail).toContain("inline-script");

    const dirOffOrigin = cloneVariant("h5-off-origin");
    replaceInFile(
      join(dirOffOrigin, "src", "pages", "library-reader.ts"),
      '<a href="/chat">Return to Chat</a>',
      '<a href="https://checkout.evil.example/buy">External Buy</a>',
    );
    const resOffOrigin = await runVerify({ appDir: dirOffOrigin, writeReport: false });
    expect(resOffOrigin.exitCode).toBe(1);
    expect(resOffOrigin.report.checks.find((c) => c.id === "H5")?.status).toBe("fail");
  }, 150_000);

  it("fails H6 when webhook replies twice on duplicate update_id, awaits outbound reply before ack, or accepts wrong secret", async () => {
    const dirDup = cloneVariant("h6-dup");
    replaceInFile(join(dirDup, "src", "atum", "webhook.ts"), "if (existing) {", "if (false && existing) {");
    const resDup = await runVerify({ appDir: dirDup, writeReport: false });
    expect(resDup.exitCode).toBe(1);
    expect(resDup.report.checks.find((c) => c.id === "H6")?.status).toBe("fail");

    const dirBlocksAck = cloneVariant("h6-blocks-ack");
    replaceInFile(
      join(dirBlocksAck, "src", "atum", "webhook.ts"),
      `    // Acknowledge webhook delivery and flush the HTTP response BEFORE starting outbound Bot API work.
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }), () => {
      if (!shouldReply) return;
      void deliverReply(record).finally(() => {
        if (trackedDelivery) pendingDeliveries.delete(trackedDelivery);
        releaseTracked();
      });
    });`,
      `    if (shouldReply) {
      await deliverReply(record);
      if (trackedDelivery) pendingDeliveries.delete(trackedDelivery);
      releaseTracked();
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));`,
    );
    const resBlocksAck = await runVerify({ appDir: dirBlocksAck, writeReport: false });
    expect(resBlocksAck.exitCode).toBe(1);
    expect(resBlocksAck.report.checks.find((c) => c.id === "H6")?.status).toBe("fail");

    // Sol R3 P1-6: Starting outbound Bot API work BEFORE delaying HTTP 200 ack by 100ms MUST FAIL H6!
    const dirEarlyStart = cloneVariant("h6-early-start");
    replaceInFile(
      join(dirEarlyStart, "src", "atum", "webhook.ts"),
      `    // Acknowledge webhook delivery and flush the HTTP response BEFORE starting outbound Bot API work.
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }), () => {
      if (!shouldReply) return;
      void deliverReply(record).finally(() => {
        if (trackedDelivery) pendingDeliveries.delete(trackedDelivery);
        releaseTracked();
      });
    });`,
      `    if (shouldReply) {
      void deliverReply(record).finally(() => {
        if (trackedDelivery) pendingDeliveries.delete(trackedDelivery);
        releaseTracked();
      });
    }
    await new Promise((r) => setTimeout(r, 100));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));`,
    );
    const resEarlyStart = await runVerify({ appDir: dirEarlyStart, writeReport: false });
    expect(resEarlyStart.exitCode).toBe(1);
    const h6Early = resEarlyStart.report.checks.find((c) => c.id === "H6");
    expect(h6Early?.status).toBe("fail");
    expect(h6Early?.detail).toContain("BEFORE HTTP webhook acknowledgment");

    const dirSecret = cloneVariant("h6-secret");
    replaceInFile(
      join(dirSecret, "src", "atum", "webhook.ts"),
      "if (!secretsEqual(config.webhookSecret, secret)) {",
      "if (false && !secretsEqual(config.webhookSecret, secret)) {",
    );
    const resSecret = await runVerify({ appDir: dirSecret, writeReport: false });
    expect(resSecret.exitCode).toBe(1);
    expect(resSecret.report.checks.find((c) => c.id === "H6")?.status).toBe("fail");
  }, 120_000);

  it("fails H8 on prior-version claim.redeemed acceptance OR unapplied claim.redeemed state, fails S5 on v1+bot_api manage, fails S8 on wrong-column inventory, and refuses mid-run file edits", async () => {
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

    // H8: starter acknowledges claim.redeemed without actually mutating binding state -> MUST FAIL H8!
    const dirNoClaimApply = cloneVariant("h8-no-claim-apply");
    replaceInFile(
      join(dirNoClaimApply, "src", "atum", "lifecycle.ts"),
      `      mutationResult = store.applyClaimRedeemed({
        claimId: event.data.claim_id,
        pairwiseSubject: event.data.pairwise_subject,
        installationId: event.data.installation_id,
        externalAccountRefHash: event.data.external_account_ref_hash,
        linkEpoch: event.data.link_epoch,
        occurredAt: event.occurred_at,
      });`,
      `      mutationResult = { applied: true, reason: "noop" }; void event;`,
    );
    const resNoClaimApply = await runVerify({ appDir: dirNoClaimApply, writeReport: false });
    expect(resNoClaimApply.exitCode).toBe(1);
    expect(resNoClaimApply.report.checks.find((c) => c.id === "H8")?.status).toBe("fail");

    // P1-7: Pre-unlink session cookie regaining access after relink at higher epoch MUST FAIL H8!
    const dirRelinkRevivesOldCookie = cloneVariant("h8-relink-revives-cookie");
    replaceInFile(
      join(dirRelinkRevivesOldCookie, "src", "atum", "store.ts"),
      `    if (session.revoked || session.bindingEpoch !== binding.linkEpoch) {
      return { kind: "expired" };
    }`,
      `    if (false && (session.revoked || session.bindingEpoch !== binding.linkEpoch)) {
      return { kind: "expired" };
    }`,
    );
    const resRelinkRevives = await runVerify({ appDir: dirRelinkRevivesOldCookie, writeReport: false });
    expect(resRelinkRevives.exitCode).toBe(1);
    const h8Revive = resRelinkRevives.report.checks.find((c) => c.id === "H8");
    expect(h8Revive?.status).toBe("fail");
    expect(h8Revive?.detail).toContain("pre-unlink session cookie regained access");

    // P1-9: Session-protected route in inventory.md omitted from launch.json session_route_ids MUST FAIL S7!
    const dirOmittedProtected = cloneVariant("s7-inventory-omitted-route");
    const launchOmitPath = join(dirOmittedProtected, "atum", "launch.json");
    const launchOmit = JSON.parse(readFileSync(launchOmitPath, "utf8")) as { session_route_ids: string[] };
    launchOmit.session_route_ids = launchOmit.session_route_ids.filter((id) => id !== "library");
    writeFileSync(launchOmitPath, JSON.stringify(launchOmit, null, 2));
    const resOmittedProtected = await runVerify({ appDir: dirOmittedProtected, writeReport: false });
    expect(resOmittedProtected.exitCode).toBe(1);
    const s7Omitted = resOmittedProtected.report.checks.find((c) => c.id === "S7");
    expect(s7Omitted?.status).toBe("fail");
    expect(s7Omitted?.detail).toContain("inventory.md");

    // Sol R3 P1-9: Route marked "Login required" OR an unrecognized account state in inventory.md
    // omitted from launch.json MUST FAIL S7!
    const dirLoginRequired = cloneVariant("s7-inventory-login-required");
    const invLoginPath = join(dirLoginRequired, "atum", "inventory.md");
    writeFileSync(
      invLoginPath,
      readFileSync(invLoginPath, "utf8").replace("| `library` | `src/pages/library.ts` | Library | `book-open-text` | `/library` | Linked session |", "| `library` | `src/pages/library.ts` | Library | `book-open-text` | `/library` | Login required |"),
    );
    const launchLoginPath = join(dirLoginRequired, "atum", "launch.json");
    const launchLogin = JSON.parse(readFileSync(launchLoginPath, "utf8")) as { session_route_ids: string[] };
    launchLogin.session_route_ids = launchLogin.session_route_ids.filter((id) => id !== "library");
    writeFileSync(launchLoginPath, JSON.stringify(launchLogin, null, 2));
    const resLoginRequired = await runVerify({ appDir: dirLoginRequired, writeReport: false });
    expect(resLoginRequired.exitCode).toBe(1);
    expect(resLoginRequired.report.checks.find((c) => c.id === "S7")?.status).toBe("fail");

    const dirUnknownDisposition = cloneVariant("s7-inventory-unknown-disposition");
    const invUnknownPath = join(dirUnknownDisposition, "atum", "inventory.md");
    writeFileSync(
      invUnknownPath,
      readFileSync(invUnknownPath, "utf8").replace("| `library` | `src/pages/library.ts` | Library | `book-open-text` | `/library` | Linked session |", "| `library` | `src/pages/library.ts` | Library | `book-open-text` | `/library` | Custom mystery gate |"),
    );
    const resUnknownDisposition = await runVerify({ appDir: dirUnknownDisposition, writeReport: false });
    expect(resUnknownDisposition.exitCode).toBe(1);
    expect(resUnknownDisposition.report.checks.find((c) => c.id === "S7")?.status).toBe("fail");

    // S5: v1 launch profile with Bot API transport and manage roles MUST FAIL S5!
    // And with legacy_turn transport, v1 passes S5 & H2 reports honest v1 probes (never claiming v2 consent probes ran)!
    const dirV1 = cloneVariant("v1-profile");
    const launchV1Path = join(dirV1, "atum", "launch.json");
    const launchV1 = JSON.parse(readFileSync(launchV1Path, "utf8")) as { profile: string };
    launchV1.profile = "atum.app-launch/1";
    writeFileSync(launchV1Path, JSON.stringify(launchV1, null, 2));

    const resV1BotApi = await runVerify({
      appDir: dirV1,
      transportMode: "bot_api",
      writeReport: false,
    });
    expect(resV1BotApi.exitCode).toBe(1);
    expect(resV1BotApi.report.checks.find((c) => c.id === "S5")?.status).toBe("fail");

    const resV1Legacy = await runVerify({
      appDir: dirV1,
      transportMode: "legacy_turn",
      writeReport: false,
    });
    expect(resV1Legacy.exitCode).toBe(0);
    const h2V1 = resV1Legacy.report.checks.find((c) => c.id === "H2");
    expect(h2V1?.status).toBe("pass");
    expect(h2V1?.detail).toContain("atum.app-launch/1");
    expect(h2V1?.detail).toContain("v2-only");

    // S8: route ID mentioned only in another column (not Route ID column) MUST FAIL S8!
    const dirS8WrongCol = cloneVariant("s8-wrong-column");
    writeFileSync(
      join(dirS8WrongCol, "atum", "inventory.md"),
      [
        "# Inventory",
        "",
        "| Route ID | Atum placement | Notes |",
        "| --- | --- | --- |",
        "| `chat` | `panel_menu` | mentions library, library-reader, account, settings in prose |",
        "",
        "## Held back",
        "",
        "| Destination | Reason |",
        "| --- | --- |",
        "| `/billing` | Commerce excluded from iOS reviewed mode |",
        "",
      ].join("\n"),
    );
    const resS8WrongCol = await runVerify({ appDir: dirS8WrongCol, writeReport: false });
    expect(resS8WrongCol.exitCode).toBe(1);
    expect(resS8WrongCol.report.checks.find((c) => c.id === "S8")?.status).toBe("fail");

    // P1-4: Mid-run edit to atum/inventory.md during verify MUST be refused by pre/post snapshot binding!
    const dirMidEdit = cloneVariant("p1-4-mid-edit");
    await expect(
      runVerify({
        appDir: dirMidEdit,
        writeReport: false,
        onMockReady: () => {
          const invPath = join(dirMidEdit, "atum", "inventory.md");
          writeFileSync(invPath, `${readFileSync(invPath, "utf8")}\n<!-- edited mid-run -->\n`);
        },
      }),
    ).rejects.toThrow(/files under atum\/ changed during verification/u);
  }, 150_000);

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
