import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function run(command: string, args: readonly string[], cwd: string): string {
  return execFileSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function packWorkspace(workspace: string, destination: string): { readonly path: string; readonly files: string[] } {
  const out = run(
    "npm",
    ["pack", "--ignore-scripts", "--workspace", workspace, "--json", "--pack-destination", destination],
    REPO_ROOT,
  );
  const parsed = JSON.parse(out) as [{ readonly filename: string }];
  const tarballPath = join(destination, parsed[0].filename);
  const files = run("tar", ["-tzf", tarballPath], REPO_ROOT).split("\n").filter(Boolean).sort();
  return { path: tarballPath, files };
}

describe("packed @anka-ventures/expert-atum-id tarball consumer verification", () => {
  it("packs cleanly, installs standalone with zero missing deps, typechecks, and blocks browser bundles", async () => {
    // Ensure compiled dist/ exists before packing
    run("npm", ["run", "build:runtime"], REPO_ROOT);
    run("npm", ["run", "build:atum"], REPO_ROOT);
    run("npm", ["run", "build:atum-id"], REPO_ROOT);

    const tempDir = mkdtempSync(join(tmpdir(), "atum-id-pack-check-"));
    try {
      const atumIdPack = packWorkspace("packages/atum-id", tempDir);
      const atumPack = packWorkspace("packages/atum", tempDir);
      const runtimePack = packWorkspace("packages/runtime", tempDir);

      // Verify tarball contains ONLY dist/, package.json, README.md, LICENSE, NOTICE (no fixtures/tests!)
      const allowedRoot = new Set([
        "package/package.json",
        "package/README.md",
        "package/LICENSE",
        "package/NOTICE",
      ]);
      for (const file of atumIdPack.files) {
        expect(
          file.startsWith("package/dist/") || allowedRoot.has(file),
          `Unexpected file in tarball: ${file}`,
        ).toBe(true);
      }
      for (const req of allowedRoot) {
        expect(atumIdPack.files).toContain(req);
      }

      // 1. Standalone consumer (ONLY @anka-ventures/expert-atum-id, NO @anka-ventures/expert-atum)
      const standaloneDir = join(tempDir, "standalone-consumer");
      run("mkdir", [standaloneDir], tempDir);
      writeFileSync(
        join(standaloneDir, "package.json"),
        JSON.stringify(
          {
            name: "atum-id-standalone-consumer",
            private: true,
            type: "module",
            dependencies: {
              "@anka-ventures/expert-atum-id": `file:${atumIdPack.path}`,
            },
          },
          null,
          2,
        ),
      );
      run("npm", ["install", "--ignore-scripts", "--no-package-lock"], standaloneDir);

      // Verify runtime ESM execution in standalone consumer
      const runtimeCheck = run(
        "node",
        [
          "--input-type=module",
          "-e",
          `const sdk = await import("@anka-ventures/expert-atum-id");
          const op = await sdk.generateClientKeyPair({ kid: "op-pack-1" });
          const rp = await sdk.generateClientKeyPair({ kid: "rp-pack-1" });
          const client = sdk.createAtumIdClient({
            clientId: "pack-consumer",
            redirectUri: "https://consumer.example/auth/atum/callback",
            opJwks: { keys: [op.publicJwk] },
            clientPrivateJwk: rp.privateJwk,
          });
          const { authorizationUrl, transaction } = await client.beginAuthorization({ intent: "sign_in" });
          if (!authorizationUrl.startsWith("https://id.atumplatform.com/authorize?")) process.exit(1);
          if (transaction.clientId !== "pack-consumer") process.exit(1);
          const digest = sdk.computeLinkCompleteRequestDigest({
            url: "https://id.atumplatform.com/link/complete",
            accessToken: "UDqK8NRUEuv6ZX-Fr9D8m8jsJTv6ILZ_uYIVlKDRlcU",
            claimId: "11111111-1111-4111-8111-111111111111",
            claimToken: "w2DYjezxuCeHY94JbgkVe196vz8GFwFlCw1WvN47_Sc",
          });
          if (digest !== "9b5d33a0149c14c3bf667ccc1d23a3f8d2836bcf752d7239b5115c90130938d0") process.exit(1);
          console.log("STANDALONE_OK");`,
        ],
        standaloneDir,
      );
      expect(runtimeCheck).toBe("STANDALONE_OK");

      // Verify TypeScript consumer types compile cleanly with strict mode
      writeFileSync(
        join(standaloneDir, "check.ts"),
        `import {
          createAtumIdClient,
          generateClientKeyPair,
          computeLinkCompleteRequestDigest,
          type AtumIdClient,
          type AtumIdVerifiedClaims,
        } from "@anka-ventures/expert-atum-id";

        export async function check(): Promise<AtumIdClient> {
          const op = await generateClientKeyPair({ kid: "op-ts" });
          const rp = await generateClientKeyPair({ kid: "rp-ts" });
          const digest: string = computeLinkCompleteRequestDigest({
            url: "https://id.atumplatform.com/link/complete",
            accessToken: "a".repeat(43),
            claimId: "11111111-1111-4111-8111-111111111111",
            claimToken: "b".repeat(43),
          });
          void digest;
          const fn = (c: AtumIdVerifiedClaims) => c.atum_link_state === "never_linked" ? c.atum_link_attempt : null;
          void fn;
          return createAtumIdClient({
            clientId: "ts-consumer",
            redirectUri: "https://consumer.example/cb",
            opJwks: { keys: [op.publicJwk] },
            clientPrivateJwk: rp.privateJwk,
          });
        }
        `,
      );
      writeFileSync(
        join(standaloneDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["check.ts"],
        }),
      );
      const tscBin = join(REPO_ROOT, "node_modules", ".bin", "tsc");
      run(tscBin, ["-p", join(standaloneDir, "tsconfig.json")], standaloneDir);

      // Verify browser bundling resolves ONLY browser-guard.js with zero private-key/OIDC leakage
      const browserEntry = join(standaloneDir, "browser-entry.mjs");
      writeFileSync(browserEntry, `export * from "@anka-ventures/expert-atum-id";\n`);
      const bundle = await rolldown({
        input: browserEntry,
        platform: "browser",
        logLevel: "silent",
      });
      const { output } = await bundle.generate({ format: "esm" });
      await bundle.close();
      const bundledCode = output.map((f) => (f.type === "chunk" ? f.code : "")).join("\n");
      expect(bundledCode).toContain("server-only");
      expect(bundledCode).not.toContain("PrivateKeyJwt");
      expect(bundledCode).not.toContain("generateClientKeyPair");
      expect(bundledCode).not.toContain("SignJWT");

      // 2. Combined consumer verifying ./lifecycle subpath with @anka-ventures/expert-atum
      const combinedDir = join(tempDir, "combined-consumer");
      run("mkdir", [combinedDir], tempDir);
      writeFileSync(
        join(combinedDir, "package.json"),
        JSON.stringify(
          {
            name: "atum-id-combined-consumer",
            private: true,
            type: "module",
            dependencies: {
              "@anka-ventures/expert-runtime": `file:${runtimePack.path}`,
              "@anka-ventures/expert-atum": `file:${atumPack.path}`,
              "@anka-ventures/expert-atum-id": `file:${atumIdPack.path}`,
            },
          },
          null,
          2,
        ),
      );
      run("npm", ["install", "--ignore-scripts", "--no-package-lock"], combinedDir);
      const lifecycleCheck = run(
        "node",
        [
          "--input-type=module",
          "-e",
          `const lc = await import("@anka-ventures/expert-atum-id/lifecycle");
          const orig = await import("@anka-ventures/expert-atum/lifecycle");
          if (lc.createAtumLifecycleHandler !== orig.createAtumLifecycleHandler) process.exit(1);
          if (typeof lc.matchesVerifiedAtumIdIdentity !== "function") process.exit(1);
          console.log("LIFECYCLE_OK");`,
        ],
        combinedDir,
      );
      expect(lifecycleCheck).toBe("LIFECYCLE_OK");

      // Verify LICENSE in tarball matches repo LICENSE
      const repoLicense = readFileSync(join(REPO_ROOT, "LICENSE"), "utf8").trim();
      const tarLicense = run("tar", ["-xOzf", atumIdPack.path, "package/LICENSE"], REPO_ROOT).trim();
      expect(tarLicense).toBe(repoLicense);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);
});
