import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { availableParallelism, homedir, hostname, totalmem } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { connect, createServer, type Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { withCleanup } from "./file-lock.js";
import { replaceFile } from "./replace-file.js";
import { describeLockOwner } from "./lock.js";
import {
  processSnapshot,
  processTree,
  processWorkingDirectories,
  type ProcessEntry,
} from "./process-tree.js";
import { progressPath, type ProgressRecord } from "./progress.js";
import {
  acquireHostTurn,
  hostQueueFromEnv,
  releaseHostTurn,
  type HostTurn,
} from "./host-turn.js";

export interface QueueSettings {
  concurrency: number | "auto" | "unlimited";
  waitSeconds: number;
}
export interface QueueEntry {
  version: 1;
  id: string;
  pid: number;
  hostname: string;
  sessionId: string;
  cwd: string;
  label: string;
  state: "waiting" | "running";
  queuedAt: string;
  startedAt?: string;
}
export interface QueueLease {
  root: string;
  entry: QueueEntry;
  /** Set for a full-validation turn (`heavy/`); absent for a command slot. */
  lane?: "heavy";
  /** The shared-machine turn held with a full-validation turn (BUILD_HOST_QUEUE). */
  host?: HostTurn;
}
/**
 * How many full source/integration validations may run at once on this
 * machine. Kept in `heavy.json`, not `config.json`: older coordinators reject
 * unknown `config.json` keys and would stop admitting work.
 */
export type FullValidationLimit = number | "unlimited";
export const defaultFullValidations: FullValidationLimit = 1;
/** What a waiting validation reports while another one holds the turn. */
export interface ValidationTurnWait {
  /** 1-based place among waiting validations. */
  position: number;
  capacity: number | "unlimited";
  holders: QueueEntry[];
}
/**
 * The newest sign of progress in a turn holder's live progress record: a step
 * starting, finishing or writing output, or its processes gaining CPU time.
 * Null when the holder keeps no readable record of its own (an older
 * coordinator, another runtime home, or a record left by an earlier command).
 */
export async function holderProgressAt(
  holder: QueueEntry,
): Promise<number | null> {
  let record: ProgressRecord;
  try {
    record = JSON.parse(
      await readFile(progressPath(holder.sessionId), "utf8"),
    ) as ProgressRecord;
  } catch {
    return null;
  }
  if (
    record?.pid !== holder.pid ||
    record.hostname !== holder.hostname ||
    !Array.isArray(record.steps)
  )
    return null;
  let newest: number | null = null;
  for (const step of record.steps)
    for (const at of [
      step.startedAt,
      step.finishedAt,
      step.lastOutputAt,
      step.liveness?.lastCpuGrowthAt,
    ]) {
      const time = at ? Date.parse(at) : NaN;
      if (Number.isFinite(time) && (newest === null || time > newest))
        newest = time;
    }
  return newest;
}
/** `held by A [session, pid] for 12 min; quiet for 15 min` style facts. */
function describeHolderQuiet(
  holders: QueueEntry[],
  progressAt: Map<string, number | null>,
  now = Date.now(),
): string {
  return holders
    .map((h) => {
      const at = progressAt.get(h.id);
      return at === null || at === undefined
        ? `${stripVTControlCharacters(h.label)} [${stripVTControlCharacters(h.sessionId)}] keeps no readable progress record, so only its commands starting or finishing count`
        : `${stripVTControlCharacters(h.label)} [${stripVTControlCharacters(h.sessionId)}] had no output, no CPU growth and no command start or finish for ${Math.round((now - at) / 1000)}s`;
    })
    .join("; ");
}
/**
 * A lightweight command running without a slot (bypassBuildQueue). Kept in
 * `bypassed/`, never `entries/`: it holds no capacity, admission ignores it,
 * and older coordinators, which reject unknown entry states, never read it.
 */
export interface QueueBypass {
  version: 1;
  id: string;
  pid: number;
  hostname: string;
  sessionId: string;
  cwd: string;
  label: string;
  reason: string;
  startedAt: string;
}
export interface QueueBypassLease {
  root: string;
  bypass: QueueBypass;
}
// Machines without config.json get a resource-aware limit. 7f64fc1 defaulted to
// "unlimited" because "auto" gave one slot on a 7.5 GiB benchmark machine,
// serializing concurrent validations (about 3x slower than pre-queue). That
// trades memory protection for speed, so "unlimited" is now opt-in; waits time
// out only without progress, so a slower but moving queue does not fail.
const defaults: QueueSettings = { concurrency: "auto", waitSeconds: 900 };

// Stable capacity, not a fluctuating free-memory snapshot. Leave room for the UI,
// OS and editors, and assume builds may each have their own worker pools.
export function defaultConcurrency(cpus: number, memoryBytes: number): number {
  const gib = 1024 ** 3;
  return Math.max(
    1,
    Math.min(
      4,
      Math.floor(cpus / 2),
      Math.floor((memoryBytes - 2 * gib) / (4 * gib)),
    ),
  );
}
export function queueRoot(): string {
  if (
    process.env.SESH_BUILD_QUEUE_HOME &&
    !isAbsolute(process.env.SESH_BUILD_QUEUE_HOME)
  )
    throw new Error(
      "SESH_BUILD_QUEUE_HOME must be an absolute local path shared by all participants.",
    );
  return resolve(
    process.env.SESH_BUILD_QUEUE_HOME ||
      join(
        homedir(),
        ".sesh-integrator",
        "build-queue",
        createHash("sha256").update(hostname()).digest("hex").slice(0, 16),
      ),
  );
}
export async function queueSettings(
  root = queueRoot(),
): Promise<QueueSettings> {
  return (await loadQueueSettings(root)).settings;
}
async function loadQueueSettings(
  root: string,
): Promise<{ settings: QueueSettings; explicit: boolean }> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
  } catch (error) {
    if (code(error) === "ENOENT")
      return { settings: { ...defaults }, explicit: false };
    throw error;
  }
  const settings = value as Partial<QueueSettings> | null;
  if (
    !settings ||
    typeof settings !== "object" ||
    Object.keys(settings).some(
      (key) => !["concurrency", "waitSeconds"].includes(key),
    ) ||
    !(
      settings.concurrency === "auto" ||
      settings.concurrency === "unlimited" ||
      (Number.isSafeInteger(settings.concurrency) &&
        Number(settings.concurrency) >= 1 &&
        Number(settings.concurrency) <= 64)
    ) ||
    !Number.isSafeInteger(settings.waitSeconds) ||
    Number(settings.waitSeconds) < 1 ||
    Number(settings.waitSeconds) > 86400
  )
    throw new Error(
      `Invalid build queue config: ${join(root, "config.json")}. Use concurrency "unlimited", "auto" or 1–64 and waitSeconds 1–86400.`,
    );
  return { settings: settings as QueueSettings, explicit: true };
}
export async function fullValidationSetting(
  root = queueRoot(),
): Promise<{ limit: FullValidationLimit; explicit: boolean }> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, "heavy.json"), "utf8"));
  } catch (error) {
    if (code(error) === "ENOENT")
      return { limit: defaultFullValidations, explicit: false };
    throw error;
  }
  const limit = (value as { fullValidations?: unknown } | null)
    ?.fullValidations;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).some((key) => key !== "fullValidations") ||
    !(
      limit === "unlimited" ||
      (Number.isSafeInteger(limit) && Number(limit) >= 1 && Number(limit) <= 64)
    )
  )
    throw new Error(
      `Invalid build queue setting: ${join(root, "heavy.json")}. Use fullValidations "unlimited" or 1–64.`,
    );
  return { limit: limit as FullValidationLimit, explicit: true };
}
export function fullValidationCapacity(limit: FullValidationLimit): number {
  return limit === "unlimited" ? Infinity : limit;
}
// Memory uses the lower of OS total memory and Node's process constraint.
function autoInputs(): { cpus: number; memoryBytes: number } {
  const constrained = process.constrainedMemory?.() || Infinity;
  return {
    cpus: availableParallelism(),
    memoryBytes: Math.min(totalmem(), constrained),
  };
}
export function queueCapacity(settings: QueueSettings): number {
  if (settings.concurrency === "unlimited") return Infinity;
  if (settings.concurrency !== "auto") return settings.concurrency;
  const { cpus, memoryBytes } = autoInputs();
  return defaultConcurrency(cpus, memoryBytes);
}
export function ownerAlive(
  entry: Pick<QueueEntry, "pid" | "hostname">,
): boolean {
  if (entry.hostname !== hostname()) return true;
  try {
    process.kill(entry.pid, 0);
    return true;
  } catch (error) {
    return code(error) !== "ESRCH";
  }
}
export async function queueEntries(
  root = queueRoot(),
  dir: "entries" | "heavy" = "entries",
): Promise<QueueEntry[]> {
  let names: string[];
  try {
    names = await readdir(join(root, dir));
  } catch (error) {
    if (code(error) === "ENOENT") return [];
    throw error;
  }
  const entries: QueueEntry[] = [];
  for (const name of names.filter((name) => name.endsWith(".json"))) {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(join(root, dir, name), "utf8"));
    } catch (error) {
      if (code(error) === "ENOENT") continue;
      throw new Error(
        `Unreadable build queue entry ${name}; preserve it for inspection.`,
        { cause: error },
      );
    }
    const e = value as Partial<QueueEntry> | null;
    if (
      !e ||
      e.version !== 1 ||
      typeof e.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(e.id) ||
      name !== `${e.id}.json` ||
      !Number.isSafeInteger(e.pid) ||
      Number(e.pid) < 1 ||
      typeof e.hostname !== "string" ||
      typeof e.cwd !== "string" ||
      typeof e.sessionId !== "string" ||
      typeof e.label !== "string" ||
      typeof e.queuedAt !== "string" ||
      !Number.isFinite(Date.parse(e.queuedAt)) ||
      !["waiting", "running"].includes(e.state ?? "")
    )
      throw new Error(
        `Invalid build queue entry ${name}; preserve it for inspection.`,
      );
    entries.push(e as QueueEntry);
  }
  return entries.sort(
    (a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id),
  );
}
async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  await replaceFile(temporary, path);
}
function entryPath(
  root: string,
  id: string,
  dir: "entries" | "heavy" = "entries",
): string {
  return join(root, dir, `${id}.json`);
}

// Ports depend only on the canonical root so every participant agrees. Current
// ports stay below the Linux (32768–60999) and IANA (49152–65535) ephemeral
// ranges, where any loopback connection, including a 60-second TIME_WAIT, can
// occupy the port longer than admission waits. Legacy ports are those used by
// coordinators pinned before this change. All four ranges are disjoint so a
// process holding a reuse mutex can still take the nested admission mutex.
export function admissionPorts(
  canonical: string,
  reuse = false,
): { port: number; legacyPort: number } {
  const hash = createHash("sha256").update(canonical).digest().readUInt32BE(0);
  return {
    port: (reuse ? 15000 : 10000) + (hash % 5000),
    legacyPort: (reuse ? 50000 : 20000) + (hash % (reuse ? 15000 : 30000)),
  };
}

// A short-lived OS-owned loopback listener is the admission mutex. It accepts
// no protocol/data and closes after one filesystem transaction. Unlike a file
// gate, the OS releases it even on SIGKILL; no stale-gate deletion race exists.
// A port collision only delays/fails admission; it cannot over-admit work.
export async function gate<T>(
  root: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
  waitMs = 10000,
  onWait?: () => void,
  reuse = false,
): Promise<T> {
  await mkdir(join(root, "entries"), { recursive: true, mode: 0o700 });
  const { port, legacyPort } = admissionPorts(await realpath(root), reuse);
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    const server = await listenMutex(port, reuse);
    let legacy: Server | "busy" | "occupied" = "busy";
    if (server)
      try {
        legacy = await holdLegacy(legacyPort);
      } catch (error) {
        await close(server);
        throw error;
      }
    if (server && legacy !== "busy")
      return withCleanup(
        action,
        async () => {
          if (legacy !== "occupied") await close(legacy);
          await close(server);
        },
        "Build queue gate cleanup",
      );
    if (server) await close(server);
    if (Date.now() >= deadline)
      throw new Error(
        `Build queue admission mutex busy on 127.0.0.1:${server ? legacyPort : port}; retry after the current operation ends. Queue: ${root}`,
      );
    onWait?.();
    await delay(reuse ? 25 : 1, undefined, { signal });
  }
}
// Older pinned coordinators exclude each other only through the legacy port,
// so hold it too. Any listener there may be their mutex and is waited for. A
// port occupied by a non-listening socket (an outbound connection or
// TIME_WAIT) rejects their listeners as well, so it is skipped; the second
// attempt keeps a gate released between listen and probe from being skipped.
async function holdLegacy(port: number): Promise<Server | "busy" | "occupied"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const server = await listen(port);
    // No coordinator can listen in a port range Windows excludes.
    if (server === "excluded") return "occupied";
    if (server) return server;
    if (await listening(port)) return "busy";
  }
  return "occupied";
}
// Linux lists every listener in this network namespace, where an older
// coordinator sharing the queue must run. A port held only outside it, as WSL
// mirrored networking shows Windows sockets and excluded port ranges, rejects
// their listeners too and is skipped. Probing it would wait out the deadline: a
// Windows listener accepts, and connects to other such ports hang. Elsewhere,
// probe instead.
async function listening(port: number): Promise<boolean> {
  return (await listedListener(port)) ?? probeListener(port);
}
async function listedListener(port: number): Promise<boolean | undefined> {
  if (process.platform !== "linux") return undefined;
  const tables = await Promise.all(
    ["/proc/net/tcp", "/proc/net/tcp6"].map((path) =>
      readFile(path, "utf8").catch(() => undefined),
    ),
  );
  if (tables[0] === undefined) return undefined;
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return tables.some((table) =>
    (table ?? "")
      .split("\n")
      .slice(1)
      .some((line) => {
        const [, address, , state] = line.trim().split(/\s+/);
        return state === "0A" && !!address?.endsWith(local);
      }),
  );
}
// Unclear outcomes count as a listener so admission fails closed.
function probeListener(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    // Windows reports a refused loopback connection only after SYN retries.
    socket.setTimeout(3000, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", (error) => {
      socket.destroy();
      resolve(code(error) !== "ECONNREFUSED");
    });
    // Reset rather than close so the probe leaves no TIME_WAIT behind.
    socket.once("connect", () => {
      socket.resetAndDestroy();
      resolve(true);
    });
  });
}
function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
// Windows refuses listeners in its excluded port ranges (blocks Hyper-V,
// WinNAT or Docker reserve) with EACCES. Every process on the machine sees
// the same exclusions, so all participants move on to the same next port.
const mutexPorts = new Map<number, number>();
async function listenMutex(
  port: number,
  reuse: boolean,
): Promise<Server | undefined> {
  const start = reuse ? 15000 : 10000;
  let candidate = mutexPorts.get(port) ?? port;
  for (let tried = 0; tried < 5000; tried++) {
    const server = await listen(candidate);
    if (server !== "excluded") {
      mutexPorts.set(port, candidate);
      return server;
    }
    candidate = start + ((candidate - start + 1) % 5000);
  }
  throw new Error(
    `Build queue admission needs a loopback port in ${start}-${start + 4999}, and this computer excludes all of them`,
  );
}
function listen(port: number): Promise<Server | undefined | "excluded"> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error) =>
      code(error) === "EADDRINUSE"
        ? resolve(undefined)
        : code(error) === "EACCES"
          ? resolve("excluded")
          : reject(error),
    );
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
      resolve(server),
    );
  });
}
export async function acquireBuildSlot(
  cwd: string,
  label: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<QueueLease> {
  const root = queueRoot();
  const settings = await queueSettings(root);
  const entry: QueueEntry = {
    version: 1,
    id: randomUUID(),
    pid: process.pid,
    hostname: hostname(),
    sessionId,
    cwd,
    label,
    state: "waiting",
    queuedAt: new Date().toISOString(),
  };
  const lease = { root, entry };
  let registered = false;
  // waitSeconds bounds time without progress, not total wait: a running entry
  // finishing or this request moving up restarts the deadline.
  const waitMs = settings.waitSeconds * 1000;
  let deadline = Date.now() + waitMs;
  let seenRunning = new Set<string>();
  let lastPosition = Infinity;
  let announced = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await gate(
        root,
        async () => {
          if (!registered) {
            await atomicJson(entryPath(root, entry.id), entry);
            registered = true;
          }
          const entries = await queueEntries(root);
          // Dead waiting owners cannot have launched work: running is persisted
          // under this gate before spawn. Dead running owners may have descendants.
          for (const e of entries)
            if (e.state === "waiting" && !ownerAlive(e))
              await unlink(entryPath(root, e.id));
          const active = entries.filter(
            (e) => e.state === "running" || ownerAlive(e),
          );
          const runningEntries = active.filter((e) => e.state === "running");
          const running = runningEntries.length;
          const waiting = active.filter((e) => e.state === "waiting");
          const limit = queueCapacity(await queueSettings(root));
          const position = waiting.findIndex((e) => e.id === entry.id);
          if (position < 0)
            throw new Error(`Build queue ownership lost: ${entry.id}`);
          // An orphan blocks every admission until its workload is confirmed
          // stopped, so waiting out the deadline cannot help. BYT-249: the
          // orphans of finished sessions are checked outside this gate.
          const orphans = runningEntries.filter((e) => !ownerAlive(e));
          if (orphans.length)
            return {
              admitted: false,
              progressed: false,
              place: "",
              message: "",
              orphans,
            };
          const progressed =
            position < lastPosition ||
            [...seenRunning].some(
              (id) => !runningEntries.some((e) => e.id === id),
            );
          seenRunning = new Set(runningEntries.map((e) => e.id));
          lastPosition = position;
          const capacityLabel = limit === Infinity ? "unlimited" : limit;
          // Reserve capacity for earlier waiters without forcing each free slot
          // to wait for the head waiter's next polling interval.
          if (position < limit - running) {
            entry.state = "running";
            entry.startedAt = new Date().toISOString();
            await atomicJson(entryPath(root, entry.id), entry);
            return {
              admitted: true,
              progressed,
              place: "",
              message: `Build queue running (${running + 1}/${capacityLabel}): ${label} [${sessionId}]`,
            };
          }
          const place = `#${position + 1}, ${running}/${capacityLabel} running`;
          return {
            admitted: false,
            progressed,
            place,
            message: `Build queue waiting (${place}): ${label} [${sessionId}]`,
          };
        },
        signal,
      );
      if ("orphans" in result && result.orphans) {
        const outcome = await releaseFinishedOrphans(root, result.orphans, {
          ownSessionId: sessionId,
        });
        if (outcome.released.length)
          process.stdout.write(outcome.released.join("\n") + "\n");
        if (outcome.kept.length)
          throw new Error(orphanedMessage(outcome.kept, root));
        deadline = Date.now() + waitMs;
        continue;
      }
      if (result.message !== announced) {
        process.stdout.write(result.message + "\n");
        announced = result.message;
      }
      if (result.admitted) return lease;
      if (result.progressed) deadline = Date.now() + waitMs;
      else if (Date.now() >= deadline)
        throw new Error(
          `Timed out after ${settings.waitSeconds}s without build queue progress (${result.place}): no running command finished and this request did not move up. Run seshx queue status to inspect the running commands; raise the limit with seshx queue configure --wait-seconds <1-86400>. Queue: ${root}`,
        );
      await delay(100, undefined, { signal });
    }
  } catch (error) {
    if (!registered) throw error;
    return withCleanup(
      async () => {
        throw error;
      },
      () => releaseBuildSlot(lease),
    );
  }
}
export async function releaseBuildSlot(lease: QueueLease): Promise<void> {
  if (lease.host) {
    const { host, ...local } = lease;
    return withCleanup(
      () => releaseHostTurn(host),
      () => releaseBuildSlot(local),
      "Validation turn cleanup",
    );
  }
  const dir = lease.lane ?? "entries";
  await gate(lease.root, async () => {
    const current = (await queueEntries(lease.root, dir)).find(
      (e) => e.id === lease.entry.id,
    );
    if (
      !current ||
      current.pid !== process.pid ||
      current.hostname !== hostname()
    )
      throw new Error(
        `Build queue ownership changed; preserving ${lease.entry.id}`,
      );
    await unlink(entryPath(lease.root, lease.entry.id, dir));
  });
}
/** Who holds the full-validation turn, for messages and progress. */
export function describeTurnHolders(holders: QueueEntry[]): string {
  const plain = stripVTControlCharacters;
  return holders.length
    ? holders
        .map((e) => `${plain(e.label)} [${plain(e.sessionId)}, pid ${e.pid}]`)
        .join("; ")
    : "nobody (admitting)";
}
/**
 * Take this machine's turn for a full source/integration validation run. Turns
 * are a separate lane (`heavy/`) on top of the command slots: the holder's
 * commands still take ordinary slots, so lighter commands (setup, lightweight
 * tiers, post-checks) keep sharing those slots and are never serialized here.
 *
 * A turn holds no processes itself; its commands' slots do. So a dead owner's
 * turn is released at once, while any of its still-running slots keep blocking
 * admission until confirmed recovery. The no-progress deadline restarts when a
 * holder finishes, this request moves up, or a holder's commands start or
 * finish, so a validation that keeps moving never times out its waiters.
 */
export async function acquireValidationTurn(
  cwd: string,
  label: string,
  sessionId: string,
  signal: AbortSignal,
  onWait?: (wait: ValidationTurnWait) => void,
  onHostWait?: (reason: string) => void,
): Promise<QueueLease> {
  const root = queueRoot();
  const settings = await queueSettings(root);
  await mkdir(join(root, "heavy"), { recursive: true, mode: 0o700 });
  const entry: QueueEntry = {
    version: 1,
    id: randomUUID(),
    pid: process.pid,
    hostname: hostname(),
    sessionId,
    cwd,
    label,
    state: "waiting",
    queuedAt: new Date().toISOString(),
  };
  const lease: QueueLease = { root, entry, lane: "heavy" };
  let registered = false;
  const waitMs = settings.waitSeconds * 1000;
  let deadline = Date.now() + waitMs;
  let seen = new Set<string>();
  let progressAt = new Map<string, number | null>();
  let lastPosition = Infinity;
  let announced = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await gate(
        root,
        async () => {
          if (!registered) {
            await atomicJson(entryPath(root, entry.id, "heavy"), entry);
            registered = true;
          }
          const entries = await queueEntries(root, "heavy");
          for (const e of entries)
            if (!ownerAlive(e))
              await unlink(entryPath(root, e.id, "heavy")).catch(
                () => undefined,
              );
          const active = entries.filter(ownerAlive);
          const holders = active.filter((e) => e.state === "running");
          const waiting = active.filter((e) => e.state === "waiting");
          const limit = fullValidationCapacity(
            (await fullValidationSetting(root)).limit,
          );
          const position = waiting.findIndex((e) => e.id === entry.id);
          if (position < 0)
            throw new Error(`Validation turn ownership lost: ${entry.id}`);
          const slots = (await queueEntries(root)).filter((slot) =>
            holders.some(
              (h) => h.pid === slot.pid && h.hostname === slot.hostname,
            ),
          );
          const current = new Set([
            ...holders.map((h) => h.id),
            ...slots.map((s) => `${s.id}:${s.state}`),
          ]);
          // A holder running one long command (a whole test suite) starts and
          // finishes nothing for a long time; its output and CPU time, kept
          // in its progress record on every platform, are its progress.
          let holderMoved = false;
          const nextProgressAt = new Map<string, number | null>();
          for (const h of holders) {
            const at = await holderProgressAt(h);
            nextProgressAt.set(h.id, at);
            // Seen before (so not the first look) and newer than then.
            if (
              progressAt.has(h.id) &&
              at !== null &&
              at > (progressAt.get(h.id) ?? -Infinity)
            )
              holderMoved = true;
          }
          progressAt = nextProgressAt;
          const progressed =
            holderMoved ||
            position < lastPosition ||
            [...seen].some((id) => !current.has(id));
          seen = current;
          lastPosition = position;
          const capacity: ValidationTurnWait["capacity"] =
            limit === Infinity ? "unlimited" : limit;
          if (position < limit - holders.length) {
            entry.state = "running";
            entry.startedAt = new Date().toISOString();
            await atomicJson(entryPath(root, entry.id, "heavy"), entry);
            return {
              admitted: true,
              progressed,
              wait: { position: position + 1, capacity, holders },
              message: `Validation turn started (${holders.length + 1}/${capacity} full validations): ${label} [${sessionId}]`,
            };
          }
          return {
            admitted: false,
            progressed,
            wait: { position: position + 1, capacity, holders },
            message: `Validation turn waiting (#${position + 1}, ${holders.length}/${capacity} full validations running; held by ${describeTurnHolders(holders)}): ${label} [${sessionId}]`,
          };
        },
        signal,
      );
      if (result.message !== announced) {
        process.stdout.write(result.message + "\n");
        announced = result.message;
      }
      if (result.admitted) {
        // BYT-379: other systems on this computer (a host and its VM) share
        // one turn as well. Taken after this system's own turn, so a waiter
        // here holds nothing the other systems need.
        const shared = hostQueueFromEnv();
        if (shared)
          lease.host = await acquireHostTurn(
            shared,
            label,
            sessionId,
            settings.waitSeconds,
            signal,
            onHostWait,
          );
        return lease;
      }
      onWait?.(result.wait);
      if (result.progressed) deadline = Date.now() + waitMs;
      else if (Date.now() >= deadline)
        throw new Error(
          `Timed out after ${settings.waitSeconds}s waiting for a full validation turn without progress (#${result.wait.position}; held by ${describeTurnHolders(result.wait.holders)}): ${describeHolderQuiet(result.wait.holders, progressAt)}, no validation finished, and this request did not move up. The holder looks stuck, not this session: inspect it with seshx progress --session <its session> and seshx queue status, and stop it if it is hung; raise the limit with seshx queue configure --wait-seconds <1-86400>. Queue: ${root}`,
        );
      await delay(250, undefined, { signal });
    }
  } catch (error) {
    if (!registered) throw error;
    return withCleanup(
      async () => {
        throw error;
      },
      () => releaseBuildSlot(lease),
    );
  }
}
function bypassPath(root: string, id: string): string {
  return join(root, "bypassed", `${id}.json`);
}
/**
 * Record a command that runs without a slot so queue status can show it. No
 * admission mutex: the record changes no capacity. Records of dead local
 * owners are pruned here because they never held a slot to recover.
 */
export async function registerQueueBypass(
  cwd: string,
  label: string,
  sessionId: string,
  reason: string,
): Promise<QueueBypassLease> {
  const root = queueRoot();
  await mkdir(join(root, "bypassed"), { recursive: true, mode: 0o700 });
  for (const stale of await queueBypasses(root))
    if (!ownerAlive(stale))
      await unlink(bypassPath(root, stale.id)).catch(() => undefined);
  const bypass: QueueBypass = {
    version: 1,
    id: randomUUID(),
    pid: process.pid,
    hostname: hostname(),
    sessionId,
    cwd,
    label,
    reason,
    startedAt: new Date().toISOString(),
  };
  await atomicJson(bypassPath(root, bypass.id), bypass);
  return { root, bypass };
}
export async function releaseQueueBypass(
  lease: QueueBypassLease,
): Promise<void> {
  try {
    await unlink(bypassPath(lease.root, lease.bypass.id));
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}
/** Commands currently running without a slot. Unreadable records are skipped. */
export async function queueBypasses(
  root = queueRoot(),
): Promise<QueueBypass[]> {
  let names: string[];
  try {
    names = await readdir(join(root, "bypassed"));
  } catch (error) {
    if (code(error) === "ENOENT") return [];
    throw error;
  }
  const records: QueueBypass[] = [];
  for (const name of names.filter((name) => name.endsWith(".json"))) {
    let value: Partial<QueueBypass> | null;
    try {
      value = JSON.parse(
        await readFile(join(root, "bypassed", name), "utf8"),
      ) as Partial<QueueBypass> | null;
    } catch {
      continue; // Removed or mid-write; it holds no capacity either way.
    }
    if (
      value &&
      value.version === 1 &&
      typeof value.id === "string" &&
      name === `${value.id}.json` &&
      Number.isSafeInteger(value.pid) &&
      typeof value.hostname === "string" &&
      typeof value.sessionId === "string" &&
      typeof value.cwd === "string" &&
      typeof value.label === "string" &&
      typeof value.reason === "string" &&
      typeof value.startedAt === "string"
    )
      records.push(value as QueueBypass);
  }
  return records.sort(
    (a, b) =>
      a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id),
  );
}
/** A dead owner's entry that was not released automatically, and why. */
export type KeptOrphan = QueueEntry & { why?: string };
export interface OrphanRelease {
  /** One line per released entry: what was removed, and from where. */
  released: string[];
  kept: KeptOrphan[];
}
export interface OrphanReleaseOptions {
  /** `heavy` for validation turns; command slots otherwise. */
  lane?: "heavy";
  /** Whether the entry's owner and every process it started are gone. */
  stopped?: (entry: QueueEntry) => Promise<boolean>;
  /** BYT-511: the requesting session, whose own dead entries are released too. */
  ownSessionId?: string;
}

/**
 * BYT-249: no process can still run for an entry whose owner PID is dead
 * when no process descends from it (Windows keeps a dead parent's PID on its
 * children; POSIX commands run in their own process group, found through it)
 * and, on Linux, no process works inside the entry's directory. A snapshot
 * that can't be read confirms nothing.
 */
export async function workloadStopped(
  entry: Pick<QueueEntry, "pid" | "cwd">,
  snapshot: () => Promise<ProcessEntry[]> = processSnapshot,
  cwds: () => Promise<Map<number, string>> = processWorkingDirectories,
): Promise<boolean> {
  let processes: ProcessEntry[];
  let directories: Map<number, string>;
  try {
    [processes, directories] = await Promise.all([snapshot(), cwds()]);
  } catch {
    return false;
  }
  // processTree starts from a live root or its group; a dead root's children
  // still name it as their parent.
  const descendants = [
    ...processTree(entry.pid, processes),
    ...processes.filter((item) => item.ppid === entry.pid),
  ].filter((item) => item.pid !== process.pid);
  if (descendants.length) return false;
  const inside = (path: string) =>
    path === entry.cwd ||
    path.startsWith(entry.cwd.replace(/[\\/]+$/, "") + sep);
  for (const [pid, cwd] of directories)
    if (pid !== process.pid && inside(cwd)) return false;
  return true;
}

/**
 * BYT-249: releases the running entries of dead owners whose session record
 * here is finished (succeeded, no changes, abandoned), once their whole
 * workload is confirmed stopped, as `queue recover --confirmed-stopped` does
 * after a person checked. An unfinished session's entry, or one whose
 * processes may still run, is kept with the reason.
 */
export async function releaseFinishedOrphans(
  root: string,
  orphans: QueueEntry[],
  options: OrphanReleaseOptions = {},
): Promise<OrphanRelease> {
  const plain = stripVTControlCharacters;
  const dir = options.lane ?? "entries";
  const outcome: OrphanRelease = { released: [], kept: [] };
  for (const orphan of orphans) {
    if (ownerAlive(orphan)) continue;
    const owner = await describeLockOwner(orphan.sessionId);
    // BYT-511: the requesting session's own earlier run died (a paused or
    // powered-off machine); this run replaces it, so its entry is released
    // like a finished session's once nothing it started still runs.
    const own =
      !!owner.session &&
      options.ownSessionId !== undefined &&
      orphan.sessionId === options.ownSessionId;
    // The queue is shared by every runtime home on this computer, so a
    // session with no record here may be another runtime's: it is kept.
    if (!owner.session || (!owner.finished && !own)) {
      outcome.kept.push({
        ...orphan,
        why: owner.session
          ? `its session is unfinished (${owner.label}); resume or abandon it first`
          : "its session has no record in this runtime",
      });
      continue;
    }
    if (!(await (options.stopped ?? workloadStopped)(orphan))) {
      outcome.kept.push({
        ...orphan,
        why: "a process it started may still be running",
      });
      continue;
    }
    const removed = await gate(root, async () => {
      const current = (await queueEntries(root, dir)).find(
        (e) => e.id === orphan.id,
      );
      if (
        !current ||
        current.pid !== orphan.pid ||
        current.hostname !== orphan.hostname ||
        ownerAlive(current)
      )
        return false;
      await unlink(entryPath(root, current.id, dir));
      return true;
    });
    if (removed)
      outcome.released.push(
        `Released build queue ${dir === "heavy" ? "validation turn" : "entry"} ${orphan.id} (${plain(orphan.label)}; session ${plain(orphan.sessionId)}, ${owner.label}; dead pid ${orphan.pid}): ${owner.finished ? "its session is finished" : "it was this session's own earlier run, which stopped,"} and no process it started is still running. Queue: ${root}`,
      );
  }
  return outcome;
}

/**
 * BYT-249: releases every entry (slots and validation turns) of a dead owner
 * whose session is finished, limited to `sessionId` when given. Used after
 * `abandon --cancelled` so a cancelled ticket's leftovers block nobody.
 */
export async function releaseFinishedSessionEntries(
  sessionId?: string,
  options: Pick<OrphanReleaseOptions, "stopped"> = {},
): Promise<OrphanRelease> {
  const root = queueRoot();
  const outcome: OrphanRelease = { released: [], kept: [] };
  for (const lane of ["entries", "heavy"] as const) {
    const dead = (await queueEntries(root, lane)).filter(
      (e) =>
        !ownerAlive(e) &&
        (sessionId === undefined || e.sessionId === sessionId),
    );
    if (!dead.length) continue;
    const result = await releaseFinishedOrphans(root, dead, {
      ...options,
      ...(lane === "heavy" ? { lane } : {}),
    });
    outcome.released.push(...result.released);
    outcome.kept.push(...result.kept);
  }
  return outcome;
}

function orphanedMessage(orphans: KeptOrphan[], root: string): string {
  const plain = stripVTControlCharacters;
  return [
    `Build queue blocked: ${orphans.length === 1 ? "the owner of this running entry exited. Its" : "the owners of these running entries exited. Their"} build/test commands may still be running, so no new command can start until recovery.`,
    ...orphans.map(
      (e) =>
        `  ${e.id}: ${plain(e.label)}; session ${plain(e.sessionId)}; pid ${e.pid}; ${plain(e.cwd)}${e.why ? ` (not released automatically: ${e.why})` : ""}`,
    ),
    "To recover:",
    "  1. Confirm in the OS process tools (for example ps or Task Manager) that the original CLI and all its descendants stopped. Never kill an unrelated or reused PID.",
    ...orphans.map(
      (e, i) =>
        `  ${i === 0 ? "2. Run:" : "   Run:"} seshx queue recover ${e.id} --confirmed-stopped`,
    ),
    "  3. Retry this command with its pinned coordinator.",
    `Queue: ${root}`,
  ].join("\n");
}
export async function printBuildQueue(): Promise<void> {
  const root = queueRoot();
  const { settings, explicit } = await loadQueueSettings(root);
  const entries = await queueEntries(root);
  const source = explicit ? "machine setting" : "default";
  let concurrency: string;
  if (settings.concurrency === "unlimited")
    concurrency = `unlimited (no throttling; ${source})`;
  else if (settings.concurrency === "auto") {
    const { cpus, memoryBytes } = autoInputs();
    concurrency = `${queueCapacity(settings)} (auto, ${source}: resource-aware limit for ${cpus} CPU threads and ${(memoryBytes / 1024 ** 3).toFixed(1)} GiB memory)`;
  } else concurrency = `${settings.concurrency} (${source})`;
  const heavy = await fullValidationSetting(root);
  const turns = await queueEntries(root, "heavy");
  const heavySource = heavy.explicit
    ? `machine setting, ${join(root, "heavy.json")}`
    : "default";
  const fullValidations =
    heavy.limit === "unlimited"
      ? `unlimited (no turn-taking; ${heavySource})`
      : `${heavy.limit} at a time (${heavySource})`;
  process.stdout.write(
    `Build queue: ${root}\n  concurrency: ${concurrency}\n  full validations: ${fullValidations}\n  wait: ${settings.waitSeconds}s without progress (${source})\n  settings: ${explicit ? join(root, "config.json") : "built-in defaults (no config.json)"}\n`,
  );
  // A turn holds no processes; its commands appear below as slot entries.
  for (const turn of turns)
    process.stdout.write(
      `  ${turn.id} validation turn ${turn.state === "running" ? "held" : "waiting"}${ownerAlive(turn) ? "" : " (owner exited; released at the next admission)"}: ${stripVTControlCharacters(turn.label)}; session ${stripVTControlCharacters(turn.sessionId)}; pid ${turn.pid}; ${stripVTControlCharacters(turn.cwd)}\n`,
    );
  for (const entry of entries)
    process.stdout.write(
      `  ${entry.id} ${entry.state}${ownerAlive(entry) ? "" : entry.state === "running" ? ` (orphaned; after confirming its workload stopped: seshx queue recover ${entry.id} --confirmed-stopped)` : " (orphaned; inspect before recovery)"}: ${stripVTControlCharacters(entry.label)}; session ${stripVTControlCharacters(entry.sessionId)}; pid ${entry.pid}; ${stripVTControlCharacters(entry.cwd)}\n`,
    );
  // Bypassing commands hold no slot and need no recovery; a dead owner's
  // record is only pruned, by the next bypassing command.
  const bypasses = await queueBypasses(root);
  for (const bypass of bypasses)
    process.stdout.write(
      `  ${bypass.id} bypassed queue (${stripVTControlCharacters(bypass.reason)}; no slot used${ownerAlive(bypass) ? "" : "; owner exited"}): ${stripVTControlCharacters(bypass.label)}; session ${stripVTControlCharacters(bypass.sessionId)}; pid ${bypass.pid}; ${stripVTControlCharacters(bypass.cwd)}\n`,
    );
  if (!entries.length)
    process.stdout.write(
      bypasses.length || turns.length
        ? "  no queue slots in use\n"
        : "  idle\n",
    );
}
export async function queueCommand(args: string[]): Promise<void> {
  if (!args.length || (args.length === 1 && args[0] === "status"))
    return printBuildQueue();
  const root = queueRoot();
  if (
    args[0] === "configure" &&
    args.length === 3 &&
    args[1] === "--full-validations"
  ) {
    const value: FullValidationLimit =
      args[2] === "unlimited" ? "unlimited" : Number(args[2]);
    if (
      typeof value === "number" &&
      (!/^\d+$/.test(args[2]!) || value < 1 || value > 64)
    )
      throw new Error(
        "Invalid build queue setting: --full-validations takes 1–64 or unlimited.",
      );
    await gate(root, () =>
      atomicJson(join(root, "heavy.json"), { fullValidations: value }),
    );
    return printBuildQueue();
  }
  if (
    args[0] === "configure" &&
    args.length === 3 &&
    ["--concurrency", "--wait-seconds"].includes(args[1]!)
  ) {
    const value =
      ["auto", "unlimited"].includes(args[2]!) && args[1] === "--concurrency"
        ? (args[2] as "auto" | "unlimited")
        : Number(args[2]);
    if (
      typeof value === "number" &&
      (!Number.isSafeInteger(value) ||
        value < 1 ||
        value > (args[1] === "--concurrency" ? 64 : 86400))
    )
      throw new Error("Invalid build queue setting.");
    await gate(root, async () => {
      const settings = await queueSettings(root);
      if (args[1] === "--concurrency") settings.concurrency = value;
      else settings.waitSeconds = value as number;
      await atomicJson(join(root, "config.json"), settings);
    });
    return printBuildQueue();
  }
  if (
    args[0] === "recover" &&
    args.length === 3 &&
    args[2] === "--confirmed-stopped"
  ) {
    await gate(root, async () => {
      const entry = (await queueEntries(root)).find((e) => e.id === args[1]);
      if (!entry) throw new Error("Unknown build queue entry.");
      if (ownerAlive(entry))
        throw new Error(
          "Queue owner is live, remote, or ambiguous; refusing recovery.",
        );
      await unlink(entryPath(root, entry.id));
    });
    process.stdout.write(
      "Queue slot released after confirmation that its entire workload stopped. Validation results are unchanged; retry the interrupted lifecycle command.\n",
    );
    return;
  }
  throw new Error(
    "Usage: seshx queue [status | configure --concurrency <unlimited|auto|1-64> | configure --full-validations <unlimited|1-64> | configure --wait-seconds <1-86400> | recover <entry-id> --confirmed-stopped]",
  );
}
function code(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}
