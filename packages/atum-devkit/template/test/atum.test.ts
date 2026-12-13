import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { AppConformanceReportSchema } from "@atum-platform/app-protocol";

test("atum-app verify passes all L2 static and HTTP conformance checks", () => {
  const appDir = resolve(import.meta.dirname, "..");
  const cli = join(appDir, "node_modules", ".bin", "atum-app");
  execFileSync(cli, ["verify"], { cwd: appDir, stdio: "inherit" });

  const raw = JSON.parse(readFileSync(join(appDir, "atum", "conformance-report.json"), "utf8"));
  const report = AppConformanceReportSchema.parse(raw);
  assert.equal(report.profile, "atum.app-conformance-report/1");
  assert.equal(report.level, "L2");
  assert.equal(report.partial, false);
  assert.equal(report.checks.filter((c) => c.status === "fail").length, 0);
  assert.equal(report.checks.filter((c) => c.status === "unavailable").length, 0);
});
