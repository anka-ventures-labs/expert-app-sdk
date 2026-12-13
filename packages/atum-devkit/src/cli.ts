#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runDoctor } from "./doctor.js";
import { runHandoff } from "./handoff.js";
import { runInit } from "./init.js";
import { formatVerifySummary, runVerify } from "./verify.js";

function printHelp(): void {
  process.stdout.write(
    [
      "atum-app — Atum app starter, local L2 conformance harness, and handoff CLI",
      "",
      "Usage:",
      "  atum-app init [dir] --bootstrap-dir <dir> [--slug <slug>] [--name <name>] [--origin <https-origin>] [--port <port>] [--skip-lock] [--force]",
      "  atum-app init [dir] --bootstrap-manifest <file> [...]",
      "  atum-app verify [--dir <app-dir>] [--url <http-base>] [--origin <https-origin>] [--open-route <id>] [--transport bot_api|legacy_turn|none] [--no-report]",
      "  atum-app verify --attest --url <deployed-url> --deployed-revision <rev> --runner <id> [--trusted-protocol <path>] [--probe-config-out <file>] [--wait-ready-ms <ms>] [--out <file>] [--dir <app-dir>]",
      "  atum-app handoff [--dir <app-dir>] [--out <bundle-dir>]",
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
    runInit({
      targetDir,
      slug: values.slug,
      name: values.name,
      origin: values.origin,
      port,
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
        "deployed-revision": { type: "string" },
        runner: { type: "string" },
        out: { type: "string" },
        "trusted-protocol": { type: "string" },
        "protocol-reference": { type: "string" },
        "probe-config-out": { type: "string" },
        "wait-ready-ms": { type: "string" },
      },
    });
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
    process.stdout.write(
      [
        `Handoff bundle written to ${result.bundleDir}`,
        `Submission digest: ${result.submissionDigest}`,
        `Report SHA-256: ${result.reportSha256}`,
        `App revision: ${result.appRevision} (clean)`,
        `Protocol: @atum-platform/app-protocol@${result.protocolVersion} (mode: ${result.protocolMode})`,
        "",
      ].join("\n"),
    );
    process.exitCode = 0;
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
