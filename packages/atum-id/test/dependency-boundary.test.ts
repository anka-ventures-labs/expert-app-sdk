import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

interface PackageMetadata {
  readonly name?: string;
  readonly license?: string;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
  readonly exports?: Record<string, Record<string, unknown>>;
}

async function sourceIn(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".ts")).sort();
  return (await Promise.all(names.map((name) => readFile(`${directory}/${name}`, "utf8")))).join("\n");
}

describe("Atum ID SDK dependency and server-only boundaries", () => {
  it("pins exact openid-client 6.8.8 and jose 6.3.1 versions and guards browser exports", async () => {
    const pkg = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as PackageMetadata;

    expect(pkg.name).toBe("@anka-ventures/expert-atum-id");
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.dependencies).toEqual({
      jose: "6.3.1",
      "openid-client": "6.8.8",
    });
    expect(pkg.peerDependencies).toEqual({
      "@anka-ventures/expert-atum": "^0.5.0",
    });
    expect(pkg.peerDependenciesMeta).toEqual({
      "@anka-ventures/expert-atum": { optional: true },
    });
    expect(pkg.exports?.["."]?.browser).toBe("./dist/browser-guard.js");
    expect(pkg.exports?.["./lifecycle"]?.browser).toBe("./dist/browser-guard.js");
  });

  it("browser guard throws immediately and imports nothing", async () => {
    const guardSource = await readFile(
      fileURLToPath(new URL("../src/browser-guard.ts", import.meta.url)),
      "utf8",
    );
    expect(guardSource).not.toMatch(/\bimport\b/u);
    await expect(import("../src/browser-guard.js")).rejects.toThrow(/server-only/iu);
  });

  it("imports only pinned libraries, Node crypto, and @anka-ventures/expert-atum/lifecycle", async () => {
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const source = await sourceIn(srcDir);
    const externalImports = [...source.matchAll(/from\s+["']([^"'.][^"']*)["']/gu)]
      .map((match) => match[1])
      .sort();

    expect([...new Set(externalImports)]).toEqual([
      "@anka-ventures/expert-atum/lifecycle",
      "jose",
      "node:crypto",
      "openid-client",
    ]);
    expect(source).not.toMatch(
      /(?:next(?:\/|["'])|@supabase\/|@ai-sdk\/|["']ai["']|stripe|payos|billing|payment)/iu,
    );
  });

  it("does not leak @anka-ventures/expert-atum-id into @anka-ventures/expert-runtime", async () => {
    const runtimeRoot = fileURLToPath(new URL("../../runtime", import.meta.url));
    const runtimeSource = await sourceIn(`${runtimeRoot}/src`);
    expect(runtimeSource.toLowerCase()).not.toContain("atum-id");
  });
});
