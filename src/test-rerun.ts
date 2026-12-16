/**
 * Decide whether a failed Vitest run failed only on machine-load symptoms, so
 * the failing tests can run once more with fewer workers before validation
 * fails. Any other failure fails as before.
 */

/**
 * What `scripts/failure-reporter.mjs` writes: each test file, with its failed
 * tests (and failed suites, `suite: true`) and their error messages, in the
 * shape of Vitest's `json` reporter.
 */
export interface VitestJsonReport {
  /** Errors outside any test; any of them fails the run without a rerun. */
  unhandledErrors?: number;
  testResults?: Array<{
    name?: string;
    status?: string;
    message?: string;
    assertionResults?: Array<{
      fullName?: string;
      status?: string;
      /** A failed describe block (its hook failed), not a single test. */
      suite?: boolean;
      failureMessages?: string[] | null;
    }>;
  }>;
}

/** Load symptoms: timeouts, and files or folders another process holds. */
const loadSymptoms: Array<[string, RegExp]> = [
  ["timeout", /\b(?:Test|Hook) timed out in \d+\s?ms/i],
  ["timeout", /\bran over \d+s; stopping its child processes/],
  ["EBUSY", /\bEBUSY\b|resource busy or locked/i],
  ["locked folder", /being used by another process/i],
];

/** The load symptom a failure message shows, if it shows only load. */
export function loadSymptom(message: string): string | undefined {
  for (const [name, pattern] of loadSymptoms)
    if (pattern.test(message)) return name;
  return undefined;
}

export type RerunPlan =
  | {
      rerun: true;
      /** Test files to run again. */
      files: string[];
      /** Full names of the failing tests; absent when whole files rerun. */
      testNames?: string[];
      /** How many tests or files failed, and on which symptoms. */
      summary: string;
    }
  | { rerun: false; reason: string };

/**
 * Plan a rerun when every failure in the report is a load symptom. A file that
 * failed without a failing test (a suite-level error) reruns as a whole.
 */
export function planLoadRerun(report: VitestJsonReport | undefined): RerunPlan {
  if (!report?.testResults)
    return { rerun: false, reason: "no test report to inspect" };
  if (report.unhandledErrors)
    return {
      rerun: false,
      reason: `the run had ${report.unhandledErrors} unhandled error${report.unhandledErrors === 1 ? "" : "s"}`,
    };
  const files = new Set<string>();
  const testNames: string[] = [];
  const symptoms = new Set<string>();
  let wholeFiles = false;
  for (const file of report.testResults) {
    const failed = (file.assertionResults ?? []).filter(
      (test) => test.status === "failed",
    );
    if (failed.length === 0 && file.status !== "failed") continue;
    if (!file.name)
      return { rerun: false, reason: "a failing file is unnamed" };
    if (failed.length === 0) {
      const symptom = loadSymptom(file.message ?? "");
      if (!symptom)
        return {
          rerun: false,
          reason: `${file.name} failed on something other than load`,
        };
      symptoms.add(symptom);
      wholeFiles = true;
      files.add(file.name);
      continue;
    }
    for (const test of failed) {
      const symptom = loadSymptom((test.failureMessages ?? []).join("\n"));
      const name = test.fullName ?? "";
      if (!symptom)
        return {
          rerun: false,
          reason: `"${name}" failed on something other than load`,
        };
      symptoms.add(symptom);
      // A failed suite's tests did not run; rerun its whole file.
      if (test.suite) wholeFiles = true;
      else testNames.push(name);
    }
    files.add(file.name);
  }
  if (files.size === 0)
    return {
      rerun: false,
      reason:
        "the run failed outside any test (for example an unhandled error)",
    };
  const count = wholeFiles
    ? `${files.size} file${files.size === 1 ? "" : "s"}`
    : `${testNames.length} test${testNames.length === 1 ? "" : "s"}`;
  return {
    rerun: true,
    files: [...files],
    ...(wholeFiles ? {} : { testNames }),
    summary: `${count} failed only on ${[...symptoms].join(", ")}`,
  };
}

/** A `--testNamePattern` matching exactly these full test names. */
export function testNamePattern(names: string[]): string {
  const escaped = [...new Set(names)].map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return `^(?:${escaped.join("|")})$`;
}

/** Workers for the rerun: half the first run's, at least one. */
export function rerunWorkers(firstRun: number): number {
  return Math.max(1, Math.floor(firstRun / 2));
}

/** Which tests a run covers: all requested (`undefined`) or a rerun's subset. */
export interface RerunSelection {
  files: string[];
  testNamePattern?: string;
}

/** Run tests once; when they fail only on load, rerun the failures once with fewer workers. */
export async function runWithLoadRerun(
  workers: number,
  run: (
    selection: RerunSelection | undefined,
    workers: number,
  ) => Promise<{ code: number; report?: VitestJsonReport }>,
  log: (line: string) => void,
): Promise<number> {
  const first = await run(undefined, workers);
  if (first.code === 0) return 0;
  const plan = planLoadRerun(first.report);
  if (!plan.rerun) {
    log(`Test failures not rerun: ${plan.reason}.`);
    return first.code;
  }
  const fewer = rerunWorkers(workers);
  const counted = (n: number) => `${n} worker${n === 1 ? "" : "s"}`;
  log(
    `Load-only test failures: ${plan.summary} with ${counted(workers)}. Rerunning them once with ${counted(fewer)}.`,
  );
  const rerun = await run(
    {
      files: plan.files,
      ...(plan.testNames
        ? { testNamePattern: testNamePattern(plan.testNames) }
        : {}),
    },
    fewer,
  );
  log(
    rerun.code === 0
      ? `Load-only rerun passed with ${counted(fewer)}.`
      : `Load-only rerun still failed with ${counted(fewer)}; validation fails.`,
  );
  return rerun.code === 0 ? 0 : rerun.code;
}
