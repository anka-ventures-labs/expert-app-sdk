import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "..", "..");
const templateSource = join(packageRoot, "template");
const templateDest = join(packageRoot, "dist", "template");
const protocolReferenceSource = join(repoRoot, "release", "app-protocol", "reference.json");
const protocolReferenceDest = join(packageRoot, "dist", "protocol-reference.json");
const cliPath = join(packageRoot, "dist", "cli.js");

if (!existsSync(templateSource)) {
  throw new Error(`Missing template directory at ${templateSource}`);
}
if (!existsSync(protocolReferenceSource)) {
  throw new Error(`Missing protocol reference at ${protocolReferenceSource}`);
}

rmSync(templateDest, { recursive: true, force: true });
mkdirSync(join(packageRoot, "dist"), { recursive: true });
cpSync(templateSource, templateDest, { recursive: true });
cpSync(join(packageRoot, "src", "icon-decoder.mjs"), join(packageRoot, "dist", "icon-decoder.mjs"));

// Bundle the reviewed @atum-platform/app-protocol file digest reference into dist/
// so registry-mode verify & handoff can cryptographically verify installed node_modules bytes
// without mutating release/app-protocol/reference.json.
const ref = JSON.parse(readFileSync(protocolReferenceSource, "utf8"));
const bundledReference = {
  name: ref.name,
  version: ref.version,
  files: ref.reviewedArchive?.files ?? {},
  manifest: ref.reviewedArchive?.manifest ?? {},
  manifestChanges: ref.manifestChanges ?? {},
};
writeFileSync(protocolReferenceDest, `${JSON.stringify(bundledReference, null, 2)}\n`, "utf8");

if (existsSync(cliPath)) {
  chmodSync(cliPath, 0o755);
}
