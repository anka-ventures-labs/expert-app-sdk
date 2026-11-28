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

describe("workflow dependency boundary", () => {
  it("has no package dependency edge", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as PackageMetadata;

    expect(packageJson).toMatchObject({
      name: "@anka-ventures/expert-workflows",
    });
    expect(
      [
        packageJson.dependencies,
        packageJson.devDependencies,
        packageJson.optionalDependencies,
        packageJson.peerDependencies,
      ].flatMap((section) => Object.keys(section ?? {})),
    ).toEqual([]);
  });

  it("imports no database, queue, provider, UI, Atum, or commerce package", async () => {
    const sourceDirectory = fileURLToPath(new URL("../src", import.meta.url));
    const source = (
      await Promise.all(
        (await readdir(sourceDirectory))
          .filter((name) => name.endsWith(".ts"))
          .sort()
          .map((name) => readFile(`${sourceDirectory}/${name}`, "utf8")),
      )
    ).join("\n");
    const externalImports = [
      ...source.matchAll(/from\s+["']([^"'.][^"']*)["']/g),
    ].map((match) => match[1]);

    expect(externalImports).toEqual([]);
    expect(source).not.toMatch(
      /(?:@supabase\/|pg-boss|react|@atum[/-]|expert-commerce|stripe|payos|setTimeout|setInterval)/i,
    );
  });
});
