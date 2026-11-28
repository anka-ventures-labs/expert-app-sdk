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

describe("runtime dependency boundary", () => {
  it("has no dependency edge or source import for Atum", async () => {
    const runtimeRoot = fileURLToPath(new URL("..", import.meta.url));
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as PackageMetadata;

    expect(packageJson).toMatchObject({
      name: "@anka-ventures/expert-runtime",
    });

    const dependencySections = [
      packageJson.dependencies,
      packageJson.devDependencies,
      packageJson.optionalDependencies,
      packageJson.peerDependencies,
    ];
    expect(dependencySections.flatMap((section) => Object.keys(section ?? {}))).toEqual(
      [],
    );

    const sourceDirectory = `${runtimeRoot}/src`;
    const sourceFiles = (await readdir(sourceDirectory))
      .filter((name) => name.endsWith(".ts"))
      .sort();
    const source = (
      await Promise.all(
        sourceFiles.map((name) =>
          readFile(`${sourceDirectory}/${name}`, "utf8"),
        ),
      )
    ).join("\n");

    expect(source.toLowerCase()).not.toMatch(/@atum[/-]/);
    expect(source).not.toMatch(
      /(?:from\s*|import\s*\(|require\s*\()\s*["'][^"']*atum/i,
    );
  });
});
