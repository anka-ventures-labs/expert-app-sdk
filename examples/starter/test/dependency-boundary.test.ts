import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

interface PackageMetadata {
  readonly name?: string;
  readonly private?: boolean;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

async function sourceIn(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".ts"));
  return (await Promise.all(
    names.map((name) => readFile(`${directory}/${name}`, "utf8")),
  )).join("\n");
}

describe("starter dependency boundary", () => {
  it("is a private example that depends only on the three SDK packages", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const metadata = JSON.parse(
      await readFile(`${root}/package.json`, "utf8"),
    ) as PackageMetadata;
    expect(metadata).toMatchObject({
      name: "@anka-ventures/expert-starter-example",
      private: true,
      dependencies: {
        "@anka-ventures/expert-atum": "^0.5.0",
        "@anka-ventures/expert-atum-id": "^0.1.0",
        "@anka-ventures/expert-runtime": "^0.3.0",
      },
    });
    expect(metadata.devDependencies).toBeUndefined();
    expect(metadata.peerDependencies).toBeUndefined();
    expect(metadata.optionalDependencies).toBeUndefined();
    expect(Object.keys(metadata.dependencies ?? {}).sort()).toEqual([
      "@anka-ventures/expert-atum",
      "@anka-ventures/expert-atum-id",
      "@anka-ventures/expert-runtime",
    ]);
  });

  it("imports no framework, database, provider, tool, or financial runtime", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const source = await sourceIn(`${root}/src`);
    const imports = [...source.matchAll(/from\s+["']([^"'.][^"']*)["']/g)]
      .map((match) => match[1]);
    expect([...new Set(imports)].sort()).toEqual([
      "@anka-ventures/expert-atum",
      "@anka-ventures/expert-atum-id",
      "@anka-ventures/expert-atum/bot-api",
      "@anka-ventures/expert-runtime",
      "@anka-ventures/expert-runtime/actions",
      "@anka-ventures/expert-runtime/proxy",
      "@anka-ventures/expert-runtime/server-truth",
      "node:crypto",
    ]);
    expect(source).not.toMatch(
      /(?:next(?:\/|["'])|@supabase\/|@ai-sdk\/|["']ai["']|stripe|payos|billing|payment|toolCall|toolResult)/i,
    );
  });

  it("does not add Atum to the core runtime metadata or source", async () => {
    const runtimeRoot = fileURLToPath(new URL("../../../packages/runtime", import.meta.url));
    const metadata = JSON.parse(
      await readFile(`${runtimeRoot}/package.json`, "utf8"),
    ) as PackageMetadata;
    const dependencies = [
      metadata.dependencies,
      metadata.devDependencies,
      metadata.peerDependencies,
      metadata.optionalDependencies,
    ].flatMap((section) => Object.keys(section ?? {}));
    expect(dependencies).not.toContain("@atum-platform/specialist-protocol");
    expect((await sourceIn(`${runtimeRoot}/src`)).toLowerCase()).not.toMatch(/@atum[/-]/);
  });
});
