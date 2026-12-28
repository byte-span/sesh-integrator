import { spawnSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import {
  availableParallelism,
  cpus as cpuTimes,
  freemem,
  loadavg,
} from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  fullValidationCapacity,
  fullValidationSetting,
  ownerAlive,
  queueCapacity,
  queueEntries,
  queueRoot,
  queueSettings,
} from "./build-queue.js";

/** Environment variable that overrides the derived test worker count. */
export const testWorkersVariable = "SESH_VITEST_MAX_WORKERS";

/**
 * Internal: the worker count `scripts/run-tests.mjs` already chose and logged,
 * so the Vitest config uses it instead of measuring again.
 */
export const plannedWorkersVariable = "SESH_VITEST_PLANNED_WORKERS";

/** The count `scripts/run-tests.mjs` planned, if it set a valid one. */
export function plannedWorkers(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const value = env[plannedWorkersVariable]?.trim();
  return value && /^\d+$/.test(value) && Number(value) >= 1
    ? Number(value)
    : undefined;
}

export interface WorkerBudget {
  maxWorkers: number;
  /** Human-readable origin of the value, for diagnostics. */
  source: string;
}

/**
 * Windows starts processes several times slower than Linux and macOS, and
 * Git-heavy and CLI tests spawn hundreds of them, so a worker per thread
 * starves them past their timeouts (15 workers on 16 threads timed out about
 * 47 tests). Windows runs divide the per-command share by this.
 */
const windowsWorkerDivisor = 4;

/**
 * Workers one command may use when `concurrency` such commands can share
 * `cpus` threads at once. It keeps the runner's usual spare thread, so a single
 * command matches Vitest's own default of one fewer worker than CPUs, except
 * on Windows, which uses a quarter of that (3 workers on 16 threads).
 */
export function boundedWorkers(
  cpus: number,
  concurrency: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const share = Math.max(1, cpus - 1) / Math.max(1, concurrency);
  return Math.max(
    1,
    Math.floor(platform === "win32" ? share / windowsWorkerDivisor : share),
  );
}

/** What the machine has free when a test run starts. */
export interface MachineLoad {
  /** Idle CPU threads (CPUs minus the 1-minute load, or a short sample on Windows). */
  freeCpus: number;
  /** Memory the OS can give new processes without swapping. */
  freeMemoryBytes: number;
  /** Other build-queue commands running now, not counting this run's own. */
  otherRunning: number;
}

/** Memory one Vitest worker and the Git and CLI processes its tests start use. */
export const workerMemoryBytes = 512 * 1024 ** 2;
/** Memory left for the OS, editors and the runs already going. */
export const reservedMemoryBytes = 1024 ** 3;
/** A busy machine still gets this many workers (unless the ceiling is lower). */
export const minimumWorkers = 2;

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * Size a run from what is free now, under the queue-derived `ceiling`. It never
 * goes above the ceiling, so a quiet machine behaves as before, and never below
 * {@link minimumWorkers}. Other running commands get an equal share of the CPUs;
 * idle CPU and free memory further limit how hard the new run pushes.
 */
export function adaptiveWorkers(
  ceiling: number,
  cpus: number,
  platform: NodeJS.Platform,
  load: MachineLoad,
): { maxWorkers: number; detail: string } {
  const divisor = platform === "win32" ? windowsWorkerDivisor : 1;
  const limits: Array<[string, number]> = [
    [
      `${load.otherRunning} other running`,
      boundedWorkers(cpus, load.otherRunning + 1, platform),
    ],
    ["free CPU", Math.floor(Math.max(0, load.freeCpus) / divisor)],
    [
      "free memory",
      Math.floor(
        (load.freeMemoryBytes - reservedMemoryBytes) / workerMemoryBytes,
      ),
    ],
  ];
  let chosen = ceiling;
  let limitedBy = "";
  for (const [name, value] of limits)
    if (value < chosen) {
      chosen = value;
      limitedBy = name;
    }
  const floor = Math.min(minimumWorkers, ceiling);
  const maxWorkers = Math.max(floor, chosen);
  const measured = `${load.freeCpus.toFixed(1)} of ${cpus} CPUs free, ${gib(Math.max(0, load.freeMemoryBytes))} memory free, ${load.otherRunning} other queue command${load.otherRunning === 1 ? "" : "s"} running`;
  return {
    maxWorkers,
    detail:
      maxWorkers < ceiling
        ? `${measured}; lowered from ${ceiling} by ${limitedBy}${chosen < floor ? ` (floor ${floor})` : ""}`
        : measured,
  };
}

/** Measure free CPU and memory and count other running queue commands. */
export async function measureMachineLoad(
  cpus = availableParallelism(),
  platform: NodeJS.Platform = process.platform,
  cwd = process.cwd(),
): Promise<MachineLoad> {
  return {
    freeCpus: await freeCpus(cpus, platform),
    freeMemoryBytes: availableMemoryBytes(platform),
    otherRunning: await otherRunningCommands(cwd),
  };
}

/**
 * Memory the OS can give new processes. On macOS `freemem()` counts only
 * never-used pages, often 1 to 2 GB on a 16 GB machine with plenty to spare,
 * which held every test run to the 2-worker floor and made a full suite take
 * over 20 minutes (BYT-519). There, count the inactive and speculative pages
 * the kernel reclaims on demand too, as Activity Monitor does.
 */
export function availableMemoryBytes(
  platform: NodeJS.Platform = process.platform,
): number {
  if (platform === "darwin") {
    const result = spawnSync("vm_stat", [], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    });
    const reclaimable =
      result.status === 0 ? parseVmStat(result.stdout) : undefined;
    if (reclaimable !== undefined) return Math.max(reclaimable, freemem());
  }
  return freemem();
}

/** Free, inactive and speculative bytes from macOS `vm_stat` output. */
export function parseVmStat(output: string): number | undefined {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  if (!pageSize) return undefined;
  let pages = 0;
  for (const name of ["free", "inactive", "speculative"]) {
    const count = new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m").exec(
      output,
    )?.[1];
    if (count === undefined) return undefined;
    pages += Number(count);
  }
  return pages * Number(pageSize);
}

async function freeCpus(
  cpus: number,
  platform: NodeJS.Platform,
): Promise<number> {
  // Windows has no load average; sample how idle the CPUs are for a moment.
  if (platform !== "win32") return Math.max(0, cpus - loadavg()[0]!);
  const total = (sample: ReturnType<typeof cpuTimes>) =>
    sample.reduce(
      (sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0),
      0,
    );
  const idle = (sample: ReturnType<typeof cpuTimes>) =>
    sample.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  const before = cpuTimes();
  await delay(500);
  const after = cpuTimes();
  const elapsed = total(after) - total(before);
  if (elapsed <= 0) return cpus;
  return (cpus * (idle(after) - idle(before))) / elapsed;
}

/**
 * Running queue commands other than this run's own entry, which has the run's
 * working directory. An unreadable queue counts as none.
 */
async function otherRunningCommands(cwd: string): Promise<number> {
  try {
    const here = await realpath(cwd).catch(() => cwd);
    const running = (await queueEntries(queueRoot())).filter(
      (entry) => entry.state === "running" && ownerAlive(entry),
    );
    let own = 0;
    for (const entry of running)
      if ((await realpath(entry.cwd).catch(() => entry.cwd)) === here) {
        own = 1;
        break;
      }
    return running.length - own;
  } catch {
    return 0;
  }
}

/**
 * Resolve the test worker count: the environment override, or the build
 * queue's ceiling lowered by what the machine has free now (see
 * {@link adaptiveWorkers}). Pass `load` to size without measuring.
 */
export async function resolveTestWorkers(
  env: NodeJS.ProcessEnv = process.env,
  cpus = availableParallelism(),
  platform: NodeJS.Platform = process.platform,
  load?: MachineLoad,
): Promise<WorkerBudget> {
  const override = env[testWorkersVariable]?.trim();
  if (override) {
    const value = Number(override);
    if (!/^\d+$/.test(override) || value < 1 || value > 1024)
      throw new Error(
        `${testWorkersVariable} must be a whole number from 1 to 1024; got "${override}". Unset it to derive the bound from the build queue.`,
      );
    return { maxWorkers: value, source: testWorkersVariable };
  }
  const ceiling = await queueWorkerCeiling(cpus, platform);
  const sized = adaptiveWorkers(
    ceiling.maxWorkers,
    cpus,
    platform,
    load ?? (await measureMachineLoad(cpus, platform)),
  );
  return {
    maxWorkers: sized.maxWorkers,
    source: `${ceiling.source}; ${sized.detail}`,
  };
}

/**
 * The most workers one run may use: the CPUs shared by the build queue's
 * effective concurrency. An unlimited (or unreadable) queue uses the queue's
 * resource-aware `auto` estimate, because any number of commands may then run
 * together. This only reads queue settings; it never joins the queue.
 */
export async function queueWorkerCeiling(
  cpus = availableParallelism(),
  platform: NodeJS.Platform = process.platform,
): Promise<WorkerBudget> {
  const estimate = queueCapacity({ concurrency: "auto", waitSeconds: 1 });
  let concurrency: number;
  let source: string;
  try {
    const limit = queueCapacity(await queueSettings(queueRoot()));
    if (Number.isFinite(limit)) {
      concurrency = limit;
      source = `build queue concurrency ${limit}`;
    } else {
      concurrency = estimate;
      source = `unlimited build queue; resource-aware estimate ${estimate}`;
    }
  } catch {
    concurrency = estimate;
    source = `unreadable build queue settings; resource-aware estimate ${estimate}`;
  }
  // Full validations take turns machine-wide, so fewer test suites than slots
  // overlap. An unreadable turn setting keeps the slot-based bound.
  try {
    const turns = fullValidationCapacity(
      (await fullValidationSetting(queueRoot())).limit,
    );
    if (turns < concurrency) {
      concurrency = turns;
      source += `; full validations ${turns} at a time`;
    }
  } catch {
    // Keep the slot-based bound.
  }
  return {
    maxWorkers: boundedWorkers(cpus, concurrency, platform),
    source: `${cpus} CPUs / ${source}${platform === "win32" ? `; Windows uses 1/${windowsWorkerDivisor}` : ""}`,
  };
}
