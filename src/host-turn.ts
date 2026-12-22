import { randomUUID } from "node:crypto";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { replaceFile } from "./replace-file.js";

/**
 * A shared-machine turn for full validations. Several operating systems on one
 * computer (a Windows host and its WSL guest) have separate runtime homes and
 * loopback mutexes, so the per-machine queue cannot see the others' work. A
 * caller that schedules work on such a computer sets `BUILD_HOST_QUEUE` to
 * `{"root": "<absolute shared folder>", "id": "<participant>", "guest": bool}`.
 * In that folder it keeps load readings: `host.json` for the physical
 * computer and `<participant>.json` for each participant, each with `at` (ms)
 * and `busy` (null, or why new heavy work should wait). An `admitting`
 * directory, created exclusively, serializes changes. The turn is the file
 * `build-slot.json`; its holder rewrites `at` every few seconds.
 */
export interface HostQueue {
  root: string;
  id: string;
  guest: boolean;
}
export interface HostTurn {
  queue: HostQueue;
  token: string;
  stop: () => void;
}
interface Slot {
  version: 1;
  token: string;
  participant: string;
  sessionId: string;
  label: string;
  pid: number;
  hostname: string;
  platform: string;
  startedAt: string;
  at: number;
}
interface Reading {
  at: number;
  busy: string | null;
}

/** Readings older than this hold new turns (their writer refreshes often). */
export const readingFreshMs = 15_000;
/** A turn whose holder stopped refreshing it this long is abandoned. */
export const slotStaleMs = 60_000;
const heartbeatMs = 5_000;
const lockWaitMs = 5_000;

export function hostQueueFromEnv(
  value = process.env.BUILD_HOST_QUEUE,
): HostQueue | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  const q = parsed as Partial<HostQueue> | null;
  if (
    !q ||
    typeof q !== "object" ||
    typeof q.root !== "string" ||
    !isAbsolute(q.root) ||
    typeof q.id !== "string" ||
    !/^[A-Za-z0-9_.-]{1,128}$/.test(q.id) ||
    (q.guest !== undefined && typeof q.guest !== "boolean")
  )
    throw new Error(
      'Invalid BUILD_HOST_QUEUE: use {"root": "<absolute folder>", "id": "<letters, digits, _ . ->", "guest": true|false}.',
    );
  return { root: q.root, id: q.id, guest: q.guest === true };
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // A half-written or unreadable file is treated like a missing one: the
    // writers replace files atomically, so the next read sees a whole file.
    return null;
  }
}
async function reading(path: string): Promise<Reading | null | undefined> {
  const value = (await readJson(path)) as Partial<Reading> | null | undefined;
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value.at !== "number" ||
    !(value.busy === null || typeof value.busy === "string")
  )
    return null;
  return { at: value.at, busy: value.busy };
}
async function slot(root: string): Promise<Slot | null> {
  const value = (await readJson(join(root, "build-slot.json"))) as
    Partial<Slot> | null | undefined;
  if (
    !value ||
    value.version !== 1 ||
    typeof value.token !== "string" ||
    typeof value.at !== "number" ||
    typeof value.pid !== "number"
  )
    return null;
  return value as Slot;
}
async function writeSlot(root: string, value: Slot): Promise<void> {
  const temporary = join(root, `build-slot.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(value) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  await replaceFile(temporary, join(root, "build-slot.json"));
}
/** Same OS and computer name: the holder's PID can be checked directly. */
function holderGone(holder: Slot, now: number): boolean {
  if (now - holder.at > slotStaleMs) return true;
  if (holder.hostname !== hostname() || holder.platform !== process.platform)
    return false;
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
/**
 * Hold the exclusive `admitting` directory for one short change. Returns
 * undefined when another participant keeps it longer than a few seconds; it is
 * never removed here, since its owner may be mid-change.
 */
async function admitting<T>(
  root: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const gate = join(root, "admitting");
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(gate);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) return undefined;
      await delay(50, undefined, { signal });
    }
  }
  try {
    return await action();
  } finally {
    await rmdir(gate);
  }
}
function holderText(holder: Slot): string {
  const plain = stripVTControlCharacters;
  return `${plain(holder.label)} [${plain(holder.sessionId)}, pid ${holder.pid}] on ${plain(holder.participant)}`;
}

/** Why a turn cannot start now, or null when it can. */
async function blocker(
  queue: HostQueue,
  now: number,
): Promise<{ reason: string; live: boolean } | null> {
  const current = await slot(queue.root);
  if (current && !holderGone(current, now))
    return { reason: `held by ${holderText(current)}`, live: true };
  for (const [name, what] of [
    ["host.json", "physical computer"],
    [`${queue.id}.json`, "this system"],
  ] as const) {
    if (name === `${queue.id}.json` && !queue.guest) continue;
    const r = await reading(join(queue.root, name));
    if (!r || Math.abs(now - r.at) > readingFreshMs)
      return {
        reason: `waiting for a fresh ${what} load reading`,
        live: false,
      };
    if (r.busy) return { reason: `${what} ${r.busy}`, live: true };
  }
  return null;
}

/**
 * Take the shared-machine validation turn. Waits while another participant
 * holds it, or while the load readings are missing, stale or busy. A turn
 * already held is never taken back for load: only its holder releases it.
 *
 * `waitSeconds` bounds time without progress: a holder refreshing its turn, or
 * fresh readings that say the computer is busy, show that the participants are
 * alive, so they restart the deadline. Stale readings or a stuck `admitting`
 * directory do not.
 */
export async function acquireHostTurn(
  queue: HostQueue,
  label: string,
  sessionId: string,
  waitSeconds: number,
  signal: AbortSignal,
  onWait?: (reason: string) => void,
): Promise<HostTurn> {
  await mkdir(queue.root, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const waitMs = waitSeconds * 1000;
  let deadline = Date.now() + waitMs;
  let announced = "";
  for (;;) {
    signal.throwIfAborted();
    const result = await admitting(
      queue.root,
      async () => {
        const now = Date.now();
        const blocked = await blocker(queue, now);
        if (blocked) return blocked;
        await writeSlot(queue.root, {
          version: 1,
          token,
          participant: queue.id,
          sessionId,
          label,
          pid: process.pid,
          hostname: hostname(),
          platform: process.platform,
          startedAt: new Date(now).toISOString(),
          at: now,
        });
        return null;
      },
      signal,
    );
    if (result === null) break;
    const reason = result?.reason ?? "its admission folder is busy (admitting)";
    const message = `Shared machine validation turn waiting (${reason}): ${label} [${sessionId}]`;
    if (message !== announced) {
      process.stdout.write(message + "\n");
      announced = message;
    }
    onWait?.(reason);
    if (result?.live) deadline = Date.now() + waitMs;
    else if (Date.now() >= deadline)
      throw new Error(
        `Timed out after ${waitSeconds}s waiting for the shared machine validation turn (${reason}). The shared folder's load readings stopped updating or its admitting folder stayed busy: check that the service that writes them on this computer is running. Folder: ${queue.root}`,
      );
    await delay(500, undefined, { signal });
  }
  process.stdout.write(
    `Shared machine validation turn started: ${label} [${sessionId}]\n`,
  );
  const timer = setInterval(() => {
    void admitting(queue.root, async () => {
      const current = await slot(queue.root);
      if (current?.token === token)
        await writeSlot(queue.root, { ...current, at: Date.now() });
    }).catch(() => undefined);
  }, heartbeatMs);
  timer.unref();
  return { queue, token, stop: () => clearInterval(timer) };
}

export async function releaseHostTurn(turn: HostTurn): Promise<void> {
  turn.stop();
  // Waits longer than admission: a release must not be skipped.
  for (let attempt = 0; attempt < 12; attempt++) {
    const done = await admitting(turn.queue.root, async () => {
      const current = await slot(turn.queue.root);
      if (current?.token === turn.token)
        await unlink(join(turn.queue.root, "build-slot.json"));
      return true;
    });
    if (done) return;
  }
  throw new Error(
    `Could not release the shared machine validation turn: ${join(turn.queue.root, "admitting")} stayed busy. It expires ${slotStaleMs / 1000}s after this process stops refreshing it.`,
  );
}
