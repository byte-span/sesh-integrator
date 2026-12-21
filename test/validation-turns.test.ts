import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireBuildSlot,
  acquireValidationTurn,
  fullValidationSetting,
  queueCommand,
  queueEntries,
  queueRoot,
  releaseBuildSlot,
  type QueueEntry,
} from "../src/build-queue.js";
import { runRequiredCommands, runValidation } from "../src/process.js";
import {
  bindProgressSession,
  finishProgress,
  planProgressStep,
  readProgress,
  startProgress,
} from "../src/progress.js";
import { queueWaitDiagnosis } from "../src/incident.js";
import { queueWorkerCeiling } from "../src/worker-budget.js";

// test/queue-isolation.ts gives each test its own queue (2 slots, 30 s wait)
// with turn-taking disabled; these tests restore or set it explicitly.
const roots: string[] = [];
afterEach(async () => {
  await finishProgress("failed");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
const useDefaultTurns = () => rm(join(queueRoot(), "heavy.json"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for fixture state");
}
/** Writes `started`, then exits once `release` exists. */
function heldCommand(started: string, release: string): [string, ...string[]] {
  return [
    process.execPath,
    "-e",
    `const fs=require("fs");fs.writeFileSync(${JSON.stringify(started)},"");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(t);process.exit(0)}},25);`,
  ];
}
function touch(path: string): [string, ...string[]] {
  return [
    process.execPath,
    "-e",
    `require("fs").writeFileSync(${JSON.stringify(path)},"")`,
  ];
}
async function statusOutput(): Promise<string> {
  let output = "";
  const spy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      output += String(chunk);
      return true;
    });
  try {
    await queueCommand(["status"]);
  } finally {
    spy.mockRestore();
  }
  return output;
}
const turns = () => queueEntries(queueRoot(), "heavy");

describe("full validation turns", () => {
  it("runs two full validations one after the other while lighter commands keep sharing slots", async () => {
    await useDefaultTurns();
    const cwd = await temporary("sesh-turns-work-");
    vi.stubEnv("SESH_INTEGRATOR_HOME", await temporary("sesh-turns-rt-"));
    startProgress("validate");
    bindProgressSession("session_b");
    const [aStarted, aRelease, bStarted] = ["a-started", "a-release", "b"].map(
      (name) => join(cwd, name),
    ) as [string, string, string];

    const first = runValidation([heldCommand(aStarted, aRelease)], cwd, {
      sessionId: "session_a",
    });
    let second: Promise<unknown> | undefined;
    try {
      await until(() => existsSync(aStarted));
      second = runValidation([touch(bStarted)], cwd, {
        sessionId: "session_b",
      });
      await until(async () =>
        (await turns()).some(
          (e) => e.sessionId === "session_b" && e.state === "waiting",
        ),
      );

      // The waiting validation says it is waiting for its turn, and who holds it.
      const progress = await (async () => {
        let waitingFor: string | null | undefined;
        await until(async () => {
          const record = await readProgress("session_b");
          // The command embeds the path as a JSON string literal, which
          // escapes a Windows path's backslashes.
          waitingFor = record?.steps.find((step) =>
            step.command.join(" ").includes(JSON.stringify(bStarted)),
          )?.waitingFor;
          return !!waitingFor;
        });
        return waitingFor!;
      })();
      expect(progress).toMatch(
        /^full validation turn \(#1 in line, 1\/1 running; held by source validation \[session_a, pid \d+\]\)$/,
      );
      const status = await statusOutput();
      expect(status).toContain("full validations: 1 at a time (default)");
      expect(status).toMatch(
        /validation turn held: source validation; session session_a/,
      );
      expect(status).toMatch(
        /validation turn waiting: source validation; session session_b/,
      );

      // A lighter command still gets one of the two slots at once.
      const setupMarker = join(cwd, "setup");
      await runRequiredCommands([touch(setupMarker)], cwd, "setup");
      expect(existsSync(setupMarker)).toBe(true);

      await sleep(300);
      expect(existsSync(bStarted)).toBe(false);
      await writeFile(aRelease, "");
      await first;
      await second;
      expect(existsSync(bStarted)).toBe(true);
      expect(await turns()).toEqual([]);
      expect(await queueEntries()).toEqual([]);
    } finally {
      // A failed assertion must not leave the held child running in `cwd`,
      // where Windows cannot remove a directory a process still uses.
      await writeFile(aRelease, "");
      await Promise.allSettled([first, second]);
    }
  }, 30_000);

  it("does not take a turn for lightweight tiers or fully cached plans", async () => {
    await useDefaultTurns();
    const cwd = await temporary("sesh-turns-light-");
    const holder = await acquireValidationTurn(
      cwd,
      "held",
      "holder",
      new AbortController().signal,
    );
    const marker = join(cwd, "light");
    await runValidation([touch(marker)], cwd, {
      sessionId: "light",
      queueBypass: "lightweight validation tier task-register",
    });
    expect(existsSync(marker)).toBe(true);
    expect((await turns()).map((e) => e.sessionId)).toEqual(["holder"]);
    await releaseBuildSlot(holder);
  });

  it("keeps waiting while the holder's commands move and times out once they stop", async () => {
    await useDefaultTurns();
    await writeFile(
      join(queueRoot(), "config.json"),
      JSON.stringify({ concurrency: 2, waitSeconds: 1 }),
    );
    const cwd = await temporary("sesh-turns-wait-");
    const holder = await acquireValidationTurn(
      cwd,
      "held",
      "holder",
      new AbortController().signal,
    );
    const started = Date.now();
    const waiter = acquireValidationTurn(
      cwd,
      "waiter",
      "waiter",
      new AbortController().signal,
    );
    let settled = false;
    void waiter.then(
      () => (settled = true),
      () => (settled = true),
    );
    // The holder starts and finishes a command every half second: progress.
    while (Date.now() - started < 2500) {
      const slot = await acquireBuildSlot(
        cwd,
        "held command",
        "holder",
        new AbortController().signal,
      );
      await sleep(250);
      await releaseBuildSlot(slot);
      await sleep(250);
    }
    expect(settled).toBe(false);
    await expect(waiter).rejects.toThrow(
      /Timed out after 1s waiting for a full validation turn without progress \(#1; held by held \[holder, pid \d+\]\)/,
    );
    expect((await turns()).map((e) => e.sessionId)).toEqual(["holder"]);
    await releaseBuildSlot(holder);
  }, 20_000);

  it("counts a long holder command's output as progress, and names a stuck holder when it times out", async () => {
    // BYT-349: one long command (a whole test suite) holds the turn far past
    // waitSeconds and starts or finishes nothing, but keeps printing.
    await useDefaultTurns();
    await writeFile(
      join(queueRoot(), "config.json"),
      JSON.stringify({ concurrency: 2, waitSeconds: 2 }),
    );
    vi.stubEnv("SESH_INTEGRATOR_HOME", await temporary("sesh-turns-rec-"));
    const cwd = await temporary("sesh-turns-long-");
    startProgress("validate");
    bindProgressSession("holder");
    const step = planProgressStep("source validation", ["pnpm", "test"], cwd)!;
    const holder = await acquireValidationTurn(
      cwd,
      "source validation",
      "holder",
      new AbortController().signal,
    );
    // No PID: CPU sampling of this test process would count as progress.
    step.running(undefined);
    const waiter = acquireValidationTurn(
      cwd,
      "source validation",
      "waiter",
      new AbortController().signal,
    );
    let outcome: unknown;
    void waiter.then(
      (lease) => (outcome = lease),
      (error: unknown) => (outcome = error),
    );
    // More than twice waitSeconds of output only: the waiter keeps waiting.
    const started = Date.now();
    while (Date.now() - started < 5000) {
      step.output(`test ${Date.now()} passed\n`);
      await sleep(200);
    }
    expect(outcome).toBeUndefined();

    // The holder goes quiet: the waiter times out, naming it and the cause.
    await expect(waiter).rejects.toThrow(
      /Timed out after 2s waiting for a full validation turn without progress \(#1; held by source validation \[holder, pid \d+\]\): source validation \[holder\] had no output, no CPU growth and no command start or finish for \d+s, no validation finished, and this request did not move up\. The holder looks stuck, not this session/,
    );
    const reason = String((outcome as Error).message);
    expect(queueWaitDiagnosis(reason)).toMatchObject({
      category: "build-queue-wait",
      fixScope: "environment",
      diagnosis: expect.stringContaining("held by source validation [holder"),
    });

    // A waiter behind a moving holder starts once the turn frees.
    const next = acquireValidationTurn(
      cwd,
      "source validation",
      "next",
      new AbortController().signal,
    );
    await until(async () =>
      (await turns()).some((e) => e.sessionId === "next"),
    );
    step.output("still running\n");
    await releaseBuildSlot(holder);
    await releaseBuildSlot(await next);
  }, 30_000);

  it("releases a dead holder's turn and removes a cancelled waiter", async () => {
    await useDefaultTurns();
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    const entry: QueueEntry = {
      version: 1,
      id: randomUUID(),
      pid: dead,
      hostname: hostname(),
      sessionId: "crashed",
      cwd: queueRoot(),
      label: "source validation",
      state: "running",
      queuedAt: "2000-01-01T00:00:00Z",
    };
    await acquireValidationTurn(
      queueRoot(),
      "probe",
      "probe",
      new AbortController().signal,
    ).then(releaseBuildSlot);
    await writeFile(
      join(queueRoot(), "heavy", `${entry.id}.json`),
      JSON.stringify(entry),
    );
    expect(await statusOutput()).toContain(
      "(owner exited; released at the next admission)",
    );
    const lease = await acquireValidationTurn(
      queueRoot(),
      "next",
      "next",
      new AbortController().signal,
    );
    expect((await turns()).map((e) => e.sessionId)).toEqual(["next"]);

    const abort = new AbortController();
    const waiter = acquireValidationTurn(queueRoot(), "w", "w", abort.signal);
    await until(async () => (await turns()).length === 2);
    abort.abort();
    await expect(waiter).rejects.toThrow();
    expect((await turns()).map((e) => e.sessionId)).toEqual(["next"]);
    await releaseBuildSlot(lease);
  });
});

describe("full validation setting", () => {
  it("defaults to one, is configured separately and shown by status", async () => {
    await useDefaultTurns();
    expect(await fullValidationSetting()).toEqual({
      limit: 1,
      explicit: false,
    });
    const config = await readFile(join(queueRoot(), "config.json"), "utf8");
    await queueCommand(["configure", "--full-validations", "2"]);
    expect(await fullValidationSetting()).toEqual({ limit: 2, explicit: true });
    // Slot settings, which older coordinators read, stay exactly as they were.
    expect(await readFile(join(queueRoot(), "config.json"), "utf8")).toBe(
      config,
    );
    expect(await statusOutput()).toContain(
      `full validations: 2 at a time (machine setting, ${join(queueRoot(), "heavy.json")})`,
    );
    // Other settings keep an explicit turn limit.
    await queueCommand(["configure", "--concurrency", "3"]);
    expect((await fullValidationSetting()).limit).toBe(2);
    await queueCommand(["configure", "--full-validations", "unlimited"]);
    expect(await statusOutput()).toContain(
      "full validations: unlimited (no turn-taking; machine setting",
    );
    for (const value of ["0", "65", "1.5", "abc"])
      await expect(
        queueCommand(["configure", "--full-validations", value]),
      ).rejects.toThrow("--full-validations takes 1–64 or unlimited");
    await writeFile(join(queueRoot(), "heavy.json"), '{"fullValidations":0}');
    await expect(fullValidationSetting()).rejects.toThrow("Invalid");
  });

  it("bounds test workers by the full validations that can overlap", async () => {
    await useDefaultTurns();
    expect(await queueWorkerCeiling(16, "linux")).toEqual({
      maxWorkers: 15,
      source:
        "16 CPUs / build queue concurrency 2; full validations 1 at a time",
    });
    await queueCommand(["configure", "--full-validations", "4"]);
    expect(await queueWorkerCeiling(16, "linux")).toEqual({
      maxWorkers: 7,
      source: "16 CPUs / build queue concurrency 2",
    });
  });
});
