// Install packed Atum contract archives into this workspace in place of the
// registry copies, then prove the installed files match the archives. Use it
// to build, typecheck and test the SDK against an unpublished contract:
//
//   EXPERT_SDK_PROTOCOL_SPEC=file:/path/atum-platform-specialist-protocol-x.y.z.tgz \
//   EXPERT_SDK_APP_PROTOCOL_SPEC=file:/path/atum-platform-app-protocol-x.y.z.tgz \
//   node scripts/install-contract-candidates.mjs
//
// Pass --check to verify an earlier installation without reinstalling. The
// installation changes node_modules only: package.json and the lockfile stay
// untouched, and `npm ci` restores the registry copies.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

import {
  CONTRACT_PACKAGES,
  candidateArchive,
  verifyInstalledArchive,
} from "./contract-candidates.mjs";

const root = resolve(import.meta.dirname, "..");
const candidates = CONTRACT_PACKAGES.flatMap((contract) => {
  const spec = process.env[contract.variable];
  if (!spec) return [];
  const archive = candidateArchive(spec);
  if (!archive) throw new Error(`${contract.variable} must be file:/path/to/archive.tgz`);
  return [{ ...contract, archive }];
});

if (candidates.length === 0) {
  throw new Error(
    `Set ${CONTRACT_PACKAGES.map(({ variable }) => variable).join(" and/or ")} to file: archives`,
  );
}

if (!process.argv.includes("--check")) {
  execFileSync("npm", [
    "install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund",
    ...candidates.map(({ archive }) => archive),
  ], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
}

const verified = candidates.map(({ name, archive }) =>
  verifyInstalledArchive(archive, join(root, "node_modules", name), name));
process.stdout.write(`${JSON.stringify({ installed: verified }, null, 2)}\n`);
