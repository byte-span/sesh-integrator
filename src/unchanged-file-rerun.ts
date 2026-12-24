/**
 * Rerun failing test files a session did not change, once, before a validation
 * failure blocks delivery. A test that fails in a file the session never
 * touched and passes when its file runs again is likely flaky: validation
 * passes and the rerun is recorded so the test stays visible for a fix.
 */
import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
  Command,
  CommandResult,
  Session,
  ValidationFailureRecord,
  ValidationRerun,
} from "./types.js";
import {
  failureFiles,
  failureSignature,
  fileChange,
  testNameFile,
} from "./validation-output.js";

export type UnchangedFileRerunPlan =
  | { rerun: true; files: string[]; command: Command }
  | { rerun: false; reason: string };

/**
 * Plan the rerun from the first run's evidence. Every failing test must name
 * its file, and no file the failure names (test files and failure locations)
 * may be one the session changed or possibly changed. Anything else blocks as
 * before.
 */
export function planUnchangedFileRerun(
  command: Command,
  failure: Pick<
    ValidationFailureRecord,
    "exitCode" | "failingTests" | "failureLocations"
  >,
  changedPaths: string[],
  repositoryFiles?: string[],
): UnchangedFileRerunPlan {
  if (failure.exitCode === undefined)
    return { rerun: false, reason: "the command did not run to an exit code" };
  const tests = failure.failingTests ?? [];
  if (tests.length === 0)
    return { rerun: false, reason: "no failing test files were identified" };
  const files: string[] = [];
  for (const test of tests) {
    const file = testNameFile(test);
    if (!file)
      return { rerun: false, reason: `"${test}" does not name its test file` };
    if (!files.includes(file)) files.push(file);
  }
  const named = failureFiles(failure);
  const having = (change: ReturnType<typeof fileChange>) =>
    named.filter(
      (file) => fileChange(file, changedPaths, repositoryFiles) === change,
    );
  const changed = having("changed");
  if (changed.length)
    return {
      rerun: false,
      reason: `this session changed ${changed.join(", ")}`,
    };
  const unknown = having("unknown");
  if (unknown.length)
    return {
      rerun: false,
      reason: `could not tell whether this session changed ${unknown.join(", ")}`,
    };
  return { rerun: true, files, command: rerunCommand(command, files) };
}

/**
 * The validation command limited to `files`: the files are passed on to the
 * repository's test runner. npm needs "--" before script arguments; pnpm,
 * yarn, bun and direct runners (vitest, jest, pytest) take them as they are.
 */
export function rerunCommand(command: Command, files: string[]): Command {
  const program = basename(command[0]).replace(/\.(?:cmd|exe|ps1)$/i, "");
  const separator = program === "npm" && !command.includes("--") ? ["--"] : [];
  return [...command, ...separator, ...files];
}

/** Keep each rerun that passed on the session, so status and delivery show it. */
export function recordValidationReruns(
  session: Pick<Session, "validationReruns">,
  reruns: ValidationRerun[] | undefined,
): void {
  if (!reruns?.length) return;
  session.validationReruns = [...(session.validationReruns ?? []), ...reruns];
}

/**
 * Whether the rerun passed and actually ran the failing files: exit 0, no
 * failing test in its output, and either every file named in the output
 * (most runners print each file they run) or a summary that exactly that many
 * test files ran and passed. Vitest 4 and later print no line for a passing
 * file when the output is not a terminal, only "Test Files  N passed (N)";
 * Jest prints "Test Suites: N passed, N total". A command that ignored the file
 * arguments and passed without running them does not count.
 */
export function rerunPassed(
  result: CommandResult,
  files: string[],
): "passed" | "failed" | "unconfirmed" {
  if (result.code !== 0) return "failed";
  const output = stripVTControlCharacters(
    `${result.stdout}\n${result.stderr}`,
  ).replaceAll("\\", "/");
  if (failureSignature(result.stdout, result.stderr).failingTests?.length)
    return "failed";
  if (files.every((file) => output.includes(file))) return "passed";
  return passedFileCounts(output).includes(files.length)
    ? "passed"
    : "unconfirmed";
}

/** Test file counts from summaries where every file ran and passed. */
const fileSummaryPatterns = [
  // Vitest: " Test Files  2 passed (2)". Skipped or failed files add "| 1 skipped".
  /^\s*Test Files\s+(\d+) passed \((\d+)\)\s*$/gm,
  // Jest: "Test Suites: 2 passed, 2 total".
  /^\s*Test Suites:\s+(\d+) passed, (\d+) total\s*$/gm,
];

function passedFileCounts(output: string): number[] {
  return fileSummaryPatterns.flatMap((pattern) =>
    [...output.matchAll(pattern)]
      .filter((match) => match[1] === match[2])
      .map((match) => Number(match[1])),
  );
}
