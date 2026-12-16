#!/usr/bin/env node
// `pnpm test`: run Vitest with a worker count sized from the build queue and
// what the machine has free, and when the run fails only on load symptoms
// (timeouts, EBUSY or locked folders), run just those tests once more with half
// the workers. Arguments pass through to `vitest run`. Needs `dist` (pretest).
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (path) => import(pathToFileURL(join(root, path)).href);
const { plannedWorkersVariable, resolveTestWorkers } = await load(
  "dist/worker-budget.js",
);
const { runWithLoadRerun } = await load("dist/test-rerun.js");
const vitest = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

const args = process.argv.slice(2);
// Naming any reporter replaces Vitest's defaults, which add GitHub annotations in CI.
const reporters = [
  "--reporter=default",
  ...(process.env.GITHUB_ACTIONS ? ["--reporter=github-actions"] : []),
];

let child;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (child) child.kill(signal);
    else process.exit(130);
  });

function vitestRun(vitestArgs, env = {}) {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [vitest, "run", ...vitestArgs], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      child = undefined;
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

// A caller's own worker flag wins; run Vitest unchanged.
if (args.some((arg) => /^--max-?workers\b/i.test(arg)))
  process.exit(await vitestRun(args));

const budget = await resolveTestWorkers();
process.stderr.write(
  `Vitest workers: ${budget.maxWorkers} (${budget.source})\n`,
);
const scratch = await mkdtemp(join(tmpdir(), "sesh-vitest-"));
let code;
try {
  code = await runWithLoadRerun(
    budget.maxWorkers,
    async (selection, workers) => {
      const reportPath = join(scratch, `report-${workers}.json`);
      const selected = selection
        ? [
            ...selection.files,
            ...(selection.testNamePattern
              ? ["--testNamePattern", selection.testNamePattern]
              : []),
          ]
        : args;
      const code = await vitestRun(
        [
          ...selected,
          ...reporters,
          "--reporter=./scripts/failure-reporter.mjs",
        ],
        {
          [plannedWorkersVariable]: String(workers),
          SESH_VITEST_FAILURE_REPORT: reportPath,
        },
      );
      let report;
      try {
        report = JSON.parse(await readFile(reportPath, "utf8"));
      } catch {
        // No report: the rerun plan says so.
      }
      return { code, report };
    },
    (line) => process.stderr.write(`${line}\n`),
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
process.exit(code);
