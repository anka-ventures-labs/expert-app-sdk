#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runDoctor } from "./doctor.js";
import { runHandoff } from "./handoff.js";
import { runInit, type StarterAppProfile, type StarterSubmissionVersion } from "./init.js";
import { runStatus, runSubmit, runVerifyDomain } from "./intake.js";
import { runLookSanitize } from "./look-svg.js";
import {
  formatVerifySummary,
  runAttestLocalBundle,
  runLiveProbes,
  runVerify,
} from "./verify.js";

function printHelp(): void {
  process.stdout.write(
    [
      "atum-app — Atum app starter, local L2 conformance harness, handoff, and intake CLI",
      "",
      "Usage:",
      "  atum-app init [dir] --bootstrap-dir <dir> [--profile account-linking|chat-only] [--submission-version 2|1] [--slug <slug>] [--name <name>] [--origin <https-origin>] [--port <port>] [--skip-lock] [--force]",
      "  atum-app init [dir] --bootstrap-manifest <file> [...]",
      "  atum-app verify [--dir <app-dir>] [--url <http-base>] [--origin <https-origin>] [--open-route <id>] [--transport bot_api|legacy_turn|none] [--no-report]",
      "  atum-app verify --attest-local --bundle <bundle-dir> [--expected-bundle-id <id>] [--expected-submission-digest <sha>] [--origin <https-origin>] [--trusted-protocol <path>] [--node-modules <dir>] [--out <file>]",
      "  atum-app verify --live-probe --bundle <bundle-dir> --url <https-origin> [--expected-bundle-id <id>] [--expected-submission-digest <sha>] [--trusted-protocol <path>] [--out <file>]",
      "  atum-app verify --attest --url <deployed-url> --deployed-revision <rev> --runner <id> [--trusted-protocol <path>] [--probe-config-out <file>] [--wait-ready-ms <ms>] [--out <file>] [--dir <app-dir>]",
      "  atum-app handoff [--dir <app-dir>] [--out <bundle-dir>]",
      "  atum-app submit [--dir <app-dir>] [--bundle <bundle-dir>] [--resume] [--predecessor-version <uuid>] [--supersedes-submission <uuid>] [--endpoint <url>] [--json]",
      "  atum-app verify-domain <submission-id> [--reissue] [--dir <app-dir>] [--endpoint <url>] [--json]",
      "  atum-app status [submission-id] [--dir <app-dir>] [--endpoint <url>] [--json]",
      "  atum-app look sanitize [files...] [--dir <app-dir>] [--check] [--json]",
      "  atum-app doctor [--dir <app-dir>] [--use-registry [--registry <url>] [--protocol-version <ver>] [--adapter-version <ver>] [--devkit-version <ver>] [--min-adapter-version <ver>]]",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help" || command === "help") {
    printHelp();
    process.exitCode = 0;
    return;
  }

  if (command === "init") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        slug: { type: "string" },
        name: { type: "string" },
        origin: { type: "string" },
        port: { type: "string" },
        profile: { type: "string" },
        "submission-version": { type: "string" },
        "bootstrap-dir": { type: "string" },
        "bootstrap-manifest": { type: "string" },
        "use-registry": { type: "boolean", default: false },
        registry: { type: "string" },
        "skip-lock": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
    });
    const targetDir = positionals[0] ?? ".";
    const port = values.port !== undefined ? Number.parseInt(values.port, 10) : undefined;
    const profileRaw = values.profile?.trim();
    if (profileRaw !== undefined && profileRaw !== "account-linking" && profileRaw !== "chat-only") {
      throw new Error(`Invalid --profile ${JSON.stringify(profileRaw)}: expected account-linking or chat-only.`);
    }
    const subVerRaw = values["submission-version"]?.trim();
    let submissionVersion: StarterSubmissionVersion | undefined;
    if (subVerRaw !== undefined) {
      if (subVerRaw !== "1" && subVerRaw !== "2") {
        throw new Error(`Invalid --submission-version ${JSON.stringify(subVerRaw)}: expected 1 or 2.`);
      }
      submissionVersion = subVerRaw === "1" ? 1 : 2;
    }
    runInit({
      targetDir,
      slug: values.slug,
      name: values.name,
      origin: values.origin,
      port,
      profile: profileRaw as StarterAppProfile | undefined,
      submissionVersion,
      bootstrapDir: values["bootstrap-dir"],
      bootstrapManifest: values["bootstrap-manifest"],
      useRegistry: values["use-registry"],
      registry: values.registry,
      skipLock: values["skip-lock"],
      force: values.force,
    });
    return;
  }

  if (command === "verify") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        dir: { type: "string" },
        url: { type: "string" },
        origin: { type: "string" },
        "open-route": { type: "string" },
        transport: { type: "string" },
        "no-report": { type: "boolean", default: false },
        attest: { type: "boolean", default: false },
        "attest-local": { type: "boolean", default: false },
        "live-probe": { type: "boolean", default: false },
        bundle: { type: "string" },
        "expected-bundle-id": { type: "string" },
        "expected-submission-digest": { type: "string" },
        "node-modules": { type: "string" },
        "allow-loopback-probe": { type: "boolean", default: false },
        "deployed-revision": { type: "string" },
        runner: { type: "string" },
        out: { type: "string" },
        "trusted-protocol": { type: "string" },
        "protocol-reference": { type: "string" },
        "probe-config-out": { type: "string" },
        "wait-ready-ms": { type: "string" },
      },
    });

    if (values["attest-local"]) {
      if (!values.bundle) {
        throw new Error("--attest-local requires --bundle <bundle-dir>.");
      }
      const res = await runAttestLocalBundle({
        bundleDir: values.bundle,
        expectedBundleId: values["expected-bundle-id"],
        expectedSubmissionDigest: values["expected-submission-digest"],
        expectedOrigin: values.origin,
        trustedProtocolPath: values["trusted-protocol"],
        protocolReferencePath: values["protocol-reference"],
        nodeModulesDir: values["node-modules"],
        outPath: values.out,
      });
      process.stdout.write(`${JSON.stringify(res.evidence, null, 2)}\n`);
      process.exitCode = res.exitCode;
      return;
    }

    if (values["live-probe"]) {
      if (!values.bundle || !values.url) {
        throw new Error("--live-probe requires --bundle <bundle-dir> and --url <https-origin>.");
      }
      const res = await runLiveProbes({
        bundleDir: values.bundle,
        url: values.url,
        expectedBundleId: values["expected-bundle-id"],
        expectedSubmissionDigest: values["expected-submission-digest"],
        trustedProtocolPath: values["trusted-protocol"],
        protocolReferencePath: values["protocol-reference"],
        outPath: values.out,
        allowLoopbackProbe: values["allow-loopback-probe"],
      });
      process.stdout.write(`${JSON.stringify(res.evidence, null, 2)}\n`);
      process.exitCode = res.exitCode;
      return;
    }

    const transportRaw = values.transport?.trim();
    if (
      transportRaw !== undefined &&
      transportRaw !== "bot_api" &&
      transportRaw !== "legacy_turn" &&
      transportRaw !== "none"
    ) {
      throw new Error(
        `Invalid --transport ${JSON.stringify(transportRaw)}: expected bot_api, legacy_turn, or none.`,
      );
    }
    const waitReadyMs =
      values["wait-ready-ms"] !== undefined ? Number.parseInt(values["wait-ready-ms"], 10) : undefined;
    const result = await runVerify({
      appDir: values.dir ?? process.cwd(),
      url: values.url,
      origin: values.origin,
      openRouteId: values["open-route"],
      transportMode: transportRaw,
      writeReport: !values["no-report"],
      attest: values.attest,
      deployedRevision: values["deployed-revision"],
      runnerIdentity: values.runner,
      attestOut: values.out,
      trustedProtocolPath: values["trusted-protocol"],
      protocolReferencePath: values["protocol-reference"],
      probeConfigOut: values["probe-config-out"],
      waitReadyMs: Number.isFinite(waitReadyMs) ? waitReadyMs : undefined,
    });
    process.stdout.write(
      formatVerifySummary(result.report, result.reportPath, result.evidencePath, result.evidenceSha256),
    );
    process.exitCode = result.exitCode;
    return;
  }

  if (command === "handoff") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        dir: { type: "string" },
        out: { type: "string" },
      },
    });
    const result = runHandoff({
      appDir: values.dir ?? process.cwd(),
      outDir: values.out,
    });
    if (!result.ok) {
      process.stderr.write(`${result.message}\n`);
      process.exitCode = 1;
      return;
    }
    const lines = [
      `Handoff bundle (v${result.submissionVersion}) written to ${result.bundleDir}`,
      ...(result.bundleId ? [`Bundle ID: ${result.bundleId}`] : []),
      `Submission digest: ${result.submissionDigest}`,
      `Report SHA-256: ${result.reportSha256}`,
      ...(result.sourceSha256 ? [`Source archive SHA-256: ${result.sourceSha256}`] : []),
      `App revision: ${result.appRevision} (clean)`,
      `Protocol: @atum-platform/app-protocol@${result.protocolVersion} (mode: ${result.protocolMode})`,
      "",
    ];
    process.stdout.write(lines.join("\n"));
    process.exitCode = 0;
    return;
  }

  if (command === "submit") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        dir: { type: "string" },
        bundle: { type: "string" },
        resume: { type: "boolean", default: false },
        "predecessor-version": { type: "string" },
        "supersedes-submission": { type: "string" },
        endpoint: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const result = await runSubmit({
      appDir: values.dir ?? process.cwd(),
      bundleDir: values.bundle,
      resume: values.resume,
      predecessorVersionId: values["predecessor-version"],
      supersedesSubmissionId: values["supersedes-submission"],
      endpoint: values.endpoint,
    });
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const sub = result.submission as { id: string; state: string; bundle_id: string };
      process.stdout.write(
        [
          `Submission ${sub.id} (${sub.state})`,
          `Bundle ID: ${sub.bundle_id}`,
          `Uploaded files: ${result.uploadedHashes.length}, skipped: ${result.skippedHashes.length}`,
          `Next step: atum-app verify-domain ${sub.id}`,
          "",
        ].join("\n"),
      );
    }
    process.exitCode = 0;
    return;
  }

  if (command === "verify-domain") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        reissue: { type: "boolean", default: false },
        endpoint: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const submissionId = positionals[0];
    if (!submissionId) {
      throw new Error("Usage: atum-app verify-domain <submission-id> [--reissue] [--endpoint <url>] [--json]");
    }
    const result = await runVerifyDomain({
      appDir: values.dir ?? process.cwd(),
      submissionId,
      reissue: values.reissue,
      endpoint: values.endpoint,
    });
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const sub = result.submission as { id: string; state: string; origin: string };
      const lines = [`Submission ${sub.id}: state=${sub.state}`];
      if (result.challenge) {
        lines.push(`Serve exact token at ${sub.origin}${result.challenge.path}:`);
        lines.push(`  ${result.challenge.token}`);
        lines.push(`Expires at: ${result.challenge.expires_at}`);
      }
      lines.push("");
      process.stdout.write(lines.join("\n"));
    }
    process.exitCode = 0;
    return;
  }

  if (command === "status") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        endpoint: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const result = await runStatus({
      appDir: values.dir ?? process.cwd(),
      submissionId: positionals[0],
      endpoint: values.endpoint,
    });
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.submission) {
      const sub = result.submission as {
        id: string;
        state: string;
        origin: string;
        bundle_id: string;
        files: { storage_state: string }[];
      };
      const storedCount = sub.files.filter((f) => f.storage_state === "stored").length;
      process.stdout.write(
        `Submission ${sub.id}: state=${sub.state} origin=${sub.origin} bundle=${sub.bundle_id.slice(0, 12)}… files=${storedCount}/${sub.files.length}\n`,
      );
    } else {
      const list = (result.submissions ?? []) as { id: string; state: string; origin: string }[];
      if (list.length === 0) {
        process.stdout.write("No submissions found.\n");
      } else {
        for (const sub of list) {
          process.stdout.write(`${sub.id}  ${sub.state.padEnd(22, " ")}  ${sub.origin}\n`);
        }
      }
    }
    process.exitCode = 0;
    return;
  }

  if (command === "look") {
    const [subcommand, ...lookRest] = rest;
    if (subcommand !== "sanitize") {
      throw new Error("Usage: atum-app look sanitize [files...] [--dir <app-dir>] [--check] [--json]");
    }
    const { values, positionals } = parseArgs({
      args: lookRest,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        check: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const result = runLookSanitize({
      appDir: values.dir ?? process.cwd(),
      files: positionals.length > 0 ? positionals : undefined,
      check: values.check,
    });
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const file of result.files) {
        const note = file.reason ? ` (${file.reason})` : "";
        process.stdout.write(`${file.status.padEnd(12, " ")}  ${file.file}${note}\n`);
      }
      process.stdout.write(`${result.summary}\n`);
    }
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === "doctor") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        dir: { type: "string" },
        "use-registry": { type: "boolean", default: false },
        registry: { type: "string" },
        "protocol-version": { type: "string" },
        "adapter-version": { type: "string" },
        "devkit-version": { type: "string" },
        "min-adapter-version": { type: "string" },
      },
    });
    const result = runDoctor({
      appDir: values.dir ?? process.cwd(),
      useRegistry: values["use-registry"],
      registry: values.registry,
      protocolVersion: values["protocol-version"],
      adapterVersion: values["adapter-version"],
      devkitVersion: values["devkit-version"],
      minAdapterVersion: values["min-adapter-version"],
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n`);
  printHelp();
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`atum-app error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
