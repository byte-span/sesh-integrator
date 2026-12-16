import {
  tryFileLock,
  releaseFileLock,
  withCleanup,
  type FileLock,
} from "./file-lock.js";
import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  git,
  hasMergeInProgress,
  inspectGit,
  isClean,
  unmergedFiles,
} from "./git.js";
import { run } from "./process.js";
import { isNodeError, runtimePaths } from "./runtime.js";
import type { LockMetadata } from "./types.js";

export interface LockHandle {
  path: string;
  metadata: LockMetadata;
  file: FileLock;
}

/**
 * Polled while another process holds the lock. `hold` keeps waiting past the
 * deadline (for example while a batch leader integrates this session), and
 * `stop` ends the wait with LockWaitStopped. `expired` is true once the
 * deadline has passed; the deadline restarts after every `hold`.
 */
export type LockWaitDecision = "wait" | "hold" | "stop";

/**
 * The unfinished merge a resuming session expects in its own recovery
 * worktree: HEAD is `head` and MERGE_HEAD is `mergeHead`. When this session's
 * lock was left by a dead process over exactly that merge, with nothing
 * unresolved or unexpected, the lock is reclaimed and resume finishes the merge.
 */
export interface StaleMergeExpectation {
  worktree: string;
  head: string;
  mergeHead: string;
}

export interface LockWaitOptions {
  onWait?: (expired: boolean) => Promise<LockWaitDecision>;
  staleMerge?: StaleMergeExpectation;
}

/** The onWait callback ended the wait; the lock was not acquired. */
export class LockWaitStopped extends Error {}

export async function acquireRepoLock(
  repositoryId: string,
  sessionId: string,
  waitSeconds: number,
  integrationWorktree: string,
  rejectExisting = false,
  operation = "change repository enablement",
  options: LockWaitOptions = {},
): Promise<LockHandle> {
  const lockPath = join(runtimePaths().locks, `${repositoryId}.lock`);
  const waitMs = Math.max(0, waitSeconds) * 1000;
  let deadline = Date.now() + waitMs;
  let announcedOwner = "";

  for (;;) {
    const acquiredAt = new Date().toISOString();
    const metadata: LockMetadata = {
      pid: process.pid,
      hostname: hostname(),
      sessionId,
      acquiredAt,
      startedAt: acquiredAt,
    };
    const file = await tryFileLock(lockPath, { ...metadata });
    if (file) return { path: lockPath, metadata, file };

    if (rejectExisting) {
      throw new Error(
        `Cannot ${operation} while its integration lock exists: ${lockPath}. Retry after integration finishes; inspect stale or unknown locks manually.`,
      );
    }
    const owner = await readLockMetadata(lockPath);
    const ownerDescription = owner
      ? `${owner.sessionId} (pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt})`
      : "unknown owner (metadata missing or invalid)";
    if (ownerDescription !== announcedOwner) {
      process.stdout.write(
        `Repository lock is owned by ${ownerDescription}; waiting...\n`,
      );
      announcedOwner = ownerDescription;
    }
    if (options.onWait) {
      const decision = await options.onWait(false);
      if (decision === "stop")
        throw new LockWaitStopped("Lock wait ended by its caller");
      if (decision === "hold") deadline = Date.now() + waitMs;
    }

    if (owner && owner.hostname === hostname() && !isProcessAlive(owner.pid)) {
      // The owner may have released the lock and exited after its record was
      // read: only a record still in place belongs to a dead owner.
      const current = await readLockMetadata(lockPath);
      if (
        current?.pid !== owner.pid ||
        current.sessionId !== owner.sessionId ||
        current.acquiredAt !== owner.acquiredAt
      )
        continue;
      const recovery = await inspectStaleLock(integrationWorktree);
      if (recovery.merge && options.staleMerge) {
        const mismatch =
          owner.sessionId !== sessionId
            ? [
                `the lock belongs to ${owner.sessionId}, not the resuming session ${sessionId}`,
              ]
            : await staleMergeMismatches(
                integrationWorktree,
                options.staleMerge,
              );
        if (mismatch.length)
          throw new Error(
            `Stale lock for ${owner.sessionId} has a dead PID, but it was not removed: the unfinished merge in ${integrationWorktree} does not match the session's recorded recovery (${mismatch.join("; ")}). ` +
              `Inspect ${integrationWorktree} and ${lockPath} manually.`,
          );
        await reclaimDeadLock(lockPath, owner);
        process.stdout.write(
          `Removed stale lock ${lockPath} of ${owner.sessionId} (dead pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt}): its recovery worktree ${integrationWorktree} holds a clean unfinished merge of ${options.staleMerge.mergeHead} into ${options.staleMerge.head}, which resume now finishes.\n`,
        );
        announcedOwner = "";
        continue;
      }
      if (!recovery.safe) {
        throw new Error(
          `Stale lock for ${owner.sessionId} has a dead PID, but it was not removed: ${recovery.reason} in ${integrationWorktree}. ` +
            (owner.sessionId === sessionId
              ? `Inspect ${integrationWorktree} and ${lockPath} manually.`
              : `Run seshx resume --session ${owner.sessionId} so the owning session reclaims its own lock, then retry; do not delete ${lockPath} or abort the merge by hand.`),
        );
      }
      throw new Error(
        `Stale lock for ${owner.sessionId} has a dead PID and a clean integration worktree, but was not removed automatically: ${lockPath}. Inspect the lock and preserved session before removing it manually; concurrent stale-lock reclamation is unsafe.`,
      );
    }

    if (Date.now() >= deadline && options.onWait) {
      const decision = await options.onWait(true);
      if (decision === "stop")
        throw new LockWaitStopped("Lock wait ended by its caller");
      if (decision === "hold") deadline = Date.now() + waitMs;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for repository lock ${lockPath}; owner: ${ownerDescription}`,
      );
    }
    await delay(Math.min(500, Math.max(25, deadline - Date.now())));
  }
}

export async function releaseRepoLock(handle: LockHandle): Promise<void> {
  const current = await readLockMetadata(handle.path);
  if (
    !current ||
    current.pid !== process.pid ||
    current.sessionId !== handle.metadata.sessionId
  ) {
    throw new Error(
      `Refusing to release lock no longer owned by this process: ${handle.path}`,
    );
  }
  await releaseFileLock(handle.file);
}

export async function readLockMetadata(
  lockPath: string,
): Promise<LockMetadata | null> {
  try {
    const entry = await lstat(lockPath);
    if (!entry.isFile() && !entry.isDirectory()) return null;
    const owner: unknown = JSON.parse(
      await readFile(
        entry.isDirectory() ? join(lockPath, "owner.json") : lockPath,
        "utf8",
      ),
    );
    if (!owner || typeof owner !== "object") return null;
    const record = owner as Partial<LockMetadata>;
    return Number.isSafeInteger(record.pid) &&
      (record.pid ?? 0) > 0 &&
      typeof record.hostname === "string" &&
      typeof record.sessionId === "string" &&
      typeof record.acquiredAt === "string" &&
      typeof record.startedAt === "string"
      ? (record as LockMetadata)
      : null;
  } catch {
    return null;
  }
}

async function inspectStaleLock(
  worktree: string,
): Promise<{ safe: boolean; reason: string; merge?: boolean }> {
  try {
    await inspectGit(worktree);
    if (await hasMergeInProgress(worktree))
      return {
        safe: false,
        reason: "an unfinished Git merge exists",
        merge: true,
      };
    if (!(await isClean(worktree)))
      return { safe: false, reason: "the integration worktree is dirty" };
    return { safe: true, reason: "clean" };
  } catch {
    return { safe: true, reason: "integration worktree does not exist yet" };
  }
}

/** Every way the unfinished merge differs from the recorded one; empty if it matches. */
async function staleMergeMismatches(
  worktree: string,
  expected: StaleMergeExpectation,
): Promise<string[]> {
  const mismatches: string[] = [];
  const [actual, recorded] = await Promise.all([
    inspectGit(worktree).then((context) => context.worktreePath),
    realpath(expected.worktree).catch(() => resolve(expected.worktree)),
  ]);
  if (actual !== recorded)
    return [
      `it is not the session's recorded recovery worktree ${expected.worktree}`,
    ];
  const head = await git(["rev-parse", "HEAD"], worktree);
  if (head !== expected.head)
    mismatches.push(`HEAD is ${head}, expected ${expected.head}`);
  const mergeHeads = (
    await readFile(
      await git(["rev-parse", "--git-path", "MERGE_HEAD"], worktree).then(
        (path) => resolve(worktree, path),
      ),
      "utf8",
    )
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (mergeHeads.length !== 1 || mergeHeads[0] !== expected.mergeHead)
    mismatches.push(
      `MERGE_HEAD is ${mergeHeads.join(", ") || "empty"}, expected ${expected.mergeHead}`,
    );
  const unresolved = await unmergedFiles(worktree);
  if (unresolved.length)
    mismatches.push(`unresolved files: ${unresolved.join(", ")}`);
  // `git()` trims output, which would eat a leading status column.
  const status = await run(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=normal"],
    { cwd: worktree },
  );
  if (status.code !== 0)
    return [...mismatches, `git status failed: ${status.stderr.trim()}`];
  const unexpected = status.stdout
    .split("\n")
    .filter(
      (line) =>
        line.length > 3 &&
        !unresolved.includes(line.slice(3)) &&
        (line.startsWith("??") || line[1] !== " "),
    )
    .map((line) => line.slice(3));
  if (unexpected.length)
    mismatches.push(`unstaged or untracked changes: ${unexpected.join(", ")}`);
  const markers = await run("git", ["diff", "--cached", "--check"], {
    cwd: worktree,
  });
  if ((markers.stdout + markers.stderr).includes("leftover conflict marker"))
    mismatches.push("staged files contain conflict markers");
  return mismatches;
}

/**
 * Removes a dead owner's file lock. A separate exclusive reclaim lock keeps
 * two reclaimers from both deleting: under it the record is re-read and must
 * still be the same dead owner, and only reclaimers remove another's lock.
 */
async function reclaimDeadLock(
  lockPath: string,
  owner: LockMetadata,
): Promise<void> {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaim = await tryFileLock(reclaimPath, {
    reclaiming: lockPath,
    staleSessionId: owner.sessionId,
  });
  if (!reclaim)
    throw new Error(
      `Stale lock for ${owner.sessionId} has a dead PID, but another process is reclaiming it (${reclaimPath} exists). Retry; if no resume is running, inspect and remove ${reclaimPath} manually.`,
    );
  await withCleanup(
    async () => {
      const entry = await lstat(lockPath);
      const current = await readLockMetadata(lockPath);
      if (
        !entry.isFile() ||
        current?.pid !== owner.pid ||
        current.hostname !== owner.hostname ||
        current.sessionId !== owner.sessionId ||
        current.acquiredAt !== owner.acquiredAt ||
        isProcessAlive(current.pid)
      )
        throw new Error(
          `Stale lock ${lockPath} changed or is not a dead owner's file lock; it was not removed. Inspect it manually.`,
        );
      await unlink(lockPath);
    },
    () => releaseFileLock(reclaim),
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
