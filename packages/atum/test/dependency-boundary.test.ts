import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

interface PackageMetadata {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
}

async function sourceIn(directory: string): Promise<string> {
  const names = (await readdir(directory))
    .filter((name) => name.endsWith(".ts"))
    .sort();
  return (
    await Promise.all(names.map((name) => readFile(`${directory}/${name}`, "utf8")))
  ).join("\n");
}

describe("Atum adapter dependency boundary", () => {
  it("has only the two supported peer contracts", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as PackageMetadata;

    expect(packageJson).toMatchObject({
      name: "@anka-ventures/expert-atum",
      peerDependencies: {
        "@anka-ventures/expert-runtime": "^0.1.0 || ^0.2.0 || ^0.3.0",
        "@atum-platform/specialist-protocol": "^0.1.0",
      },
    });
    expect(Object.keys(packageJson.peerDependencies ?? {}).sort()).toEqual([
      "@anka-ventures/expert-runtime",
      "@atum-platform/specialist-protocol",
    ]);
    expect(packageJson.dependencies).toBeUndefined();
    expect(packageJson.optionalDependencies).toBeUndefined();
    expect(packageJson.devDependencies).toBeUndefined();
  });

  it("imports no framework, database, model, financial, or app policy package", async () => {
    const packageRoot = fileURLToPath(new URL("..", import.meta.url));
    const source = await sourceIn(`${packageRoot}/src`);
    const externalImports = [...source.matchAll(/from\s+["']([^"'.][^"']*)["']/g)]
      .map((match) => match[1])
      .sort();

    expect([...new Set(externalImports)]).toEqual([
      "@anka-ventures/expert-runtime",
      "@atum-platform/specialist-protocol",
      "@atum-platform/specialist-protocol/adapter",
      "node:crypto",
    ]);
    expect(source).not.toMatch(
      /(?:next(?:\/|["'])|@supabase\/|@ai-sdk\/|["']ai["']|stripe|payos|billing|payment)/i,
    );

    // Browser-safe entry points must not import any Node built-in.
    const botApiSource = await readFile(`${packageRoot}/src/bot-api.ts`, "utf8");
    expect(botApiSource).not.toMatch(/from\s+["']node:/);
  });

  it("keeps everything a browser entry point reaches free of outside imports", async () => {
    const source = fileURLToPath(new URL("../src/", import.meta.url));
    const reached: Record<string, string[]> = {};
    const visit = async (name: string): Promise<void> => {
      if (reached[name]) return;
      const text = await readFile(`${source}${name}`, "utf8");
      const imports = [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((match) => String(match[1]));
      reached[name] = imports;
      for (const path of imports) {
        expect(path, name).toMatch(/^\.\/[a-z-]+\.js$/);
        await visit(path.slice(2).replace(/\.js$/, ".ts"));
      }
    };
    for (const entry of ["bot-api.ts", "actions.ts", "panel-context.ts"]) await visit(entry);
    expect(Object.keys(reached).sort()).toEqual(["actions.ts", "bot-api.ts", "panel-context.ts"]);
    // expert-react ships a copy of this file, so it must stand alone.
    expect(reached["panel-context.ts"]).toEqual([]);
  });

  it("does not add Atum to runtime metadata or source", async () => {
    const runtimeRoot = fileURLToPath(new URL("../../runtime", import.meta.url));
    const runtimePackage = JSON.parse(
      await readFile(`${runtimeRoot}/package.json`, "utf8"),
    ) as PackageMetadata;
    const dependencyNames = [
      runtimePackage.dependencies,
      runtimePackage.devDependencies,
      runtimePackage.optionalDependencies,
      runtimePackage.peerDependencies,
    ].flatMap((section) => Object.keys(section ?? {}));
    const runtimeSource = await sourceIn(`${runtimeRoot}/src`);

    expect(dependencyNames).not.toContain("@atum-platform/specialist-protocol");
    expect(runtimeSource.toLowerCase()).not.toMatch(/@atum[/-]/);
  });
});
