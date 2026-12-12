// Shared by the release verifier and the candidate installer. Atum publishes
// two contract packages the SDK builds on. Before a contract version is on npm,
// or when Atum tests a change against the SDK, each one is supplied as a packed
// archive through its environment variable.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export const CONTRACT_PACKAGES = [
  {
    name: "@atum-platform/specialist-protocol",
    variable: "EXPERT_SDK_PROTOCOL_SPEC",
    range: "^0.1.0",
  },
  {
    name: "@atum-platform/app-protocol",
    variable: "EXPERT_SDK_APP_PROTOCOL_SPEC",
    range: "^0.1.0",
  },
];

/** The npm spec to install, from the environment or the registry default. */
export function contractSpec(contract, environment = process.env) {
  return environment[contract.variable] ?? `${contract.name}@${contract.range}`;
}

/** The absolute archive path of a `file:` spec, otherwise `undefined`. */
export function candidateArchive(spec) {
  if (!spec.startsWith("file:")) return undefined;
  const path = resolve(spec.slice("file:".length));
  if (!path.endsWith(".tgz") || !statSync(path).isFile()) {
    throw new Error(`Expected a packed .tgz archive, got ${spec}`);
  }
  return path;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function filesIn(directory, skipNodeModules) {
  const found = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!(skipNodeModules && entry.name === "node_modules")) visit(path);
      } else {
        found.push(relative(directory, path));
      }
    }
  };
  visit(directory);
  return found.sort();
}

/**
 * Prove that the package installed at `installed` is byte-for-byte the archive,
 * so a check cannot silently run against a registry copy.
 */
export function verifyInstalledArchive(archive, installed, expectedName) {
  const scratch = mkdtempSync(join(tmpdir(), "expert-sdk-contract-"));
  try {
    execFileSync("tar", ["-xzf", archive, "-C", scratch]);
    const unpacked = join(scratch, "package");
    const manifest = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8"));
    if (manifest.name !== expectedName) {
      throw new Error(`${archive} contains ${manifest.name}, expected ${expectedName}`);
    }
    const expected = filesIn(unpacked, false);
    const actual = filesIn(installed, true);
    if (expected.join("\n") !== actual.join("\n")) {
      throw new Error(`${expectedName} at ${installed} has a different file list from ${archive}`);
    }
    for (const file of expected) {
      if (sha256(join(unpacked, file)) !== sha256(join(installed, file))) {
        throw new Error(`${expectedName} file ${file} differs from ${archive}`);
      }
    }
    return {
      name: manifest.name,
      version: manifest.version,
      archiveSha256: sha256(archive),
      files: expected.length,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
