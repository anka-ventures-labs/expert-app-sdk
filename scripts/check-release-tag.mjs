import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { releasePackages, releaseVersion } from "./release-packages.mjs";

const tag = process.argv[2];
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
  throw new Error("Release tags must have the form vMAJOR.MINOR.PATCH");
}

const packages = resolve(import.meta.dirname, "..", "packages");
for (const directory of releasePackages) {
  const manifest = JSON.parse(readFileSync(join(packages, directory, "package.json"), "utf8"));
  if (
    manifest.name !== `@anka-ventures/expert-${directory}` ||
    manifest.version !== releaseVersion(directory, tag.slice(1)) ||
    manifest.private ||
    manifest.publishConfig?.access !== "public" ||
    manifest.publishConfig?.provenance !== true
  ) {
    throw new Error(`Invalid release metadata for ${directory} at ${tag}`);
  }
}
