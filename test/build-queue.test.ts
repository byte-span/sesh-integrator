import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import {
  connect,
  createServer,
  Server,
  type AddressInfo,
  type Socket,
} from "node:net";
import { availableParallelism, hostname, totalmem } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  acquireBuildSlot,
  admissionPorts,
  defaultConcurrency,
  gate,
  queueCapacity,
  queueCommand,
  queueEntries,
  queueRoot,
  queueSettings,
  releaseBuildSlot,
  workloadStopped,
  type QueueEntry,
} from "../src/build-queue.js";
import { commandFingerprint, runValidation } from "../src/process.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

const children: ChildProcess[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
});
const processModule = pathToFileURL(
  join(process.cwd(), "dist/process.js"),
).href;
const queuedModule = pathToFileURL(
  join(process.cwd(), "dist/queued-process.js"),
).href;
const queueModule = pathToFileURL(
  join(process.cwd(), "dist/build-queue.js"),
).href;
function launch(source: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr!.on("data", (chunk) => {
    output += String(chunk);
  });
  const done = new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    },
  );
  return { child, done, output: () => output };
}
async function until(predicate: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for fixture state");
}
function command(id: string, events: string, ms = 250): [string, ...string[]] {
  return [
    process.execPath,
    "-e",
    `const fs=require('fs');const p=${JSON.stringify(events)};fs.appendFileSync(p,JSON.stringify({id:${JSON.stringify(id)},kind:'start',time:Date.now()})+'\\n');setTimeout(()=>fs.appendFileSync(p,JSON.stringify({id:${JSON.stringify(id)},kind:'end',time:Date.now()})+'\\n'),${ms});`,
  ];
}
async function config(concurrency: number, waitSeconds = 10) {
  await writeFile(
    join(queueRoot(), "config.json"),
    JSON.stringify({ concurrency, waitSeconds }),
  );
}
async function stale(state: "waiting" | "running") {
  const probe = launch("process.exit(0)");
  await probe.done;
  const entry: QueueEntry = {
    version: 1,
    id: randomUUID(),
    pid: probe.child.pid!,
    hostname: hostname(),
    sessionId: "crashed",
    cwd: queueRoot(),
    label: "fixture",
    state,
    queuedAt: "2000-01-01T00:00:00Z",
  };
  await mkdir(join(queueRoot(), "entries"), { recursive: true });
  await writeFile(
    join(queueRoot(), "entries", `${entry.id}.json`),
    JSON.stringify(entry),
  );
  return entry;
}

it("chooses bounded resource-aware defaults for small and large machines", () => {
  const gib = 1024 ** 3;
  expect(defaultConcurrency(1, gib)).toBe(1);
  expect(defaultConcurrency(32, 8 * gib)).toBe(1);
  expect(defaultConcurrency(8, 16 * gib)).toBe(3);
  expect(defaultConcurrency(128, 512 * gib)).toBe(4);
});
it("validates machine overrides and preserves independent settings", async () => {
  await queueCommand(["configure", "--concurrency", "3"]);
  await queueCommand(["configure", "--wait-seconds", "20"]);
  expect(await queueSettings()).toEqual({ concurrency: 3, waitSeconds: 20 });
  await expect(
    queueCommand(["configure", "--concurrency", "0"]),
  ).rejects.toThrow("Invalid");
  await writeFile(join(queueRoot(), "config.json"), '{"concurrency":0}');
  await expect(queueSettings()).rejects.toThrow("Invalid");
});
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function holdSlots(count: number) {
  const leases = [];
  for (let i = 0; i < count; i++)
    leases.push(
      await acquireBuildSlot(
        queueRoot(),
        `held-${i}`,
        "test",
        new AbortController().signal,
      ),
    );
  return leases;
}
// Starts a waiter and returns once it is registered, so queue order is stable.
// The lease is wrapped because an async function would otherwise adopt it.
async function enqueue(label: string, signal = new AbortController().signal) {
  const lease = acquireBuildSlot(queueRoot(), label, "test", signal);
  void lease.catch(() => undefined);
  await until(async () =>
    (await queueEntries()).some((e) => e.label === label),
  );
  await sleep(5);
  return { lease };
}

it("defaults to the resource-aware auto limit without a machine setting", async () => {
  await rm(join(queueRoot(), "config.json"));
  expect(await queueSettings()).toEqual({
    concurrency: "auto",
    waitSeconds: 900,
  });
  const limit = queueCapacity({ concurrency: "auto", waitSeconds: 900 });
  const memory = Math.min(
    totalmem(),
    process.constrainedMemory?.() || Infinity,
  );
  expect(limit).toBe(defaultConcurrency(availableParallelism(), memory));
  const status = await statusOutput();
  expect(status).toContain(
    `concurrency: ${limit} (auto, default: resource-aware limit for ${availableParallelism()} CPU threads`,
  );
  expect(status).toContain("wait: 900s without progress (default)");
  expect(status).toContain("settings: built-in defaults (no config.json)");
  const leases = await holdSlots(limit);
  const abort = new AbortController();
  const { lease: extra } = await enqueue("over limit", abort.signal);
  await sleep(250);
  expect(
    (await queueEntries()).find((e) => e.label === "over limit")?.state,
  ).toBe("waiting");
  abort.abort();
  await expect(extra).rejects.toThrow();
  for (const lease of leases) await releaseBuildSlot(lease);
  expect(await queueEntries()).toEqual([]);
});
it("keeps explicit machine settings, including unlimited, and shows them", async () => {
  await queueCommand(["configure", "--concurrency", "unlimited"]);
  await queueCommand(["configure", "--wait-seconds", "1800"]);
  expect(await queueSettings()).toEqual({
    concurrency: "unlimited",
    waitSeconds: 1800,
  });
  const status = await statusOutput();
  expect(status).toContain(
    "concurrency: unlimited (no throttling; machine setting)",
  );
  expect(status).toContain("wait: 1800s without progress (machine setting)");
  expect(status).toContain(`settings: ${join(queueRoot(), "config.json")}`);
  // Unlimited restores unrestricted scheduling: nothing waits.
  const leases = await holdSlots(8);
  expect((await queueEntries()).every((e) => e.state === "running")).toBe(true);
  for (const lease of leases) await releaseBuildSlot(lease);
  await queueCommand(["configure", "--concurrency", "3"]);
  expect(await statusOutput()).toContain("concurrency: 3 (machine setting)");
});
it("resets the wait deadline whenever a running entry finishes or the waiter moves up", async () => {
  await config(1, 2);
  let current = await acquireBuildSlot(
    queueRoot(),
    "holder",
    "test",
    new AbortController().signal,
  );
  const ahead = [
    (await enqueue("ahead-1")).lease,
    (await enqueue("ahead-2")).lease,
  ];
  const started = Date.now();
  const { lease: waiter } = await enqueue("waiter");
  // Each step finishes one running entry after half the no-progress limit, so
  // the waiter moves up but waits well past waitSeconds in total.
  for (const next of ahead) {
    await sleep(1000);
    await releaseBuildSlot(current);
    current = await next;
  }
  await sleep(1000);
  await releaseBuildSlot(current);
  const lease = await waiter;
  expect(Date.now() - started).toBeGreaterThan(2500);
  await releaseBuildSlot(lease);
  expect(await queueEntries()).toEqual([]);
}, 20000);
it("times out after waitSeconds without queue progress", async () => {
  await config(1, 1);
  const holder = await acquireBuildSlot(
    queueRoot(),
    "holder",
    "test",
    new AbortController().signal,
  );
  const started = Date.now();
  await expect(
    acquireBuildSlot(
      queueRoot(),
      "stalled",
      "test",
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    "Timed out after 1s without build queue progress (#1, 1/1 running)",
  );
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  expect((await queueEntries()).map((e) => e.id)).toEqual([holder.entry.id]);
  await releaseBuildSlot(holder);
}, 20000);
it("fails waiters promptly with the recovery command when a running owner dies", async () => {
  await config(1, 600);
  const owner = launch(
    `import {acquireBuildSlot} from ${JSON.stringify(queueModule)};await acquireBuildSlot(${JSON.stringify(queueRoot())},'crash','crashed-session',new AbortController().signal);console.log('OWNED');setTimeout(()=>{},20000);`,
  );
  await until(() => owner.output().includes("OWNED"));
  const [orphan] = await queueEntries();
  const { lease: waiter } = await enqueue("waiting behind");
  const started = Date.now();
  owner.child.kill("SIGKILL");
  await owner.done;
  const error = await waiter.then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(Date.now() - started).toBeLessThan(5000);
  expect(error?.message).toContain(
    `${orphan!.id}: crash; session crashed-session`,
  );
  expect(error?.message).toContain(
    `2. Run: seshx queue recover ${orphan!.id} --confirmed-stopped`,
  );
  // The failed waiter removed its own entry; the orphan stays for recovery.
  expect((await queueEntries()).map((e) => e.id)).toEqual([orphan!.id]);
  expect(await statusOutput()).toContain(
    `seshx queue recover ${orphan!.id} --confirmed-stopped`,
  );
  await queueCommand(["recover", orphan!.id, "--confirmed-stopped"]);
  expect(await queueEntries()).toEqual([]);
});
it.each([1, 2])(
  "limits concurrent sessions across repositories and runtime homes to %i",
  async (limit) => {
    await config(limit);
    const events = join(queueRoot(), "events");
    const runs = [];
    for (let i = 0; i < 4; i++) {
      const repo = join(queueRoot(), `repo-${i % 2}`);
      await mkdir(repo, { recursive: true });
      execFileSync("git", ["init", "--quiet", repo]);
      const cmd = command(String(i), events, 400);
      runs.push(
        launch(
          `import {runValidation} from ${JSON.stringify(processModule)};await runValidation([${JSON.stringify(cmd)}],${JSON.stringify(repo)},{sessionId:'session-${i}'});`,
          { SESH_INTEGRATOR_HOME: join(queueRoot(), `runtime-${i}`) },
        ),
      );
    }
    await until(async () =>
      (await queueEntries()).some((e) => e.state === "waiting"),
    );
    await queueCommand(["status"]);
    const results = await Promise.all(runs.map((run) => run.done));
    for (const result of results) expect(result.code, result.output).toBe(0);
    let active = 0,
      peak = 0;
    for (const line of (await readFile(events, "utf8")).trim().split("\n")) {
      active += JSON.parse(line).kind === "start" ? 1 : -1;
      peak = Math.max(peak, active);
    }
    expect(peak).toBe(limit);
    expect(active).toBe(0);
    expect(await queueEntries()).toEqual([]);
  },
);
it("does not queue cache hits or cache failures, and waits for parallel siblings", async () => {
  await config(1);
  const root = queueRoot();
  const cached: [string, ...string[]] = [
    process.execPath,
    "-e",
    "throw Error('must not run')",
  ];
  const successes: string[] = [];
  expect(
    await runValidation([cached], root, {
      cachedFingerprints: new Set([commandFingerprint(cached)]),
    }),
  ).toEqual({ cacheHits: 1, executed: 0 });
  const events = join(root, "events");
  await expect(
    runValidation(
      [
        {
          parallel: [
            [process.execPath, "-e", "process.exit(7)"],
            command("sibling", events, 300),
          ],
        },
      ],
      root,
      {
        onCommandSuccess: async () => {
          successes.push("cached");
        },
      },
    ),
  ).rejects.toThrow("Validation failed (7)");
  expect(successes).toEqual([]);
  expect(await queueEntries()).toEqual([]);
  expect(await readFile(events, "utf8")).toContain('"kind":"end"');
});
it("reclaims a dead waiter but preserves dead running ownership until confirmed recovery", async () => {
  await config(1, 1);
  await stale("waiting");
  const lease = await acquireBuildSlot(
    queueRoot(),
    "check",
    "test",
    new AbortController().signal,
  );
  await releaseBuildSlot(lease);
  const dead = await stale("running");
  await expect(
    acquireBuildSlot(
      queueRoot(),
      "blocked",
      "test",
      new AbortController().signal,
    ),
  ).rejects.toThrow(`seshx queue recover ${dead.id} --confirmed-stopped`);
  expect((await queueEntries()).map((e) => e.id)).toEqual([dead.id]);
  await expect(queueCommand(["recover", dead.id])).rejects.toThrow("Usage");
  await queueCommand(["recover", dead.id, "--confirmed-stopped"]);
  const recovered = await acquireBuildSlot(
    queueRoot(),
    "recovered",
    "test",
    new AbortController().signal,
  );
  await releaseBuildSlot(recovered);
});
it("BYT-249: releases a dead owner's entry by itself once its session is finished and its workload is gone", async () => {
  await config(1, 1);
  const runtime = join(queueRoot(), `runtime-${randomUUID()}`);
  vi.stubEnv("SESH_INTEGRATOR_HOME", runtime);
  await mkdir(join(runtime, "sessions"), { recursive: true });
  const session = (status: string) =>
    writeFile(
      join(runtime, "sessions", "crashed.json"),
      JSON.stringify({
        id: "crashed",
        status,
        taskSummary: "BYT-218: Cancelled work",
        startedAt: "2000-01-01T00:00:00Z",
      }),
    );
  // An unfinished session's orphan still waits for confirmed recovery.
  await session("needs_review");
  const kept = await stale("running");
  await expect(
    acquireBuildSlot(
      queueRoot(),
      "blocked",
      "test",
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    "(not released automatically: its session is unfinished (ticket BYT-218, session needs_review)",
  );
  expect((await queueEntries()).map((e) => e.id)).toEqual([kept.id]);
  // Once it is abandoned, the next command releases it and says so.
  await session("abandoned");
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const lease = await acquireBuildSlot(
    queueRoot(),
    "after",
    "test",
    new AbortController().signal,
  );
  expect(output).toContain(
    `Released build queue entry ${kept.id} (fixture; session crashed, ticket BYT-218, session abandoned; dead pid ${kept.pid}): its session is finished and no process it started is still running. Queue: ${queueRoot()}`,
  );
  await releaseBuildSlot(lease);
  expect(await queueEntries()).toEqual([]);
  vi.unstubAllEnvs();
});
it("BYT-249: keeps a finished session's orphan while a process it started may still run, on Windows and POSIX", async () => {
  const entry = {
    pid: 7284,
    cwd: "C:\\Users\\worker\\.sesh-integrator\\source-worktrees\\x",
  };
  const none = async () => new Map<number, string>();
  const table = (rows: [number, number][]) => async () =>
    rows.map(([pid, ppid]) => ({ pid, ppid, name: "node.exe", cpuSeconds: 0 }));
  // Windows keeps the dead parent's PID on a child that still runs.
  expect(await workloadStopped(entry, table([[9100, 7284]]), none)).toBe(false);
  expect(await workloadStopped(entry, table([[9100, 4]]), none)).toBe(true);
  // POSIX: a reparented member of its process group.
  expect(
    await workloadStopped(
      entry,
      async () => [
        { pid: 9200, ppid: 1, pgid: 7284, name: "pnpm", cpuSeconds: 0 },
      ],
      none,
    ),
  ).toBe(false);
  // Linux: a process working inside its directory.
  const home = join("/", "home", "worker");
  const posix = { pid: 7284, cwd: join(home, "wt") };
  const nested = join(posix.cwd, "packages", "a");
  const sibling = join(home, "wt2");
  expect(
    await workloadStopped(
      posix,
      table([]),
      async () => new Map([[9300, nested]]),
    ),
  ).toBe(false);
  expect(
    await workloadStopped(
      posix,
      table([]),
      async () => new Map([[9300, sibling]]),
    ),
  ).toBe(true);
  // A process table that can't be read confirms nothing.
  expect(
    await workloadStopped(
      posix,
      async () => {
        throw new Error("denied");
      },
      none,
    ),
  ).toBe(false);
});
it("refuses recovery of live, foreign and malformed ownership", async () => {
  const lease = await acquireBuildSlot(
    queueRoot(),
    "live",
    "test",
    new AbortController().signal,
  );
  await expect(
    queueCommand(["recover", lease.entry.id, "--confirmed-stopped"]),
  ).rejects.toThrow("refusing");
  await releaseBuildSlot(lease);
  const dead = await stale("running");
  const file = join(queueRoot(), "entries", `${dead.id}.json`);
  await writeFile(
    file,
    JSON.stringify({ ...dead, hostname: "another-machine" }),
  );
  await expect(
    queueCommand(["recover", dead.id, "--confirmed-stopped"]),
  ).rejects.toThrow("refusing");
  await writeFile(file, "broken");
  await expect(queueEntries()).rejects.toThrow("Unreadable");
  expect(await readFile(file, "utf8")).toBe("broken");
});
// Windows cannot deliver SIGTERM to another process: kill() terminates it
// without running its handlers, so graceful cancellation exists only on POSIX.
it.skipIf(process.platform === "win32")(
  "cancels a waiter without starting its command",
  async () => {
    await config(1);
    const lease = await acquireBuildSlot(
      queueRoot(),
      "holder",
      "test",
      new AbortController().signal,
    );
    const events = join(queueRoot(), "events");
    const run = launch(
      `import {runQueued} from ${JSON.stringify(queuedModule)};const c=${JSON.stringify(command("cancelled", events))};await runQueued(c[0],c.slice(1),${JSON.stringify(queueRoot())},'waiting');`,
    );
    await until(() => run.output().includes("Build queue waiting"));
    run.child.kill("SIGTERM");
    expect((await run.done).code).not.toBe(0);
    expect((await queueEntries()).length).toBe(1);
    await expect(readFile(events)).rejects.toThrow();
    await releaseBuildSlot(lease);
  },
);
// Windows cannot deliver SIGTERM to another process: kill() terminates it
// without running its handlers, so graceful cancellation exists only on POSIX.
it.skipIf(process.platform === "win32")(
  "cancels a running workload without recording success and frees its slot",
  async () => {
    const run = launch(
      `import {runQueued} from ${JSON.stringify(queuedModule)};await runQueued(process.execPath,['-e','console.log("WORK_READY");setTimeout(()=>{},20000)'],${JSON.stringify(queueRoot())},'running');`,
    );
    await until(() => run.output().includes("WORK_READY"));
    run.child.kill("SIGTERM");
    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("cancelled");
    expect(await queueEntries()).toEqual([]);
  },
);
it("retains a slot after abrupt owner death and allows inspected recovery", async () => {
  const run = launch(
    `import {acquireBuildSlot} from ${JSON.stringify(queueModule)};await acquireBuildSlot(${JSON.stringify(queueRoot())},'crash','test',new AbortController().signal);console.log('OWNED');setTimeout(()=>{},20000);`,
  );
  await until(() => run.output().includes("OWNED"));
  run.child.kill("SIGKILL");
  await run.done;
  const entries = await queueEntries();
  expect(entries).toHaveLength(1);
  await queueCommand(["recover", entries[0]!.id, "--confirmed-stopped"]);
  expect(await queueEntries()).toEqual([]);
});

// On Windows, Node puts children in a job object that ends them with their
// parent, so a workload cannot outlive its owner there.
it.skipIf(process.platform === "win32")(
  "retains ownership while an orphaned real workload finishes after owner death",
  async () => {
    await config(1, 1);
    const events = join(queueRoot(), "orphan-events");
    const cmd = command("orphan", events, 1800);
    const run = launch(
      `import {runQueued} from ${JSON.stringify(queuedModule)};const c=${JSON.stringify(cmd)};await runQueued(c[0],c.slice(1),${JSON.stringify(queueRoot())},'orphan');`,
    );
    await until(async () => {
      try {
        return (await readFile(events, "utf8")).includes('"kind":"start"');
      } catch {
        return false;
      }
    });
    run.child.kill("SIGKILL");
    await run.done;
    await expect(
      acquireBuildSlot(
        queueRoot(),
        "blocked",
        "test",
        new AbortController().signal,
      ),
    ).rejects.toThrow("Build queue blocked");
    await until(async () =>
      (await readFile(events, "utf8")).includes('"kind":"end"'),
    );
    const [entry] = await queueEntries();
    expect(entry?.state).toBe("running");
    await queueCommand(["recover", entry!.id, "--confirmed-stopped"]);
  },
);
// BYT-414: a child still exiting just after its command (a test worker, a
// stopped server) gets a grace period; one left after it is named and stopped,
// and the command's own exit code decides the result.
it.skipIf(process.platform === "win32")(
  "waits for a child still exiting after its command, within the grace period",
  async () => {
    const script =
      "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},400)'],{stdio:'ignore'}).unref();";
    const run = launch(
      `import {runQueued,setLeftoverGrace} from ${JSON.stringify(queuedModule)};setLeftoverGrace(5000);const r=await runQueued(process.execPath,['-e',${JSON.stringify(script)}],${JSON.stringify(queueRoot())},'slow child');console.log('CODE='+r.code+' STOPPED='+r.stderr.includes('stopped them'));`,
    );
    const { code, output } = await run.done;
    expect(code).toBe(0);
    expect(output).toContain("CODE=0 STOPPED=false");
    expect(await queueEntries()).toEqual([]);
  },
);
it.skipIf(process.platform === "win32")(
  "names and stops what a finished command left running past the grace period, and keeps its exit code",
  async () => {
    const script =
      "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)','left-behind'],{stdio:'ignore'});console.log('LEFT='+c.pid);c.unref();";
    const run = launch(
      `import {runQueued,setLeftoverGrace} from ${JSON.stringify(queuedModule)};setLeftoverGrace(300);const r=await runQueued(process.execPath,['-e',${JSON.stringify(script)}],${JSON.stringify(queueRoot())},'leaves a child');console.log('CODE='+r.code+' EVIDENCE='+r.stderr.includes('left-behind'));`,
    );
    const { code, output } = await run.done;
    const left = Number(/LEFT=(\d+)/.exec(output)![1]!);
    expect(code).toBe(0);
    expect(output).toContain("CODE=0 EVIDENCE=true");
    expect(output).toMatch(
      new RegExp(
        `still had processes 0\\.3s after the command exited; stopped them and released the queue slot\\. Still running: ${left} \\(.*left-behind\\)`,
      ),
    );
    expect(() => process.kill(left, 0)).toThrow();
    expect(await queueEntries()).toEqual([]);
  },
);
it("applies decreased capacity without interrupting admitted work", async () => {
  await config(2);
  const a = await acquireBuildSlot(
    queueRoot(),
    "a",
    "test",
    new AbortController().signal,
  );
  const b = await acquireBuildSlot(
    queueRoot(),
    "b",
    "test",
    new AbortController().signal,
  );
  await queueCommand(["configure", "--concurrency", "1"]);
  const abort = new AbortController();
  const pending = acquireBuildSlot(queueRoot(), "c", "test", abort.signal);
  void pending.catch(() => undefined);
  await until(async () => (await queueEntries()).length === 3);
  await releaseBuildSlot(a);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect((await queueEntries()).find((e) => e.label === "c")?.state).toBe(
    "waiting",
  );
  await releaseBuildSlot(b);
  const c = await pending;
  await releaseBuildSlot(c);
});
it("records success only after actual queued execution", async () => {
  const commands: string[][] = [];
  const cmd: [string, ...string[]] = [process.execPath, "--version"];
  expect(
    await runValidation([cmd], queueRoot(), {
      onCommandSuccess: async (command) => {
        commands.push(command);
      },
    }),
  ).toEqual({ cacheHits: 0, executed: 1 });
  expect(commands).toEqual([cmd]);
});

// Windows cannot deliver SIGTERM to another process: kill() terminates it
// without running its handlers, so graceful cancellation exists only on POSIX.
it.skipIf(process.platform === "win32")(
  "cancels parallel resource waiters without launching them or retrying",
  async () => {
    const events = join(queueRoot(), "resource-events");
    const a = {
      command: command("a", events, 20000),
      resources: { exclusive: ["fixture"] },
      failure: { classification: "transient", maxAttempts: 3 },
    };
    const b = { ...a, command: command("b", events, 20000) };
    const run = launch(
      `import {runValidation} from ${JSON.stringify(processModule)};await runValidation([{parallel:${JSON.stringify([a, b])}}],${JSON.stringify(queueRoot())});`,
      { SESH_INTEGRATOR_HOME: join(queueRoot(), "runtime") },
    );
    await until(async () => {
      try {
        return (await readFile(events, "utf8")).includes('"kind":"start"');
      } catch {
        return false;
      }
    });
    run.child.kill("SIGTERM");
    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect((await readFile(events, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(await queueEntries()).toEqual([]);
  },
);
function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
      server.close(() => resolve(true)),
    );
  });
}
it("keeps admission ports below ephemeral ranges and legacy ports unchanged", () => {
  for (let i = 0; i < 1000; i++) {
    const root = `/queue/${i}`;
    const hash = createHash("sha256").update(root).digest().readUInt32BE(0);
    const admission = admissionPorts(root);
    const reuse = admissionPorts(root, true);
    expect(admission.port).toBeGreaterThanOrEqual(10000);
    expect(admission.port).toBeLessThan(15000);
    expect(reuse.port).toBeGreaterThanOrEqual(15000);
    expect(reuse.port).toBeLessThan(20000);
    // Coordinators pinned before the port change derive exactly these.
    expect(admission.legacyPort).toBe(20000 + (hash % 30000));
    expect(reuse.legacyPort).toBe(50000 + (hash % 15000));
  }
});
it.each(["established", "TIME_WAIT"])(
  "admits while an %s outbound loopback socket occupies the legacy mutex port",
  async (state) => {
    const peer = createServer((socket) => socket.on("end", () => socket.end()));
    await new Promise<void>((resolve) =>
      peer.listen(0, "127.0.0.1", () => resolve()),
    );
    const clients: Socket[] = [];
    try {
      // Only OS-assigned client ports collide (Node binds explicit ones with
      // SO_REUSEADDR), so find a queue whose legacy port the OS just used.
      let occupied = 0;
      // Windows hands out client ports from 49152 up to 65535; a run may
      // begin near the top of that range, above the legacy ports.
      for (let attempt = 0; attempt < 1000 && !occupied; attempt++) {
        const client = connect(
          (peer.address() as AddressInfo).port,
          "127.0.0.1",
        );
        clients.push(client);
        await once(client, "connect");
        if (client.localPort! >= 20000 && client.localPort! < 65000)
          occupied = client.localPort!;
      }
      expect(occupied).not.toBe(0);
      if (state === "TIME_WAIT") {
        const client = clients.at(-1)!;
        client.end();
        await once(client, "close");
      }
      const reuse = occupied >= 50000;
      const base = await realpath(queueRoot());
      let root = "";
      for (let i = 0; i < 1_000_000 && !root; i++)
        if (admissionPorts(join(base, `q${i}`), reuse).legacyPort === occupied)
          root = join(base, `q${i}`);
      await mkdir(root);
      // Such sockets reject every listener there, for 60s after TIME_WAIT.
      if (process.platform === "linux")
        expect(await canListen(occupied)).toBe(false);
      const { port } = admissionPorts(root, reuse);
      await gate(
        root,
        async () => {
          // Skipping the occupied legacy port must not admit a second holder.
          await expect(
            gate(root, async () => undefined, undefined, 200, undefined, reuse),
          ).rejects.toThrow(`admission mutex busy on 127.0.0.1:${port};`);
        },
        undefined,
        1000,
        undefined,
        reuse,
      );
    } finally {
      for (const client of clients) client.destroy();
      peer.close();
    }
  },
);
it.runIf(process.platform === "linux")(
  "admits while a socket outside this network namespace holds the legacy mutex port",
  async () => {
    // Under WSL mirrored networking a Windows listener (seen on 127.0.0.1:24830)
    // or excluded port range only rejects Linux binds: the socket table lists
    // nothing, and a probe connects or hangs. Stand in with a listener hidden
    // from the table; older coordinators cannot bind its port either.
    const root = queueRoot();
    const { port, legacyPort } = admissionPorts(await realpath(root));
    const holder = createServer(() => undefined);
    await new Promise<void>((resolve) =>
      holder.listen(
        { host: "127.0.0.1", port: legacyPort, exclusive: true },
        resolve,
      ),
    );
    const local = `:${legacyPort.toString(16).toUpperCase().padStart(4, "0")}`;
    const actual = fs.readFile;
    vi.spyOn(fs, "readFile").mockImplementation((async (
      path: string,
      options: BufferEncoding,
    ) =>
      String(path).startsWith("/proc/net/tcp")
        ? String(await actual(path, options))
            .split("\n")
            .filter((line) => !line.trim().split(/\s+/)[1]?.endsWith(local))
            .join("\n")
        : actual(path, options)) as typeof fs.readFile);
    try {
      await gate(
        root,
        async () => {
          // The current-port mutex still admits only one holder.
          await expect(
            gate(root, async () => undefined, undefined, 200),
          ).rejects.toThrow(`admission mutex busy on 127.0.0.1:${port};`);
        },
        undefined,
        1000,
      );
    } finally {
      holder.close();
    }
  },
);
it("moves the admission mutex past ports the system excludes", async () => {
  // Windows refuses listeners in excluded port ranges with EACCES.
  const root = await realpath(queueRoot());
  const { port, legacyPort } = admissionPorts(root);
  const next = 10000 + ((port - 10000 + 1) % 5000);
  const excluded = new Set([port, next, legacyPort]);
  const listen = Server.prototype.listen;
  vi.spyOn(Server.prototype, "listen").mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    const options = args[0] as { port?: number } | undefined;
    if (typeof options === "object" && excluded.has(options?.port ?? -1)) {
      process.nextTick(() =>
        this.emit(
          "error",
          Object.assign(new Error("listen EACCES"), { code: "EACCES" }),
        ),
      );
      return this;
    }
    return (listen as (...a: unknown[]) => Server).apply(this, args);
  });
  await gate(root, async () => {
    // Every participant takes the same next usable port, so it still excludes.
    await expect(
      gate(root, async () => undefined, undefined, 200),
    ).rejects.toThrow("admission mutex busy");
  });
  await gate(root, async () => undefined);
});
it("excludes older coordinators' legacy mutex while admitting", async () => {
  const { port, legacyPort } = admissionPorts(await realpath(queueRoot()));
  await gate(queueRoot(), async () => {
    expect(await canListen(port)).toBe(false);
    expect(await canListen(legacyPort)).toBe(false);
  });
});
it.each(["port", "legacyPort"] as const)(
  "recovers the OS admission mutex automatically after its %s owner crashes",
  async (key) => {
    const run = launch(
      `import {createServer} from 'node:net';import {realpath} from 'node:fs/promises';import {admissionPorts} from ${JSON.stringify(queueModule)};const port=admissionPorts(await realpath(${JSON.stringify(queueRoot())}))[${JSON.stringify(key)}];createServer(s=>s.destroy()).listen({host:'127.0.0.1',port,exclusive:true},()=>console.log('GATE_READY'));`,
    );
    await until(() => run.output().includes("GATE_READY"));
    const pending = acquireBuildSlot(
      queueRoot(),
      "after gate crash",
      "test",
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await queueEntries()).toEqual([]);
    run.child.kill("SIGKILL");
    await run.done;
    const lease = await pending;
    await releaseBuildSlot(lease);
  },
);
