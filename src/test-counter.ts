import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Test counts from a check's output, for any test runner. Known runners are
 * detected from their plain output; a checks.json `progress` declaration
 * names the runner or gives patterns, and wins over detection. Counting is
 * best effort: unknown output gives no counts and never fails a check.
 * Canonical description: docs/configuration.md (Test progress).
 */
export const TEST_RUNNERS = [
  "vitest",
  "jest",
  "pytest",
  "tap",
  "unittest",
  "node-test",
  "bun",
  "cargo",
  "go",
] as const;

export type TestRunner = (typeof TEST_RUNNERS)[number];
export type TestUnit = "files" | "tests" | "packages";
const UNITS: readonly TestUnit[] = ["files", "tests", "packages"];

export interface TestCounts {
  /** `pattern` when only a declaration's patterns counted. */
  runner: TestRunner | "pattern";
  unit: TestUnit;
  finished: number;
  /** Known up front for some runners, else only from a final summary. */
  total: number | null;
}

/** A checks.json `progress` entry: how one check reports its test counts. */
export interface ProgressDeclaration {
  /** A known runner's output format, or `none` for a check without tests. */
  runner?: TestRunner | "none";
  /** Regular expression whose first group is the total, such as `^Found (\d+) tests`. */
  total?: string;
  /** Regular expression matching one finished test, or whose first group is the finished count. */
  finished?: string;
  unit?: TestUnit;
}

/** Validate a checks.json `progress` entry; returns an error or undefined. */
export function progressDeclarationError(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "expected an object";
  const entry = value as Record<string, unknown>;
  for (const key of Object.keys(entry))
    if (!["runner", "total", "finished", "unit"].includes(key))
      return `unknown field ${key}`;
  if (
    entry.runner !== undefined &&
    entry.runner !== "none" &&
    !TEST_RUNNERS.includes(entry.runner as TestRunner)
  )
    return `runner must be one of ${[...TEST_RUNNERS, "none"].join(", ")}`;
  if (entry.unit !== undefined && !UNITS.includes(entry.unit as TestUnit))
    return `unit must be one of ${UNITS.join(", ")}`;
  for (const key of ["total", "finished"] as const) {
    const pattern = entry[key];
    if (pattern === undefined) continue;
    if (typeof pattern !== "string" || !pattern)
      return `${key} must be a regular expression`;
    try {
      new RegExp(pattern);
    } catch {
      return `${key} is not a valid regular expression`;
    }
  }
  if (
    entry.runner === "none" &&
    (entry.total !== undefined || entry.finished !== undefined)
  )
    return "runner none cannot have patterns";
  if (entry.runner === undefined && entry.finished === undefined)
    return "needs a runner or a finished pattern";
  return undefined;
}

type Parser = (counter: TestCounter, line: string) => boolean;

const FILE_LINE =
  /^\s*(?:[✓✔×✗❯↓]|PASS|FAIL)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b/;
const UNITTEST_RESULT =
  / \.\.\. (?:ok|FAIL|ERROR|skipped\b.*|expected failure|unexpected success)\s*$/;
const NODE_RESULT =
  /^(\s*)[✔✖﹣]\s+(.*?)\s+\(\d+(?:\.\d+)?m?s\)(?:\s+#\s+\w+.*)?\s*$/;

/**
 * Best-effort test counts from a check's output lines. Returns true from
 * `line` when the line changed the counts.
 */
export class TestCounter {
  runner: TestRunner | undefined;
  files = new Set<string>();
  finished = 0;
  total: number | null = null;
  /** node --test suite starts (`indent|name`), whose ✔ lines are not tests. */
  suites = new Set<string>();
  /** A failure recap repeats results; stop counting at it. */
  recap = false;
  goPackages = 0;
  private readonly declared: ProgressDeclaration | undefined;
  private readonly totalPattern: RegExp | undefined;
  private readonly finishedPattern: RegExp | undefined;
  private patternMatched = false;

  constructor(declaration?: ProgressDeclaration) {
    this.declared = declaration;
    if (declaration?.runner && declaration.runner !== "none")
      this.runner = declaration.runner;
    this.totalPattern = declaration?.total
      ? new RegExp(declaration.total)
      : undefined;
    this.finishedPattern = declaration?.finished
      ? new RegExp(declaration.finished)
      : undefined;
  }

  line(line: string): boolean {
    if (this.declared?.runner === "none") return false;
    let changed = false;
    // A declared finished pattern replaces the runner's own finished count.
    const before = this.finished;
    if (this.declared?.runner)
      changed = PARSERS[this.declared.runner](this, line);
    else if (!this.declared) {
      if (this.runner) changed = PARSERS[this.runner](this, line);
      else
        for (const runner of DETECTION_ORDER)
          if (PARSERS[runner](this, line)) {
            changed = true;
            break;
          }
    }
    if (this.finishedPattern) this.finished = before;
    return this.patterns(line) || changed;
  }

  private patterns(line: string): boolean {
    let changed = false;
    const total = this.totalPattern?.exec(line);
    if (total?.[1] !== undefined && /^\d+$/.test(total[1])) {
      this.total = Number(total[1]);
      this.patternMatched = changed = true;
    }
    const finished = this.finishedPattern?.exec(line);
    if (finished) {
      this.finished =
        finished[1] !== undefined && /^\d+$/.test(finished[1])
          ? Number(finished[1])
          : this.finished + 1;
      this.patternMatched = changed = true;
    }
    return changed;
  }

  counts(): TestCounts | null {
    const runner = this.runner ?? (this.patternMatched ? "pattern" : undefined);
    if (!runner) return null;
    const unit =
      this.declared?.unit ??
      (runner === "vitest" || runner === "jest"
        ? "files"
        : runner === "go" && this.goPackages > 0 && this.finished === 0
          ? "packages"
          : "tests");
    const finished =
      runner === "go" && unit === "packages" ? this.goPackages : this.finished;
    return { runner, unit, finished, total: this.total };
  }
}

function claim(counter: TestCounter, runner: TestRunner): true {
  counter.runner ??= runner;
  return true;
}

const pytest: Parser = (counter, line) => {
  let match;
  // "collected 120 items" then "... [ 45%]".
  if ((match = /^collected (\d+) items?/.exec(line))) {
    counter.total = Number(match[1]);
    return claim(counter, "pytest");
  }
  if (
    counter.runner === "pytest" &&
    (match = /\[\s*(\d{1,3})%\]\s*$/.exec(line))
  ) {
    counter.finished = Math.round(
      (Number(match[1]) / 100) * (counter.total ?? 0),
    );
    return true;
  }
  return false;
};

/** Vitest and Jest count finished test files; their summary gives the total. */
const files: Parser = (counter, line) => {
  let match;
  if ((match = /^\s*Test Files\s+.*\((\d+)\)\s*$/.exec(line))) {
    counter.runner = "vitest";
    counter.total = Number(match[1]);
    counter.finished = Math.max(counter.files.size, counter.total);
    return true;
  }
  if ((match = /^\s*Test Suites:.*?(\d+) total/.exec(line))) {
    counter.runner = "jest";
    counter.total = Number(match[1]);
    counter.finished = Math.max(counter.files.size, counter.total);
    return true;
  }
  // "✓ test/a.test.ts (5 tests) 12ms", "PASS src/a.spec.js".
  if ((match = FILE_LINE.exec(line))) {
    claim(counter, /^\s*(?:PASS|FAIL)\b/.test(line) ? "jest" : "vitest");
    if (counter.files.has(match[1]!)) return false;
    counter.files.add(match[1]!);
    counter.finished = Math.max(counter.finished, counter.files.size);
    return true;
  }
  return false;
};

/** TAP: the "1..120" plan and top-level "ok 3 - name" results. */
const tap: Parser = (counter, line) => {
  let match;
  if ((match = /^1\.\.(\d+)\s*$/.exec(line))) {
    counter.total = Number(match[1]);
    return claim(counter, "tap");
  }
  if ((match = /^(?:not )?ok (\d+)\b/.exec(line))) {
    counter.finished = Math.max(counter.finished, Number(match[1]));
    return claim(counter, "tap");
  }
  return false;
};

/**
 * Python unittest with -v: "test_x (pkg.mod.Case.test_x) ... ok" per test,
 * "Ran 120 tests in 3.2s" at the end. It prints no total up front.
 */
const unittest: Parser = (counter, line) => {
  let match;
  if ((match = /^Ran (\d+) tests? in \d/.exec(line))) {
    counter.total = Number(match[1]);
    counter.finished = Math.max(counter.finished, counter.total);
    return claim(counter, "unittest");
  }
  if (!UNITTEST_RESULT.test(line)) return false;
  // Detection needs the "name (dotted.path)" form; a docstring line
  // ("Says hello ... ok") counts once unittest is known.
  if (counter.runner !== "unittest" && !/^\w+ \([\w.]+\)/.test(line))
    return false;
  counter.finished += 1;
  return claim(counter, "unittest");
};

/**
 * node --test spec reporter: "✔ name (1.2ms)" per test, "▶ suite" before a
 * suite's tests and "ℹ tests 12" in the summary.
 */
const nodeTest: Parser = (counter, line) => {
  let match;
  if ((match = /^(\s*)▶ (.+?)\s*$/.exec(line))) {
    counter.suites.add(`${match[1]}|${match[2]}`);
    return false;
  }
  if ((match = /^ℹ tests (\d+)\s*$/.exec(line))) {
    counter.total = Number(match[1]);
    counter.finished = counter.total;
    return claim(counter, "node-test");
  }
  if (/^\s*✖ failing tests:/.test(line)) {
    counter.recap = true;
    return false;
  }
  if (counter.recap || !(match = NODE_RESULT.exec(line))) return false;
  if (counter.suites.has(`${match[1]}|${match[2]}`)) return false;
  counter.finished += 1;
  return claim(counter, "node-test");
};

/**
 * bun test: "(pass) name [1.00ms]" (or "✓ name [1.00ms]" in a terminal) per
 * test, and "Ran 12 tests across 3 files." at the end.
 */
const bun: Parser = (counter, line) => {
  let match;
  if ((match = /^Ran (\d+) tests? across \d+ files?/.exec(line))) {
    counter.total = Number(match[1]);
    counter.finished = Math.max(counter.finished, counter.total);
    return claim(counter, "bun");
  }
  if (/^\s*\d+ tests? failed:\s*$/.test(line)) {
    counter.recap = true;
    return false;
  }
  if (counter.recap) return false;
  const known = counter.runner === "bun";
  if (
    /^\s*\((?:pass|fail|skip|todo)\)\s+\S/.test(line) ||
    /^\s*[✓✗»]\s+.+\[\d+(?:\.\d+)?m?s\]\s*$/.test(line) ||
    (known && /^\s*[✓✗»]\s+\S/.test(line))
  ) {
    counter.finished += 1;
    return claim(counter, "bun");
  }
  return false;
};

/**
 * cargo test: "running 12 tests" per test binary (summed as the total
 * grows) and "test path::name ... ok" per test.
 */
const cargo: Parser = (counter, line) => {
  let match;
  if ((match = /^running (\d+) tests?\s*$/.exec(line))) {
    counter.total = (counter.total ?? 0) + Number(match[1]);
    return claim(counter, "cargo");
  }
  if (/^test \S.* \.\.\. (?:ok|FAILED|ignored\b.*)\s*$/.test(line)) {
    counter.finished += 1;
    return claim(counter, "cargo");
  }
  return false;
};

/**
 * go test: top-level "--- PASS: TestX" lines with -v, test events with
 * -json, otherwise finished packages ("ok  pkg 0.1s").
 */
const go: Parser = (counter, line) => {
  if (/^--- (?:PASS|FAIL|SKIP): \S/.test(line)) {
    counter.finished += 1;
    return claim(counter, "go");
  }
  if (line.startsWith("{") && /"Action":"(?:pass|fail|skip)"/.test(line)) {
    const test = /"Test":"([^"]+)"/.exec(line)?.[1];
    if (test === undefined || test.includes("/")) return false;
    counter.finished += 1;
    return claim(counter, "go");
  }
  if (/^(?:ok|FAIL|\?)\s+\S+\s+(?:\d|\(cached\)|\[)/.test(line)) {
    counter.goPackages += 1;
    return claim(counter, "go");
  }
  return false;
};

const PARSERS: Record<TestRunner, Parser> = {
  vitest: files,
  jest: files,
  pytest,
  tap,
  unittest,
  "node-test": nodeTest,
  bun,
  cargo,
  go,
};

/** Most specific formats first; TAP's "ok N" is the loosest. */
const DETECTION_ORDER: TestRunner[] = [
  "pytest",
  "vitest",
  "node-test",
  "bun",
  "cargo",
  "unittest",
  "go",
  "tap",
];

/**
 * The runner a check's command reports with, when the command shows it,
 * including through a package.json script it runs. Undefined when unknown,
 * or when the runner prints nothing countable as invoked (unittest without -v).
 */
export async function inferTestRunner(
  command: readonly string[],
  cwd: string,
): Promise<TestRunner | undefined> {
  const direct = runnerFromText(command.join(" "));
  if (direct) return direct;
  const script = packageScriptName(command);
  if (!script) return undefined;
  let scripts: Record<string, unknown> = {};
  try {
    const manifest = JSON.parse(
      await readFile(join(cwd, "package.json"), "utf8"),
    ) as { scripts?: Record<string, unknown> };
    scripts = manifest.scripts ?? {};
  } catch {
    return undefined;
  }
  const body = scripts[script];
  return typeof body === "string" ? runnerFromText(body) : undefined;
}

/**
 * The package.json script a command runs, also through wrappers such as
 * `corepack pnpm run test` or `fnm exec node corepack.mjs pnpm run test`.
 */
function packageScriptName(command: readonly string[]): string | undefined {
  const at = command.findIndex((part) =>
    /^(?:.*[\\/])?(?:pnpm|npm|yarn|bun)(?:\.cmd|\.exe)?$/.test(part),
  );
  if (at < 0) return undefined;
  const manager = command[at]!.replace(/^.*[\\/]/, "");
  const args = command.slice(at + 1);
  if (args[0] === "test" || args[0] === "t") return "test";
  if (args[0] === "run" || args[0] === "run-script") return args[1];
  return manager.startsWith("yarn") || manager.startsWith("pnpm")
    ? args[0]
    : undefined;
}

function runnerFromText(text: string): TestRunner | undefined {
  if (/reporter[= ]tap\b|--tap\b/.test(text)) return "tap";
  if (/\bvitest\b/.test(text)) return "vitest";
  if (/\bjest\b/.test(text)) return "jest";
  if (/\bpytest\b/.test(text)) return "pytest";
  if (/\bunittest\b/.test(text))
    return /(?:^|\s)(?:-v|--verbose)\b/.test(text) ? "unittest" : undefined;
  if (/\bnode(?:\.exe)?\b.*\s--test\b/.test(text)) return "node-test";
  if (/\bbun(?:\.exe)?\s+test\b/.test(text)) return "bun";
  if (/\bcargo(?:\.exe)?\s+(?:test|nextest)\b/.test(text)) return "cargo";
  if (/\bgo(?:\.exe)?\s+test\b/.test(text)) return "go";
  return undefined;
}

/** Whether a check looks like it runs tests, from its name or command. */
export function looksLikeTestCheck(
  name: string | undefined,
  command: readonly string[],
): boolean {
  return /test|spec|pytest|unittest|vitest|jest/i.test(
    `${name ?? ""} ${command.join(" ")}`,
  );
}
