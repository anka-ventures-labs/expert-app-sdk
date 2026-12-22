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

describe("commerce dependency boundary", () => {
  it("has no dependency edges or external source imports", async () => {
    const packageRoot = fileURLToPath(new URL("..", import.meta.url));
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as PackageMetadata;

    expect(packageJson).toMatchObject({
      name: "@anka-ventures/expert-commerce",
    });
    const dependencyNames = [
      packageJson.dependencies,
      packageJson.devDependencies,
      packageJson.optionalDependencies,
      packageJson.peerDependencies,
    ].flatMap((section) => Object.keys(section ?? {}));
    expect(dependencyNames).toEqual([]);

    const sourceFiles = (await readdir(`${packageRoot}/src`))
      .filter((name) => name.endsWith(".ts"))
      .sort();
    const coreFiles = sourceFiles.filter((name) => name !== "payos.ts");
    const coreSource = (
      await Promise.all(
        coreFiles.map((name) =>
          readFile(`${packageRoot}/src/${name}`, "utf8"),
        ),
      )
    ).join("\n");
    const coreExternalImports = [
      ...coreSource.matchAll(/from\s+["']([^"'.][^"']*)["']/g),
    ].map((match) => match[1]);

    expect(coreExternalImports).toEqual([]);
    expect(coreSource).not.toMatch(
      /@atum|react|next(?:\/|["'])|@supabase\/|stripe|payos|zalopay/i,
    );

    // Optional ./payos subpath may use only Node built-in node:crypto (zero npm deps).
    const payosSource = await readFile(`${packageRoot}/src/payos.ts`, "utf8");
    const payosExternalImports = [
      ...payosSource.matchAll(/from\s+["']([^"'.][^"']*)["']/g),
    ].map((match) => match[1]);
    expect(payosExternalImports).toEqual(["node:crypto"]);
    expect(payosSource).not.toMatch(
      /@payos\/node|@atum|react|next(?:\/|["'])|@supabase\/|stripe|zalopay/i,
    );
  });
});
