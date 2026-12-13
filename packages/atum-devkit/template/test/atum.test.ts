import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

test("atum-app verify passes all S1 L1 checks and reports L2 unavailable", () => {
  const appDir = resolve(import.meta.dirname, "..");
  const cli = join(appDir, "node_modules", ".bin", "atum-app");
  execFileSync(cli, ["verify"], { cwd: appDir, stdio: "inherit" });

  const report = JSON.parse(readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"));
  assert.equal(report.profile, "atum.app-conformance-report/1");
  assert.equal(report.mode, "partial");
  assert.equal(report.summary.fail, 0);
  assert.equal(report.summary.all_l1_passed, true);
  assert.equal(report.summary.handoff_ready, false);
  assert.ok(report.summary.unavailable > 0);
});
