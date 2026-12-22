// @covers src/progress-command.ts
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runValidation } from "../src/process.js";
import {
  TestCounter,
  bindProgressSession,
  finishProgress,
  noProgressMark,
  planProgressStep,
  readProgress,
  recordProgressReuse,
  recordProgressReusedCommands,
  sampleProgressNow,
  startProgress,
  type ProgressDocument,
} from "../src/progress.js";
import {
  parseCpuTime,
  parseProcStat,
  parsePsLine,
  parseWindowsLine,
} from "../src/process-tree.js";

const execFileAsync = promisify(execFile);
const cli = join(process.cwd(), "dist", "cli.js");
const roots: string[] = [];

afterEach(async () => {
  await finishProgress("failed");
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture(): Promise<{ runtime: string; cwd: string }> {
  const runtime = await mkdtemp(join(tmpdir(), "sesh-progress-runtime-"));
  const cwd = await mkdtemp(join(tmpdir(), "sesh-progress-work-"));
  roots.push(runtime, cwd);
  vi.stubEnv("SESH_INTEGRATOR_HOME", runtime);
  return { runtime, cwd };
}

/** A node command that prints `lines`, then exits once `release` exists. */
function waitingStep(release: string, lines: string[]): string[] {
  return [
    process.execPath,
    "-e",
    [
      `for (const line of ${JSON.stringify(lines)}) console.log(line);`,
      `const fs = require("node:fs");`,
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(0); } }, 50);`,
    ].join("\n"),
  ];
}

async function until<T>(
  read: () => Promise<T | undefined>,
  accept: (value: T) => boolean,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (last !== undefined && accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Condition not met; last value: ${JSON.stringify(last)}`);
}

describe("live progress", () => {
  it("records parallel steps that another process can read while they run", async () => {
    const { runtime, cwd } = await fixture();
    const release = join(cwd, "release");
    const events: Record<string, unknown>[] = [];
    startProgress("validate", { stream: (event) => events.push(event) });
    bindProgressSession("session_progress");
    const validation = runValidation(
      [
        {
          parallel: [
            waitingStep(release, [
              " ✓ test/a.test.ts (3 tests) 5ms",
              " ✓ test/b.test.ts (1 test) 2ms",
              "\u001b[32mcolored\u001b[39m line",
            ]),
            waitingStep(release, ["collected 4 items", "test_x.py .. [ 50%]"]),
          ],
        },
        [process.execPath, "-e", "console.log('second group')"],
      ],
      cwd,
      { sessionId: "session_progress" },
    );

    // While both parallel steps run, a separate seshx process reads them.
    const running = await until(
      async () => {
        try {
          const { stdout } = await execFileAsync(
            process.execPath,
            [
              cli,
              "progress",
              "--session",
              "session_progress",
              "--json",
              "--tail",
              "5",
            ],
            { env: { ...process.env, SESH_INTEGRATOR_HOME: runtime } },
          );
          return JSON.parse(stdout) as ProgressDocument;
        } catch {
          return undefined;
        }
      },
      (document) =>
        document.steps?.filter(
          (step) => step.state === "running" && step.tests !== null,
        ).length === 2,
    );
    expect(running.state).toBe("running");
    expect(running.recorderAlive).toBe(true);
    const [first, second, third] = running.steps;
    expect(first).toMatchObject({
      label: "source validation",
      group: 1,
      tests: { runner: "vitest", unit: "files", finished: 2, total: null },
    });
    expect(first!.tail).toEqual([
      " ✓ test/a.test.ts (3 tests) 5ms",
      " ✓ test/b.test.ts (1 test) 2ms",
      "colored line",
    ]);
    expect(first!.pid).toBeGreaterThan(0);
    expect(first!.lastOutputAt).not.toBeNull();
    expect(second).toMatchObject({
      group: 1,
      tests: { runner: "pytest", unit: "tests", finished: 2, total: 4 },
    });
    expect(third).toMatchObject({ group: 2, state: "pending" });

    await writeFile(release, "");
    await validation;
    await finishProgress("passed");

    const done = (await readProgress("session_progress"))!;
    expect(done.state).toBe("passed");
    expect(done.finishedAt).not.toBeNull();
    expect(done.steps.map((step) => step.state)).toEqual([
      "passed",
      "passed",
      "passed",
    ]);
    expect(done.steps[0]!.tail).toBeUndefined();
    expect(done.steps[2]!.exitCode).toBe(0);
    const kinds = events.map((event) => event.event);
    expect(kinds[0]).toBe("started");
    expect(kinds.filter((kind) => kind === "step_started")).toHaveLength(3);
    expect(kinds.filter((kind) => kind === "step_finished")).toHaveLength(3);
    expect(kinds.at(-1)).toBe("finished");
    // Stream events never carry output tails.
    expect(JSON.stringify(events)).not.toContain("colored line");
  });

  it("keeps earlier commands' steps and integration's reuse decision across commands", async () => {
    const { cwd } = await fixture();
    const quick = [process.execPath, "-e", "console.log('ok')"];

    startProgress("validate");
    bindProgressSession("session_history");
    await runValidation([quick], cwd, { sessionId: "session_history" });
    await finishProgress("passed");

    // A resume whose process dies mid-step leaves a running record behind.
    startProgress("resume");
    bindProgressSession("session_history");
    const handle = planProgressStep("setup command", ["pnpm", "i"], cwd);
    handle!.running(process.pid);
    await until(
      () => readProgress("session_history"),
      (document) => document.command === "resume" && document.steps.length > 0,
    );

    startProgress("integrate");
    bindProgressSession("session_history");
    recordProgressReuse({
      outcome: "applied",
      reason: "the merged tree differs only in docs paths",
      tier: "docs",
      differingPaths: 2,
    });
    await runValidation([quick], cwd, { sessionId: "session_history" });
    recordProgressReusedCommands(["pnpm test"]);
    await finishProgress("passed");

    const document = (await readProgress("session_history"))!;
    expect(document.command).toBe("integrate");
    expect(document.reuse).toEqual({
      outcome: "applied",
      reason: "the merged tree differs only in docs paths",
      tier: "docs",
      differingPaths: 2,
      reusedCommands: ["pnpm test"],
    });
    expect(document.history.map((entry) => entry.command)).toEqual([
      "validate",
      "resume",
    ]);
    const [validate, resume] = document.history;
    expect(validate).toMatchObject({ state: "passed", reuse: null });
    expect(validate!.steps).toHaveLength(1);
    expect(validate!.steps[0]).toMatchObject({
      label: "source validation",
      state: "passed",
      exitCode: 0,
    });
    expect(validate!.steps[0]!.startedAt).not.toBeNull();
    expect(validate!.steps[0]!.finishedAt).not.toBeNull();
    expect(validate!.steps[0]!.elapsedSeconds).not.toBeNull();
    expect(validate!.steps[0]!.tail).toBeUndefined();
    expect(resume).toMatchObject({ state: "interrupted", finishedAt: null });
    expect(resume!.steps[0]).toMatchObject({
      state: "failed",
      error: "Command stopped while the step was running",
      liveness: null,
    });
  });

  it("marks a silent, idle step as making no progress without stopping it", async () => {
    const { cwd } = await fixture();
    vi.stubEnv("SESHX_NO_PROGRESS_SECONDS", "1");
    vi.stubEnv("SESHX_PROGRESS_SAMPLE_SECONDS", "3600");
    const release = join(cwd, "release");
    const stderr = vi.spyOn(process.stderr, "write");
    startProgress("validate");
    bindProgressSession("session_idle");
    // The step prints once, then waits on an idle child process until the
    // test releases it; it then stops its own child and exits normally.
    const validation = runValidation(
      [
        [
          process.execPath,
          "-e",
          [
            `console.log("started");`,
            `const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });`,
            `const fs = require("node:fs");`,
            `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); child.once("exit", () => process.exit(0)); child.kill(); } }, 250);`,
          ].join("\n"),
        ],
      ],
      cwd,
      { sessionId: "session_idle" },
    );
    const started = await until(
      () => readProgress("session_idle"),
      (document) => document.steps[0]?.lastOutputAt != null,
    );
    expect(started.steps[0]!.state).toBe("running");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await sampleProgressNow();
    const sampled = await until(
      () => readProgress("session_idle"),
      (document) => document.steps[0]?.liveness != null,
    );
    const step = sampled.steps[0]!;
    expect(step.liveness).toMatchObject({ alive: true });
    expect(step.liveness!.processCount).toBeGreaterThanOrEqual(2);
    expect(step.liveness!.childCount).toBeGreaterThanOrEqual(1);
    expect(step.noProgress).not.toBeNull();
    expect(step.noProgress!.basis).toBe("output_and_cpu");
    expect(step.noProgress!.waitingOn.map((entry) => entry.pid)).toContain(
      step.pid,
    );
    // The idle child is named by its command line.
    expect(
      step.noProgress!.waitingOn.some((entry) =>
        entry.commandLine?.includes("setTimeout(() => {}, 600000)"),
      ),
    ).toBe(true);
    expect(
      stderr.mock.calls.some((call) =>
        String(call[0]).startsWith("No progress for"),
      ),
    ).toBe(true);

    // Reported only: the step still finishes normally.
    await writeFile(release, "");
    await validation;
    await finishProgress("passed");
    const done = (await readProgress("session_idle"))!;
    expect(done.steps[0]).toMatchObject({
      state: "passed",
      exitCode: 0,
      noProgress: null,
    });
  });

  it("clears the no-progress mark on output or CPU growth", () => {
    const now = Date.parse("2026-12-15T10:20:00Z");
    const step = {
      state: "running" as const,
      startedAt: "2026-12-15T10:00:00Z",
      lastOutputAt: "2026-12-15T10:05:00Z",
      liveness: null,
    };
    expect(noProgressMark(step, now, 600)).toMatchObject({
      since: "2026-12-15T10:05:00.000Z",
      seconds: 900,
      basis: "output_only",
    });
    expect(
      noProgressMark(
        { ...step, lastOutputAt: "2026-12-15T10:15:00Z" },
        now,
        600,
      ),
    ).toBeNull();
    const liveness = {
      sampledAt: "2026-12-15T10:20:00Z",
      alive: true,
      processCount: 1,
      childCount: 0,
      cpuSeconds: 4,
      cpuIncreasing: true,
      lastCpuGrowthAt: "2026-12-15T10:19:45Z",
      processes: [],
    };
    expect(noProgressMark({ ...step, liveness }, now, 600)).toBeNull();
    expect(
      noProgressMark({ ...step, state: "passed", liveness }, now, 600),
    ).toBeNull();
  });

  it("counts finished tests from common runners", () => {
    const counts = (lines: string[]) => {
      const counter = new TestCounter();
      for (const line of lines) counter.line(line);
      return counter.counts();
    };
    expect(
      counts([" ✓ test/a.test.ts (2 tests)", " × test/b.spec.tsx (1 test)"]),
    ).toEqual({ runner: "vitest", unit: "files", finished: 2, total: null });
    expect(
      counts([
        " ✓ test/a.test.ts (2 tests)",
        " Test Files  1 failed | 3 passed (4)",
      ]),
    ).toEqual({ runner: "vitest", unit: "files", finished: 4, total: 4 });
    expect(
      counts(["PASS src/a.test.js", "Test Suites: 1 passed, 1 total"]),
    ).toEqual({ runner: "jest", unit: "files", finished: 1, total: 1 });
    expect(counts(["collected 8 items", "a.py ...F [ 50%]"])).toEqual({
      runner: "pytest",
      unit: "tests",
      finished: 4,
      total: 8,
    });
    expect(
      counts(["TAP version 13", "ok 1 - a", "not ok 2 - b", "1..3"]),
    ).toEqual({ runner: "tap", unit: "tests", finished: 2, total: 3 });
    expect(counts(["building", "done"])).toBeNull();
  });

  it("parses each platform's process table", () => {
    expect(
      parseProcStat(
        "4242 (node (worker)) S 4200 4200 4200 0 -1 4194560 1 0 0 0 150 50 0 0 20 0 1 0",
      ),
    ).toEqual({
      pid: 4242,
      ppid: 4200,
      pgid: 4200,
      name: "node (worker)",
      cpuSeconds: 2,
    });
    expect(
      parseProcStat("4243 (sh) Z 4200 4200 4200 0 -1 0 0 0 0 0 1 1"),
    ).toBeUndefined();
    expect(
      parsePsLine("  501   1  501  1:02.50 S+   /usr/bin/python3 -m pytest"),
    ).toEqual({
      pid: 501,
      ppid: 1,
      pgid: 501,
      name: "python3",
      cpuSeconds: 62.5,
      commandLine: "/usr/bin/python3 -m pytest",
    });
    expect(parseCpuTime("1-02:03:04")).toBe(93_784);
    expect(
      parseWindowsLine("880\t12\t15000000\t5000000\tnode.exe\tnode a.js\r"),
    ).toEqual({
      pid: 880,
      ppid: 12,
      name: "node.exe",
      cpuSeconds: 2,
      commandLine: "node a.js",
    });
    expect(parseWindowsLine("4\t0\t0\t0\tSystem\t")).toMatchObject({
      name: "System",
    });
  });
});
