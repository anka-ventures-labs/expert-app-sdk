import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..");
const templateSource = join(packageRoot, "template");
const templateDest = join(packageRoot, "dist", "template");
const cliPath = join(packageRoot, "dist", "cli.js");

if (!existsSync(templateSource)) {
  throw new Error(`Missing template directory at ${templateSource}`);
}

rmSync(templateDest, { recursive: true, force: true });
mkdirSync(join(packageRoot, "dist"), { recursive: true });
cpSync(templateSource, templateDest, { recursive: true });

if (existsSync(cliPath)) {
  chmodSync(cliPath, 0o755);
}
