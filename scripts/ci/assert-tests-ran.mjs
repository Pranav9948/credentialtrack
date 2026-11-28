#!/usr/bin/env node
/**
 * CI guard: fail if any test was skipped, or if any database test file did not run.
 *
 *   node scripts/ci/assert-tests-ran.mjs vitest-report.json
 *
 * Reads Vitest's JSON report. Every file in tests/db/*.test.ts (discovered from disk, so
 * new database test files are covered automatically) must have run at least one test,
 * and no test anywhere may be skipped, pending or marked todo.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const reportPath = process.argv[2] ?? "vitest-report.json";
const report = JSON.parse(readFileSync(reportPath, "utf8"));

const problems = [];
const perFile = new Map();

for (const file of report.testResults ?? []) {
  const name = basename(file.name);
  const results = file.assertionResults ?? [];
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const t of results) {
    if (t.status === "passed") counts.passed++;
    else if (t.status === "failed") counts.failed++;
    else counts.skipped++; // skipped / pending / todo / disabled
  }
  perFile.set(file.name.replace(/\\/g, "/"), counts);
  if (counts.skipped > 0) problems.push(`${name}: ${counts.skipped} test(s) skipped`);
}

const dbFiles = readdirSync("tests/db").filter((f) => f.endsWith(".test.ts"));
if (dbFiles.length === 0) problems.push("no database test files found in tests/db");

let dbTests = 0;
for (const f of dbFiles) {
  const entry = [...perFile.entries()].find(([path]) => path.endsWith(`/tests/db/${f}`));
  const ran = entry ? entry[1].passed + entry[1].failed : 0;
  dbTests += ran;
  if (ran === 0) problems.push(`tests/db/${f}: no tests ran (database tests must not be skipped)`);
  console.log(`  tests/db/${f.padEnd(28)} ${String(ran).padStart(3)} ran`);
}

const totals = {
  total: report.numTotalTests,
  passed: report.numPassedTests,
  failed: report.numFailedTests,
  skipped: (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0),
};
console.log(
  `Tests: ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped of ${totals.total}; database tests: ${dbTests} in ${dbFiles.length} files`,
);
if (totals.skipped > 0) problems.push(`${totals.skipped} test(s) skipped in total`);

if (problems.length > 0) {
  console.error("❌ Test coverage guard failed:\n  - " + problems.join("\n  - "));
  process.exit(1);
}
console.log("✅ No skipped tests; every database test file ran.");
