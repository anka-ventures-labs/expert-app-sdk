import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const tag = process.argv[2];
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
  throw new Error("Release tags must have the form vMAJOR.MINOR.PATCH");
}

const packages = resolve(import.meta.dirname, "..", "packages");
for (const directory of readdirSync(packages)) {
  const manifest = JSON.parse(readFileSync(join(packages, directory, "package.json"), "utf8"));
  if (
    `v${manifest.version}` !== tag ||
    manifest.private ||
    manifest.publishConfig?.access !== "public" ||
    manifest.publishConfig?.provenance !== true
  ) {
    throw new Error(`Invalid release metadata for ${directory} at ${tag}`);
  }
}
