import { availableParallelism } from "node:os";
import {
  fullValidationCapacity,
  fullValidationSetting,
  queueCapacity,
  queueRoot,
  queueSettings,
} from "./build-queue.js";

/** Environment variable that overrides the derived test worker count. */
export const testWorkersVariable = "SESH_VITEST_MAX_WORKERS";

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

/**
 * Resolve the test worker bound from the environment override or the shared
 * build queue's effective concurrency. An unlimited (or unreadable) queue uses
 * the queue's resource-aware `auto` estimate, because any number of commands
 * may then run together. This only reads queue settings; it never joins the queue.
 */
export async function resolveTestWorkers(
  env: NodeJS.ProcessEnv = process.env,
  cpus = availableParallelism(),
  platform: NodeJS.Platform = process.platform,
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
