import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  queueCapacity,
  ownerAlive,
  queueBypasses,
  queueEntries,
  queueRoot,
  queueSettings,
} from "./build-queue.js";
import { redactSecrets } from "./redaction.js";
import { runtimePaths } from "./runtime.js";
import type {
  Command,
  CommandResult,
  QueueLoadNote,
  TargetCheck,
  ValidationFailureRecord,
  ValidationRerun,
} from "./types.js";

// Bounds keep session records and incidents small while retaining the part of
// the output that normally names the failure (test runners summarise last).
export const outputTailLines = 60;
export const outputTailBytes = 6 * 1024;
const logStreamBytes = 8 * 1024 * 1024;
const maxFailingTests = 20;
const maxFailureLocations = 10;
const maxSignatureLength = 200;

export type ValidationOutputEvidence = Pick<
  ValidationFailureRecord,
  | "exitCode"
  | "outputTail"
  | "logPath"
  | "logError"
  | "failingTests"
  | "firstErrorLine"
  | "failureLocations"
>;

/** Bounded tail of `text`, by line count and UTF-8 size, without partial characters. */
export function boundedTail(
  text: string,
  maxLines = outputTailLines,
  maxBytes = outputTailBytes,
): { text: string; truncated: boolean } {
  const trimmed = text.replace(/\s+$/, "");
  let lines = trimmed ? trimmed.split(/\r?\n/) : [];
  let truncated = lines.length > maxLines;
  lines = lines.slice(-maxLines);
  let value = lines.join("\n");
  while (Buffer.byteLength(value) > maxBytes) {
    truncated = true;
    if (lines.length > 1) {
      lines.shift();
      value = lines.join("\n");
    } else {
      const bytes = Buffer.from(value);
      value = bytes.subarray(bytes.length - maxBytes).toString("utf8");
      // Drop a leading replacement character from a split multi-byte sequence.
      value = value.replace(/^\uFFFD+/, "");
      break;
    }
  }
  return { text: value, truncated };
}

/**
 * Strip terminal controls and redact secrets. Very large output keeps only its
 * last `logStreamBytes`, starting at a whole line so no secret is cut in half
 * where the redaction patterns could no longer recognise it.
 */
function clean(
  text: string,
  env: NodeJS.ProcessEnv,
): { text: string; omittedBytes: number } {
  const bytes = Buffer.byteLength(text);
  let kept = text;
  if (bytes > logStreamBytes) {
    kept = Buffer.from(text)
      .subarray(bytes - logStreamBytes)
      .toString("utf8");
    const newline = kept.indexOf("\n");
    kept = newline >= 0 ? kept.slice(newline + 1) : "";
  }
  return {
    text: redactSecrets(stripVTControlCharacters(kept), env),
    omittedBytes: bytes - Buffer.byteLength(kept),
  };
}

function normalizeName(line: string): string {
  return line
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s+\[?\d+(?:\.\d+)?\s?m?s\]?$/, "")
    .slice(0, maxSignatureLength);
}

const failingTestPatterns: RegExp[] = [
  // Vitest/Jest failure headings: " FAIL  test/a.test.ts > suite > name",
  // optionally after a Vitest project label (" FAIL  |unit| test/a.test.ts").
  // The first token must be a file so other tools' "FAIL <check>" lines differ.
  /^\s*FAIL\s+(?:\|[^|\s]+\|\s+)?(\S+\.[A-Za-z0-9]+(?:\s.*)?)$/,
  // Vitest/Jest/Mocha per-test markers.
  /^\s*[×✗✕✖]\s+(\S.*)$/,
  // pytest summary: "FAILED tests/test_a.py::test_b - AssertionError".
  /^FAILED\s+(\S+)/,
  // Go: "--- FAIL: TestName (0.00s)".
  /^\s*--- FAIL:\s+(\S+)/,
  // Rust: "test module::name ... FAILED".
  /^test\s+(\S+)\s+\.\.\.\s+FAILED$/,
  // TAP/node:test: "not ok 3 - name".
  /^\s*not ok\s+\d+\s+-?\s*(\S.*?)(?:\s+#.*)?$/,
  // Bun: "(fail) suite > name [1.23ms]".
  /^\s*\(fail\)\s+(\S.*)$/,
];

const errorLinePattern =
  /(?:\berror\b|\bERR!|\bfatal\b|\bexception\b|\bpanic(?:ked)?\b|^\[(?:error|warn)\])/i;
// Error class names such as "AssertionError:" or "TypeError:".
const errorClassPattern = /\b[A-Z][A-Za-z]*Error\b/;

/**
 * Extract the failing test names and the first error line from redacted
 * output. Vitest prints failures as both "×" markers and "FAIL" headings; the
 * headings carry the file and are preferred when present.
 */
export function failureSignature(
  stdout: string,
  stderr: string,
): { failingTests?: string[]; firstErrorLine?: string } {
  const lines = `${stderr}\n${stdout}`.split(/\r?\n/);
  const byPattern = failingTestPatterns.map(
    (pattern) =>
      new Set(
        lines.flatMap((line) => {
          const match = pattern.exec(line);
          return match?.[1] ? [normalizeName(match[1])] : [];
        }),
      ),
  );
  const names = byPattern.find((set) => set.size > 0);
  const errorLine = lines.find(
    (line) =>
      (errorLinePattern.test(line) || errorClassPattern.test(line)) &&
      // pnpm's lifecycle trailer repeats the exit code, not the cause.
      !/ELIFECYCLE|Command failed with exit code/.test(line),
  );
  return {
    ...(names
      ? { failingTests: [...names].sort().slice(0, maxFailingTests) }
      : {}),
    ...(errorLine ? { firstErrorLine: normalizeName(errorLine) } : {}),
  };
}

const sourceExtensions =
  "[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|swift|php|vue|svelte";
// A line worth scanning names a source file followed by ":<line>" or "(<line>,".
const locationHint = new RegExp(`\\.(?:${sourceExtensions})(?::\\d|\\(\\d)`);
const locationPattern = new RegExp(
  `((?:[A-Za-z]:)?[^\\s()'"\`<>|,:]+\\.(?:${sourceExtensions}))(?::(\\d+)(?::\\d+)?|\\((\\d+),\\d+\\))`,
  "g",
);
const maxLocationLineLength = 500;

/** Whether a repository-relative path is a test file by common conventions. */
export function isTestPath(path: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__|spec)\//i.test(path) ||
    /[._-](?:test|spec)s?\.[A-Za-z]+$/i.test(path) ||
    /(?:^|\/)test_[^/]*\.py$/.test(path)
  );
}

/**
 * Source locations ("file:line") named in failure output: stack frames,
 * Vitest's "❯ file:line" pointers, compiler "file(line,col)" errors. Paths
 * under `cwd` become repository-relative; dependency frames are dropped. Test
 * files come first because they name what failed.
 */
export function failureLocations(
  stdout: string,
  stderr: string,
  cwd?: string,
): string[] {
  const root = cwd ? `${cwd.replaceAll("\\", "/").replace(/\/+$/, "")}/` : "";
  const fold = (value: string) =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const found = new Set<string>();
  for (const line of `${stderr}\n${stdout}`.split(/\r?\n/)) {
    if (line.length > maxLocationLineLength || !locationHint.test(line))
      continue;
    for (const match of line.matchAll(locationPattern)) {
      let path = match[1]!.replaceAll("\\", "/");
      if (root && fold(path).startsWith(fold(root)))
        path = path.slice(root.length);
      path = path.replace(/^\.\//, "");
      if (path.startsWith("//") || /(?:^|\/)node_modules\//.test(path))
        continue;
      found.add(`${path}:${match[2] ?? match[3]}`);
    }
  }
  const all = [...found];
  return [
    ...all.filter((location) => isTestPath(locationFile(location))),
    ...all.filter((location) => !isTestPath(locationFile(location))),
  ].slice(0, maxFailureLocations);
}

/**
 * Whether the session changed `file`, as a test runner reported it: absolute,
 * relative to the repository, or relative to a workspace package
 * ("tests/a.test.ts" for "apps/hub/tests/a.test.ts"). `repositoryFiles` lists
 * every file in the validated tree. "unknown" when the name fits a changed
 * file but could be another file too, or when that list is unavailable.
 */
export function fileChange(
  file: string,
  changedPaths: string[],
  repositoryFiles?: string[],
): "changed" | "unchanged" | "unknown" {
  const slashed = file.replaceAll("\\", "/");
  const ignoreCase =
    process.platform === "win32" || /^[A-Za-z]:\//.test(slashed);
  const fold = (value: string) => (ignoreCase ? value.toLowerCase() : value);
  const name = fold(slashed).replace(/^(?:\.\.?\/)+/, "");
  const changed = new Set(changedPaths.map(fold));
  if (changed.has(name)) return "changed";

  const endingWithName = (paths: Iterable<string>) =>
    [...paths].filter((path) => path === name || path.endsWith(`/${name}`));
  const existing = (repositoryFiles ?? []).map(fold);
  let candidates = endingWithName(existing);
  // A file the session deleted is not in the tree, but can still be named.
  if (candidates.length === 0) candidates = endingWithName(changed);
  if (candidates.some((path) => changed.has(path)))
    return repositoryFiles && candidates.length === 1 ? "changed" : "unknown";
  if (candidates.length > 0) return "unchanged";

  // An absolute path contains its repository path. The longest one is the
  // file: "/repo/apps/hub/tests/a.ts" also ends with a root "tests/a.ts".
  const contained = [...existing, ...changed]
    .filter((path) => name.endsWith(`/${path}`))
    .sort((left, right) => right.length - left.length)[0];
  return contained !== undefined && changed.has(contained)
    ? "changed"
    : "unchanged";
}

/** The test file a failing test name starts with, if it names one. */
export function testNameFile(name: string): string | undefined {
  // "test/a.test.ts > suite > name" (Vitest), "tests/test_a.py::test_b" (pytest).
  const file = name.split(/\s+>\s+|::/)[0]!.replaceAll("\\", "/");
  return !/\s/.test(file) && sourceFilePattern.test(file) ? file : undefined;
}

/** The file part of a "file:line" location. */
export function locationFile(location: string): string {
  return location.replace(/:\d+$/, "");
}

const sourceFilePattern = new RegExp(`\\.(?:${sourceExtensions})$`);

/** Files a failure names: failing test files, then failure locations. */
export function failureFiles(
  failure: Pick<ValidationFailureRecord, "failingTests" | "failureLocations">,
): string[] {
  const files = new Set<string>();
  for (const name of failure.failingTests ?? []) {
    const file = testNameFile(name);
    if (file) files.add(file);
  }
  for (const location of failure.failureLocations ?? [])
    files.add(locationFile(location));
  return [...files];
}

/**
 * Preserve a failed validation command's output as bounded, redacted evidence.
 * A full redacted log is written under the runtime logs directory when the
 * command belongs to a session; ad-hoc callers keep only the in-record tail.
 */
export async function captureValidationOutput(
  result: CommandResult,
  context: {
    command: Command;
    cwd: string;
    phase: "source" | "integration";
    attempt: number;
    sessionId?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ValidationOutputEvidence> {
  const env = context.env ?? process.env;
  const cleanedStdout = clean(result.stdout, env);
  const cleanedStderr = clean(result.stderr, env);
  const stdout = cleanedStdout.text;
  const stderr = cleanedStderr.text;
  const stdoutTail = boundedTail(stdout);
  const stderrTail = boundedTail(stderr);
  const locations = failureLocations(stdout, stderr, context.cwd);
  const evidence: ValidationOutputEvidence = {
    exitCode: result.code,
    outputTail: {
      stdout: stdoutTail.text,
      stderr: stderrTail.text,
      truncated: stdoutTail.truncated || stderrTail.truncated,
    },
    ...failureSignature(stdout, stderr),
    ...(locations.length ? { failureLocations: locations } : {}),
  };
  if (!context.sessionId) return evidence;
  try {
    const directory = join(runtimePaths().logs, "validation");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeSession = context.sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
    const path = join(
      directory,
      `${safeSession}-${context.phase}-${stamp}-${randomBytes(3).toString("hex")}.log`,
    );
    const stream = (
      label: string,
      cleaned: { text: string; omittedBytes: number },
    ) =>
      `--- ${label}${cleaned.omittedBytes ? ` (earliest ${cleaned.omittedBytes} bytes omitted)` : ""} ---\n${cleaned.text}\n`;
    await writeFile(
      path,
      [
        `command: ${redactSecrets(context.command.join(" "), env)}`,
        `cwd: ${context.cwd}`,
        `phase: ${context.phase}`,
        `attempt: ${context.attempt}`,
        `exit code: ${result.code}`,
        `recorded: ${new Date().toISOString()}`,
        "Output is redacted on a best-effort basis; review before sharing.",
        "",
        stream("stdout", cleanedStdout),
        stream("stderr", cleanedStderr),
      ].join("\n"),
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    evidence.logPath = path;
  } catch (error) {
    evidence.logError = error instanceof Error ? error.message : String(error);
  }
  return evidence;
}

/**
 * Sample the shared build queue after a command fails. A command that ran has
 * already released its slot when its result returns, so it is counted back in:
 * `running` then describes the load the command finished under. Failures before
 * or without a completed run (such as a queue wait timeout) are not added.
 */
export async function sampleQueueLoad(
  countFailedCommand: boolean,
  failedCommandBypassed = false,
): Promise<QueueLoadNote> {
  const sampledAt = new Date().toISOString();
  try {
    const root = queueRoot();
    const [settings, entries, bypasses] = await Promise.all([
      queueSettings(root),
      queueEntries(root),
      queueBypasses(root),
    ]);
    const limit = queueCapacity(settings);
    // A command that bypassed the queue never held a slot, so it is counted
    // with the other bypassing commands rather than as a running entry.
    const self = countFailedCommand ? 1 : 0;
    const bypassed =
      bypasses.filter((bypass) => ownerAlive(bypass)).length +
      (failedCommandBypassed ? self : 0);
    return {
      sampledAt,
      running:
        entries.filter((entry) => entry.state === "running").length +
        (failedCommandBypassed ? 0 : self),
      waiting: entries.filter(
        (entry) => entry.state === "waiting" && ownerAlive(entry),
      ).length,
      capacity: Number.isFinite(limit) ? limit : "unlimited",
      ...(bypassed ? { bypassed } : {}),
    };
  } catch (error) {
    return {
      sampledAt,
      unavailable: error instanceof Error ? error.message : String(error),
    };
  }
}

export function describeQueueLoad(load: QueueLoadNote): string {
  if (load.unavailable !== undefined)
    return `unavailable (${load.unavailable})`;
  return `${load.running ?? 0} running, ${load.waiting ?? 0} waiting (capacity ${load.capacity ?? "unknown"})${load.bypassed ? `, ${load.bypassed} bypassing the queue` : ""}`;
}

/**
 * Other validations on this machine when the command failed: the queue
 * sample without the failed command itself, which it counts when it ran.
 */
export function otherValidations(
  failure: ValidationFailureRecord,
): { running: number; waiting: number } | undefined {
  const load = failure.queueLoad;
  if (!load || load.unavailable !== undefined) return undefined;
  const self = failure.exitCode !== undefined ? 1 : 0;
  return {
    running: Math.max(0, (load.running ?? 0) + (load.bypassed ?? 0) - self),
    waiting: load.waiting ?? 0,
  };
}

/** The queue sample in words, without the failed command itself. */
function describeOtherValidations(failure: ValidationFailureRecord): string {
  const others = otherValidations(failure);
  if (!others) return "";
  if (others.running + others.waiting === 0)
    return "; no other validation running or waiting";
  return `; other validations: ${others.running} running, ${others.waiting} waiting`;
}

/** A bounded "a; b; c (+2 more)" list. */
export function listSome(
  values: string[],
  limit = 5,
  separator = "; ",
): string {
  return `${values.slice(0, limit).join(separator)}${values.length > limit ? ` (+${values.length - limit} more)` : ""}`;
}

/** One line naming a test that failed in an unchanged file and passed on rerun. */
export function describeValidationRerun(rerun: ValidationRerun): string {
  return `Flaky test passed on rerun (${rerun.phase} validation): ${rerun.test} in ${rerun.file}${rerun.firstError ? `; first error: ${rerun.firstError}` : ""}`;
}

/** BYT-444: the target check of failing unchanged files, in one line. */
export function describeTargetCheck(check: TargetCheck): string {
  const at = `${check.targetBranch}${check.targetCommit ? ` at ${check.targetCommit.slice(0, 12)}` : ""}`;
  const files = check.files.join(", ");
  switch (check.outcome) {
    case "failing-on-target":
      return `Failing files on the target (${at}): ${files} fail there too, so they are already failing or flaky on ${check.targetBranch}, not caused by this session${check.firstErrorLine ? `; first error: ${check.firstErrorLine}` : ""}${check.logPath ? `; full output ${check.logPath}` : ""}`;
    case "passing-on-target":
      return check.targetMoved
        ? `Failing files on the target (${at}): ${files} pass there, and ${check.targetBranch} has commits this session lacks, which likely fix them; seshx catch-up brings them in`
        : `Failing files on the target (${at}): ${files} pass there, at this session's base, so they fail only with this session's change`;
    case "unconfirmed":
      return `Failing files on the target (${at}): the run exited 0 without showing that it ran ${files}`;
    case "not-run":
      return `Failing files on the target: not checked (${check.reason ?? "unknown reason"})`;
  }
}

/** Test files by name: under a test folder, `*.test.*`/`*.spec.*`, or pytest's `test_*.py`/`*_test.py`. */
const testFilePattern =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/;

/** BYT-444: the changed paths that are test files and still exist under `cwd`. */
export function changedTestFiles(
  changedPaths: string[],
  cwd: string,
): string[] {
  return changedPaths
    .map((path) => path.replaceAll("\\", "/"))
    .filter(
      (path) =>
        testFilePattern.test(path) &&
        sourceFilePattern.test(path) &&
        existsSync(join(cwd, path)),
    );
}

/** Whether a command's output shows a test runner's summary (Vitest, Jest, node:test, pytest, Go). */
export function ranTests(result: { stdout: string; stderr: string }): boolean {
  const output = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
  return /^\s*(?:Test Files\s+\d+ passed|Tests?:\s+\d+ passed|Test Suites:\s+\d+ passed|# pass \d+|ℹ pass \d+)|=+ \d+ passed\b|^ok\s+\S+\s+[\d.]+s$/m.test(
    output,
  );
}

/** Whether `named` (as a runner printed it) is the repository-relative `path`. */
export function sameFile(named: string, path: string): boolean {
  const name = named.replaceAll("\\", "/").replace(/^(?:\.\.?\/)+/, "");
  return (
    name === path || name.endsWith(`/${path}`) || path.endsWith(`/${name}`)
  );
}

/** Preserved evidence of a validation failure as label/value pairs. */
export function validationFailureEvidence(
  failure: ValidationFailureRecord,
): Array<[string, string]> {
  const lines: Array<[string, string]> = [];
  if (failure.failingTests?.length)
    lines.push(["failing tests", listSome(failure.failingTests)]);
  if (failure.failureLocations?.length)
    lines.push([
      "failure locations",
      listSome(failure.failureLocations, 5, ", "),
    ]);
  if (failure.firstErrorLine)
    lines.push(["first error line", failure.firstErrorLine]);
  if (failure.queueLoad)
    lines.push([
      "build queue at failure",
      `${describeQueueLoad(failure.queueLoad)}${describeOtherValidations(failure)}`,
    ]);
  const rerun = failure.unchangedFileRerun;
  if (rerun)
    lines.push([
      "rerun of unchanged failing files",
      `${rerun.outcome === "failed" ? `failed again (exit ${rerun.exitCode ?? "unknown"})` : "exited 0 without naming every file"}: ${rerun.command.join(" ")}${rerun.failingTests?.length ? `; failing tests: ${listSome(rerun.failingTests, 3)}` : ""}${rerun.firstErrorLine ? `; first error: ${rerun.firstErrorLine}` : ""}${rerun.logPath ? `; full output ${rerun.logPath}` : ""}`,
    ]);
  if (rerun?.targetCheck)
    lines.push(["on the target", describeTargetCheck(rerun.targetCheck)]);
  const repeat = failure.changedTestRepeat;
  if (repeat)
    lines.push([
      "repeat of changed test files",
      `run ${repeat.run}/${repeat.runs} failed (exit ${repeat.exitCode}): ${repeat.command.join(" ")}${repeat.failingTests?.length ? `; failing tests: ${listSome(repeat.failingTests, 3)}` : ""}${repeat.logPath ? `; full output ${repeat.logPath}` : ""}`,
    ]);
  if (failure.logPath) lines.push(["full output log", failure.logPath]);
  else if (failure.logError)
    lines.push(["full output log unavailable", failure.logError]);
  if (failure.outputTail)
    lines.push([
      "output tail",
      `kept in the failure record (${failure.outputTail.truncated ? "bounded" : "complete"}, redacted)`,
    ]);
  return lines.map(([label, value]) => [
    label,
    stripVTControlCharacters(value),
  ]);
}
