import { spawn } from "node:child_process";
import {
  acquireBuildSlot,
  registerQueueBypass,
  releaseBuildSlot,
  releaseQueueBypass,
} from "./build-queue.js";
import { withCleanup } from "./file-lock.js";
import { spawnFailure } from "./execution-error.js";
import { spawnTarget } from "./executable.js";
import { recordSubprocess } from "./performance.js";
import { processSnapshot, withCommandLines } from "./process-tree.js";
import { planProgressStep, type StepHandle } from "./progress.js";
import { redactSecrets } from "./redaction.js";
import type { CommandResult } from "./types.js";

// One handler per process even for large parallel groups. The abort stays sticky
// until all siblings finish, so cancellation cannot turn into a transient retry.
let cancellation:
  | { controller: AbortController; users: number; handler: () => void }
  | undefined;
function cancellationScope(): { signal: AbortSignal; dispose: () => void } {
  if (!cancellation) {
    const controller = new AbortController();
    const handler = () => controller.abort(new Error("Build queue cancelled"));
    cancellation = { controller, users: 0, handler };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  }
  const scope = cancellation;
  scope.users++;
  return {
    signal: scope.controller.signal,
    dispose: () => {
      if (--scope.users === 0) {
        process.removeListener("SIGINT", scope.handler);
        process.removeListener("SIGTERM", scope.handler);
        cancellation = undefined;
      }
    },
  };
}
export async function withQueueCancellation<T>(
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const scope = cancellationScope();
  try {
    const value = await action(scope.signal);
    scope.signal.throwIfAborted();
    return value;
  } catch (error) {
    if (scope.signal.aborted && !(error instanceof QueueOwnershipUncertain))
      throw new QueueCancellation(
        "Build queue cancelled; no successful result recorded.",
        { cause: error },
      );
    throw error;
  } finally {
    scope.dispose();
  }
}

export class QueueCancellation extends Error {}
export class QueueOwnershipUncertain extends Error {}

/**
 * Run a command in a build queue slot. With `bypass` (the reason, from an
 * explicit bypassBuildQueue opt-in) it starts at once without waiting for or
 * holding a slot; it is recorded only so queue status can show it.
 */
export async function runQueued(
  command: string,
  args: string[],
  cwd: string,
  label: string,
  sessionId = `process-${process.pid}`,
  bypass?: string,
  /** Progress step for this command; one is created when omitted. */
  step?: StepHandle,
): Promise<CommandResult> {
  const scope = cancellationScope();
  const progress = step ?? planProgressStep(label, [command, ...args], cwd);
  try {
    if (bypass !== undefined) {
      const record = await registerQueueBypass(cwd, label, sessionId, bypass);
      process.stdout.write(
        `Build queue bypassed (${bypass}; no slot used): ${label} [${sessionId}]\n`,
      );
      const result = await withCleanup(
        () => execute(command, args, cwd, scope.signal, false, progress),
        () => releaseQueueBypass(record),
        "Build queue bypass cleanup",
      );
      scope.signal.throwIfAborted();
      progress?.finish(result.code);
      return result;
    }
    progress?.waiting("build queue slot");
    const lease = await acquireBuildSlot(cwd, label, sessionId, scope.signal);
    let uncertain = false;
    const result = await withCleanup(
      async () => {
        try {
          return await execute(
            command,
            args,
            cwd,
            scope.signal,
            true,
            progress,
          );
        } catch (error) {
          uncertain = error instanceof QueueOwnershipUncertain;
          throw error;
        }
      },
      async () => {
        if (uncertain)
          process.stderr.write(
            `Build queue slot retained: ${lease.entry.id}. Inspect the workload; only after all descendants stopped, run seshx queue recover ${lease.entry.id} --confirmed-stopped.\n`,
          );
        else await releaseBuildSlot(lease);
      },
      "Build queue cleanup",
    );
    scope.signal.throwIfAborted();
    progress?.finish(result.code);
    return result;
  } catch (error) {
    progress?.fail(error);
    if (scope.signal.aborted && !(error instanceof QueueOwnershipUncertain))
      throw new QueueCancellation(
        "Build queue cancelled; no successful result recorded.",
        { cause: error },
      );
    throw error;
  } finally {
    scope.dispose();
  }
}
function execute(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  slotHeld = true,
  progress?: StepHandle,
): Promise<CommandResult> {
  signal.throwIfAborted();
  const started = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    const target = spawnTarget(command, args, { cwd });
    const child = spawn(target.command, target.args, {
      cwd,
      env: process.env,
      // No console window flashes when a GUI harness runs seshx on Windows.
      windowsHide: true,
      ...(target.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    progress?.running(child.pid);
    let stdout = "";
    let stderr = "";
    let spawnError: Error | undefined;
    let termination: Promise<void> | undefined;
    const cancel = () => {
      if (!termination && child.pid) {
        termination = terminateTree(child.pid);
        // Attach a rejection handler immediately; close may arrive much later.
        void termination.catch(() => undefined);
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
      progress?.output(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
      progress?.output(text);
    });
    child.once("error", (error) => {
      spawnError = spawnFailure(command, cwd, error);
    });
    child.once("close", async (code, killedBy) => {
      signal.removeEventListener("abort", cancel);
      recordSubprocess(Number(process.hrtime.bigint() - started) / 1e6);
      try {
        if (termination) await termination;
        // A command must wait for its own children. Do not silently release
        // capacity if a POSIX command backgrounded work or cancellation failed.
        if (child.pid && process.platform !== "win32" && !termination) {
          // Kept in the command's output, so validation evidence names them.
          const stopped = await settleLeftovers(child.pid, slotHeld);
          if (stopped) {
            stderr += stopped;
            process.stderr.write(stopped);
            progress?.output(stopped);
          }
        }
        if (child.pid && process.platform !== "win32" && groupAlive(child.pid))
          throw new QueueOwnershipUncertain(
            `Command process group ${child.pid} still exists after exit; ${slotHeld ? "queue slot retained" : "it ran without a queue slot, so inspect and stop it directly"}.${await stillRunning(child.pid)}`,
          );
        if (signal.aborted)
          throw new QueueCancellation("Build queue cancelled");
        if (spawnError) throw spawnError;
        resolve({
          code: code ?? 1,
          ...(killedBy ? { signal: killedBy } : {}),
          stdout,
          stderr,
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}
/** How long a finished command's process group may take to empty (BYT-414). */
let leftoverGraceMs = 10_000;
/** Shortens the grace period, for tests. */
export function setLeftoverGrace(ms: number): void {
  leftoverGraceMs = ms;
}
/**
 * BYT-414: processes still exiting (test workers, a server a test stopped)
 * get a grace period. A group still alive after it is this command's own: its
 * processes are named in the output, then stopped, so the command's own exit
 * code decides the result. Only a group that cannot be stopped keeps the slot.
 */
async function settleLeftovers(
  group: number,
  slotHeld: boolean,
): Promise<string | undefined> {
  for (
    const deadline = Date.now() + leftoverGraceMs;
    groupAlive(group) && Date.now() < deadline;
  )
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (!groupAlive(group)) return undefined;
  const left = await stillRunning(group);
  try {
    await terminateTree(group);
  } catch {
    // The caller reports the group and keeps the slot.
    return undefined;
  }
  return `Command process group ${group} still had processes ${leftoverGraceMs / 1000}s after the command exited; stopped them${slotHeld ? " and released the queue slot" : ""}.${left} Make the command wait for or stop its own children.\n`;
}
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
/** Names what is left of a process group, so its source can be found after it ends. */
async function stillRunning(group: number): Promise<string> {
  try {
    const left = (await processSnapshot()).filter(
      (entry) => entry.pgid === group,
    );
    if (left.length === 0) return "";
    const named = (await withCommandLines(left.slice(0, 5))).map(
      (entry) =>
        `${entry.pid} (${redactSecrets(entry.commandLine ?? entry.name).slice(0, 200)})`,
    );
    const more = left.length - named.length;
    return ` Still running: ${named.join(", ")}${more ? ` and ${more} more` : ""}.`;
  } catch {
    // The process table can't be read: the group ID above still identifies it.
    return "";
  }
}
async function terminateTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    // Invoke only for our currently owned child, never for a recovered/stale PID.
    await new Promise<void>((resolve, reject) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", (error) =>
        reject(
          new QueueOwnershipUncertain(
            "Could not stop Windows process tree; preserve queue ownership.",
            { cause: error },
          ),
        ),
      );
      killer.once("close", (code) =>
        code === 0
          ? resolve()
          : reject(
              new QueueOwnershipUncertain(
                `taskkill failed (${code}); preserve queue ownership.`,
              ),
            ),
      );
    });
    return;
  }
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(-pid, sig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw new QueueOwnershipUncertain(
        "Could not stop process group; preserve queue ownership.",
        { cause: error },
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, sig === "SIGTERM" ? 1000 : 100),
    );
    if (!groupAlive(pid)) return;
  }
  // Zombies and inaccessible groups are deliberately not treated as proof of
  // completion. Recovery requires inspection, never killing a recorded PID.
  throw new QueueOwnershipUncertain(
    `Process group ${pid} remains after cancellation.`,
  );
}
