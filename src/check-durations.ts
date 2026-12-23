import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { releaseFileLock, tryFileLock } from "./file-lock.js";
import { runtimePaths, writeJsonAtomic } from "./runtime.js";

/**
 * How long each check usually takes, per repository, check and worker:
 * the durations of its recent passed runs, kept in
 * `<runtime>/check-durations/<repository-hash>.json` so they survive restarts.
 * Advisory only: a failed read or write never fails a command.
 * Canonical description: docs/progress.md (Usual duration).
 */
export const CHECK_DURATIONS_SCHEMA = "sesh-integrator/check-durations@1";
/** Passed runs kept per check and worker; the median of these is usual. */
export const DURATION_RUNS = 10;

export interface UsualDuration {
  /** Median of the recent passed runs on this worker, in seconds. */
  seconds: number;
  /** How many passed runs the median is taken from. */
  runs: number;
  hostname: string;
  platform: NodeJS.Platform;
}

interface DurationEntry {
  check: string;
  hostname: string;
  platform: NodeJS.Platform;
  runs: { finishedAt: string; seconds: number }[];
}

interface DurationFile {
  schema: typeof CHECK_DURATIONS_SCHEMA;
  repository: string;
  checks: Record<string, DurationEntry>;
}

const execFileAsync = promisify(execFile);
const repositories = new Map<string, Promise<string | undefined>>();

/** The repository's shared Git directory, the same for all its worktrees. */
export function checkRepository(cwd: string): Promise<string | undefined> {
  let pending = repositories.get(cwd);
  if (!pending) {
    pending = execFileAsync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      windowsHide: true,
      timeout: 10_000,
    })
      .then(async ({ stdout }) => {
        const dir = stdout.trim();
        if (!dir) return undefined;
        const absolute = isAbsolute(dir) ? dir : resolve(cwd, dir);
        return await realpath(absolute).catch(() => absolute);
      })
      .catch(() => undefined);
    repositories.set(cwd, pending);
  }
  return pending;
}

function durationsPath(repository: string): string {
  const digest = createHash("sha256")
    .update(repository)
    .digest("hex")
    .slice(0, 16);
  return join(runtimePaths().root, "check-durations", `${digest}.json`);
}

function entryKey(check: string, host: string, platform: string): string {
  return JSON.stringify([check, host, platform]);
}

async function readDurations(
  repository: string,
): Promise<DurationFile | undefined> {
  try {
    const data = JSON.parse(
      await readFile(durationsPath(repository), "utf8"),
    ) as DurationFile;
    return data.schema === CHECK_DURATIONS_SCHEMA &&
      data.repository === repository &&
      typeof data.checks === "object" &&
      data.checks !== null
      ? data
      : undefined;
  } catch {
    return undefined;
  }
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2
      ? sorted[middle]!
      : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.round(value * 10) / 10;
}

/** The check's usual duration on this worker, or null without passed runs. */
export async function usualCheckDuration(
  repository: string,
  check: string,
  host: string,
  platform: NodeJS.Platform,
): Promise<UsualDuration | null> {
  const entry = (await readDurations(repository))?.checks[
    entryKey(check, host, platform)
  ];
  const runs = (entry?.runs ?? [])
    .map((run) => run.seconds)
    .filter((seconds) => Number.isFinite(seconds) && seconds >= 0);
  if (!runs.length) return null;
  return { seconds: median(runs), runs: runs.length, hostname: host, platform };
}

/** Record one passed run. Gives up quietly when the file stays locked. */
export async function recordCheckDuration(
  repository: string,
  check: string,
  seconds: number,
  host: string,
  platform: NodeJS.Platform,
  finishedAt = new Date().toISOString(),
): Promise<void> {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const path = durationsPath(repository);
  await mkdir(dirname(path), { recursive: true });
  let lock;
  for (let attempt = 0; attempt < 20 && !lock; attempt += 1) {
    lock = await tryFileLock(`${path}.lock`, { purpose: "check durations" });
    if (!lock) await delay(100);
  }
  if (!lock) return;
  try {
    const data: DurationFile = (await readDurations(repository)) ?? {
      schema: CHECK_DURATIONS_SCHEMA,
      repository,
      checks: {},
    };
    const key = entryKey(check, host, platform);
    const entry = data.checks[key] ?? {
      check,
      hostname: host,
      platform,
      runs: [],
    };
    entry.runs = [...entry.runs, { finishedAt, seconds }].slice(-DURATION_RUNS);
    data.checks[key] = entry;
    await writeJsonAtomic(path, data);
  } finally {
    await releaseFileLock(lock);
  }
}
