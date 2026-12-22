// Copies the Atum panel publisher into the React package's build input, so
// expert-react can ship it without depending on expert-atum. The copy is
// ignored by git: packages/atum/src/panel-context.ts is the only source.
import { readFileSync, writeFileSync } from "node:fs";

const source = new URL("../packages/atum/src/panel-context.ts", import.meta.url);
const copy = new URL("../packages/react/src/panel-context.ts", import.meta.url);

const bytes = readFileSync(source);
if (/^\s*(?:import|export\s[^;]*\sfrom)\b/mu.test(bytes.toString("utf8"))) {
  throw new Error("panel-context.ts must not import anything: it is copied into expert-react as is");
}
let existing;
try {
  existing = readFileSync(copy);
} catch {
  // First build.
}
if (!existing?.equals(bytes)) writeFileSync(copy, bytes);
