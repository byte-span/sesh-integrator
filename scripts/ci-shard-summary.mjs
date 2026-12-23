#!/usr/bin/env node
// CI only: summarize one Windows test shard from its Vitest JSON report, so
// the shard totals can be added up against the full suite's test count.
// Usage: node scripts/ci-shard-summary.mjs <report.json> <shard> <count>
// Prints one line, and writes it with the shard's file list to
// $GITHUB_STEP_SUMMARY when set. A missing report prints why and exits 0:
// the test step already failed the job.
import { appendFileSync, readFileSync } from "node:fs";

const [reportPath, shard, count] = process.argv.slice(2);
if (!reportPath || !shard || !count) {
  process.stderr.write(
    "Usage: node scripts/ci-shard-summary.mjs <report.json> <shard> <count>\n",
  );
  process.exit(2);
}

let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (error) {
  process.stdout.write(
    `Shard ${shard} of ${count}: no test report (${error.message})\n`,
  );
  process.exit(0);
}

const files = (report.testResults ?? [])
  .map((file) => String(file.name).split("\\").join("/"))
  .map((name) => name.slice(name.lastIndexOf("/test/") + 1) || name)
  .sort();
const skipped = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
const line = `Shard ${shard} of ${count}: ${files.length} test files, ${report.numTotalTests ?? 0} tests (${report.numPassedTests ?? 0} passed, ${report.numFailedTests ?? 0} failed, ${skipped} skipped) on the first run`;
process.stdout.write(`${line}\n`);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### ${line}`,
      "",
      "<details><summary>Test files</summary>",
      "",
      ...files.map((file) => `- \`${file}\``),
      "",
      "</details>",
      "",
    ].join("\n"),
  );
