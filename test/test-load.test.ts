import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { queueRoot } from "../src/build-queue.js";
import {
  runWithLoadRerun,
  type RerunSelection,
  type VitestJsonReport,
} from "../src/test-rerun.js";
import {
  measureMachineLoad,
  parseVmStat,
  resolveTestWorkers,
  testWorkersVariable,
  type MachineLoad,
} from "../src/worker-budget.js";

const gb = 1024 ** 3;
const idle: MachineLoad = {
  freeCpus: 16,
  freeMemoryBytes: 12 * gb,
  otherRunning: 0,
};

// test/queue-isolation.ts gives each test file a queue with concurrency 2; one
// full validation at a time keeps the 16-CPU ceiling at 15.
async function oneValidationAtATime(): Promise<void> {
  await writeFile(
    join(queueRoot(), "heavy.json"),
    JSON.stringify({ fullValidations: 1 }),
  );
}

describe("adaptive test worker count", () => {
  it("keeps the queue ceiling on an idle machine", async () => {
    await oneValidationAtATime();
    const budget = await resolveTestWorkers({}, 16, "linux", idle);
    expect(budget.maxWorkers).toBe(15);
    expect(budget.source).not.toContain("lowered");
  });

  it("uses only the idle CPUs of a busy machine, down to the floor", async () => {
    await oneValidationAtATime();
    const busy = await resolveTestWorkers({}, 16, "linux", {
      ...idle,
      freeCpus: 5.6,
    });
    expect(busy).toMatchObject({
      maxWorkers: 5,
      source: expect.stringContaining("lowered from 15 by free CPU"),
    });
    const saturated = await resolveTestWorkers({}, 16, "linux", {
      ...idle,
      freeCpus: 0.2,
    });
    expect(saturated.maxWorkers).toBe(2);
    expect(saturated.source).toContain("(floor 2)");
  });

  it("leaves memory for the OS and running work", async () => {
    await oneValidationAtATime();
    // (3 GB - 1 GB reserved) / 512 MB per worker.
    const budget = await resolveTestWorkers({}, 16, "linux", {
      ...idle,
      freeMemoryBytes: 3 * gb,
    });
    expect(budget.maxWorkers).toBe(4);
    expect(budget.source).toContain("lowered from 15 by free memory");
  });

  it("counts memory macOS reclaims on demand as free", () => {
    // 16 KB pages: 1.5 GB free, 6 GB inactive, 0.5 GB speculative.
    const output = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                    98304.",
      "Pages active:                                 350010.",
      "Pages inactive:                               393216.",
      "Pages speculative:                             32768.",
      "Pages purgeable:                                2391.",
    ].join("\n");
    expect(parseVmStat(output)).toBe(8 * gb);
    expect(parseVmStat("Pages free: 1.")).toBeUndefined();
  });

  it("shares the CPUs with other running queue commands", async () => {
    await oneValidationAtATime();
    const budget = await resolveTestWorkers({}, 16, "linux", {
      ...idle,
      otherRunning: 2,
    });
    expect(budget.maxWorkers).toBe(5);
    expect(budget.source).toContain("lowered from 15 by 2 other running");
  });

  it("counts running queue entries other than this run's own", async () => {
    const entries = join(queueRoot(), "entries");
    await mkdir(entries, { recursive: true });
    const entry = (id: string, cwd: string, state = "running") =>
      writeFile(
        join(entries, `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          pid: process.pid,
          hostname: hostname(),
          sessionId: "s",
          cwd,
          label: "pnpm test",
          state,
          queuedAt: new Date().toISOString(),
        }),
      );
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    await entry(id(1), process.cwd());
    await entry(id(2), join(process.cwd(), "elsewhere"));
    await entry(id(3), join(process.cwd(), "other"));
    await entry(id(4), join(process.cwd(), "queued"), "waiting");
    expect((await measureMachineLoad(16, "linux")).otherRunning).toBe(2);
  });

  it("lets the environment override win over any load", async () => {
    expect(
      await resolveTestWorkers({ [testWorkersVariable]: "12" }, 16, "linux", {
        freeCpus: 0,
        freeMemoryBytes: 0,
        otherRunning: 9,
      }),
    ).toEqual({ maxWorkers: 12, source: testWorkersVariable });
  });
});

function failed(
  file: string,
  tests: Array<[string, string]>,
): NonNullable<VitestJsonReport["testResults"]>[number] {
  return {
    name: file,
    status: "failed",
    message: "",
    assertionResults: tests.map(([fullName, message]) => ({
      fullName,
      status: "failed",
      failureMessages: [message],
    })),
  };
}

const timeout = "Error: Test timed out in 30000ms.";

/** Fake runs returning the given results in order, recording each call. */
function runs(...results: Array<{ code: number; report?: VitestJsonReport }>) {
  const calls: Array<{
    selection: RerunSelection | undefined;
    workers: number;
  }> = [];
  const lines: string[] = [];
  return {
    calls,
    lines,
    run: async (selection: RerunSelection | undefined, workers: number) => {
      calls.push({ selection, workers });
      return results.shift()!;
    },
    log: (line: string) => lines.push(line),
  };
}

describe("load-only test rerun", () => {
  it("reruns only the tests that failed on load, once, with fewer workers, and passes", async () => {
    const fake = runs(
      {
        code: 1,
        report: {
          unhandledErrors: 0,
          testResults: [
            failed("/r/test/a.test.ts", [
              ["queue > waits (1)", timeout],
              [
                "cleanup",
                "Error: EBUSY: resource busy or locked, rmdir 'C:\\t\\x'",
              ],
            ]),
            { name: "/r/test/b.test.ts", status: "passed" },
          ],
        },
      },
      { code: 0 },
    );
    expect(await runWithLoadRerun(7, fake.run, fake.log)).toBe(0);
    expect(fake.calls).toEqual([
      { selection: undefined, workers: 7 },
      {
        selection: {
          files: ["/r/test/a.test.ts"],
          testNamePattern: "^(?:queue > waits \\(1\\)|cleanup)$",
        },
        workers: 3,
      },
    ]);
    expect(fake.lines).toEqual([
      "Load-only test failures: 2 tests failed only on timeout, EBUSY with 7 workers. Rerunning them once with 3 workers.",
      "Load-only rerun passed with 3 workers.",
    ]);
  });

  it("reruns a file whose suite hook timed out as a whole, and fails when the rerun fails", async () => {
    const fake = runs(
      {
        code: 1,
        report: {
          testResults: [
            {
              name: "/r/test/c.test.ts",
              status: "failed",
              message: "Error: Hook timed out in 30000ms.",
              assertionResults: [],
            },
          ],
        },
      },
      { code: 1 },
    );
    expect(await runWithLoadRerun(2, fake.run, fake.log)).toBe(1);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]).toEqual({
      selection: { files: ["/r/test/c.test.ts"] },
      workers: 1,
    });
    expect(fake.lines.at(-1)).toBe(
      "Load-only rerun still failed with 1 worker; validation fails.",
    );
  });

  it("does not rerun when any failure is not a load symptom", async () => {
    for (const report of [
      {
        testResults: [
          failed("/r/test/a.test.ts", [
            ["slow", timeout],
            ["breaks", "AssertionError: expected 1 to be 2"],
          ]),
        ],
      },
      { unhandledErrors: 1, testResults: [] },
      { testResults: [{ name: "/r/test/a.test.ts", status: "passed" }] },
      undefined,
    ] satisfies Array<VitestJsonReport | undefined>) {
      const fake = runs({ code: 1, report });
      expect(await runWithLoadRerun(7, fake.run, fake.log)).toBe(1);
      expect(fake.calls).toHaveLength(1);
      expect(fake.lines[0]).toMatch(/^Test failures not rerun: /);
    }
  });
});
