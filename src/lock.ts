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
import { terminalStatuses } from "./coordinator.js";
import {
  inspectLeftoverMerge,
  saveAndAbortMerge,
  savedMergeLine,
  type SavedMerge,
} from "./stale-merge.js";
import { isNodeError, readSession, runtimePaths } from "./runtime.js";
import type { LockMetadata, Session } from "./types.js";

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
    const dead =
      !!owner && owner.hostname === hostname() && !isProcessAlive(owner.pid);
    const ownerSession = dead ? await describeLockOwner(owner.sessionId) : null;
    const ownerDescription = owner
      ? `${owner.sessionId}${ownerSession ? ` (${ownerSession.label})` : ""} (pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt})`
      : "unknown owner (metadata missing or invalid)";
    if (ownerDescription !== announcedOwner) {
      process.stdout.write(
        dead
          ? `Repository lock is owned by ${ownerDescription}, whose process is no longer running; checking whether it is stale...\n`
          : `Repository lock is owned by ${ownerDescription}; waiting...\n`,
      );
      announcedOwner = ownerDescription;
    }
    if (options.onWait) {
      const decision = await options.onWait(false);
      if (decision === "stop")
        throw new LockWaitStopped("Lock wait ended by its caller");
      if (decision === "hold") deadline = Date.now() + waitMs;
    }

    if (owner && dead && ownerSession) {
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
      const stale = `Stale lock for ${owner.sessionId} (${ownerSession.label}) has a dead PID ${owner.pid} on ${owner.hostname}`;
      // BYT-240: a finished or missing owner session never comes back to
      // release its lock. With nothing in the integration worktree, the lock
      // guards no work and is reclaimed; BYT-249: a clean merge it left is
      // saved and aborted first. Otherwise the exact recovery is named.
      if (ownerSession.finished && owner.sessionId !== sessionId) {
        process.stdout.write(
          (
            await reclaimFinishedOwnerLock(
              lockPath,
              owner,
              ownerSession,
              integrationWorktree,
            )
          ).join("\n") + "\n",
        );
        announcedOwner = "";
        continue;
      }
      if (owner.sessionId === sessionId && !options.staleMerge) {
        // BYT-511: this session's own integrate died mid-merge (a paused or
        // powered-off machine). Its record is still `ready`, so nothing was
        // handed to anyone: the merge is saved, aborted and redone.
        const own = await reclaimOwnInterruptedMergeLock(
          lockPath,
          owner,
          ownerSession,
          repositoryId,
          integrationWorktree,
        );
        if (own) {
          process.stdout.write(own.join("\n") + "\n");
          announcedOwner = "";
          continue;
        }
      }
      if (owner.sessionId === sessionId)
        throw new Error(
          `${stale}, but it was not removed: ${recovery.safe ? "its integration worktree is clean" : recovery.reason} in ${integrationWorktree}. Inspect ${integrationWorktree} and ${lockPath} manually.`,
        );
      const ticket = ownerSession.ticket
        ? `ticket ${ownerSession.ticket}`
        : "its ticket";
      throw new Error(
        `${stale}, but it was not removed: ${recovery.safe ? "its unfinished session may still need the lock" : `${recovery.reason} in ${integrationWorktree}`}.\n` +
          `Fix: Run seshx resume --session ${owner.sessionId} so the owning session reclaims its own lock, then retry. ` +
          `If ${ticket} was cancelled, run seshx abandon --session ${owner.sessionId} --cancelled --reason "${ticket} was cancelled" instead, then retry. ` +
          `Do not delete ${lockPath} or abort the merge by hand while that session is unfinished.`,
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
 * BYT-240, BYT-249: reclaims the lock of a dead owner whose session is
 * finished (or has no record). The caller has checked both. A clean
 * integration worktree just releases the lock. An unfinished merge there is
 * saved and aborted under the reclaim lock when nothing can be lost and no
 * unfinished session may resume it (stale-merge.ts); anything else throws
 * with the exact manual recovery. Returns the lines reporting what was done.
 */
export async function reclaimFinishedOwnerLock(
  lockPath: string,
  owner: LockMetadata,
  ownerSession: LockOwnerSession,
  integrationWorktree: string,
  /**
   * BYT-260: more cleanup that needs integrations kept out, run under the
   * reclaim lock after any leftover merge is saved and aborted and before the
   * dead lock is removed. Returns its report lines.
   */
  underLock?: () => Promise<string[]>,
): Promise<string[]> {
  const stale = `Stale lock for ${owner.sessionId} (${ownerSession.label}) has a dead PID ${owner.pid} on ${owner.hostname}`;
  const removed = `Removed stale lock ${lockPath} of ${owner.sessionId} (${ownerSession.label}; dead pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt})`;
  const recovery = await inspectStaleLock(integrationWorktree);
  const extra: string[] = [];
  if (recovery.safe) {
    await reclaimDeadLock(lockPath, owner, async () => {
      if (underLock) extra.push(...(await underLock()));
    });
    return [
      ...extra,
      `${removed}: ${recovery.reason === "clean" ? "its integration worktree is clean" : recovery.reason}.`,
    ];
  }
  const untouched =
    `Its session ${ownerSession.session ? `is ${ownerSession.session.status}` : "has no record"}, so resume cannot reclaim the lock; ` +
    `${ownerSession.session ? `its branch ${ownerSession.session.branch} and commits are untouched` : "no session work is recorded for it"}.\n`;
  if (!recovery.merge)
    throw new Error(
      `${stale}, but it was not removed: ${recovery.reason} in ${integrationWorktree}. ${untouched}` +
        `Fix: Run git -C "${integrationWorktree}" status, keep or discard what that session left there, then retry; the stale lock is removed automatically once the worktree is clean.`,
    );
  const merge = await inspectLeftoverMerge(integrationWorktree);
  if (merge.blockers.length)
    throw new Error(
      `${stale}, but it was not removed: an unfinished Git merge exists in ${integrationWorktree} and was kept, because ${merge.blockers.join("; ")}. ${untouched}` +
        `Fix: Run git -C "${integrationWorktree}" merge --abort (it discards only that unfinished integration merge), then retry; the stale lock is then removed automatically.`,
    );
  let saved: SavedMerge | undefined;
  await reclaimDeadLock(lockPath, owner, async () => {
    saved = await saveAndAbortMerge(integrationWorktree, merge, {
      sessionId: owner.sessionId,
      pid: owner.pid,
      lockPath,
    });
    if (underLock) extra.push(...(await underLock()));
  });
  return [
    savedMergeLine(integrationWorktree, saved!),
    ...extra,
    `${removed}: it left that merge behind and never comes back to finish it.`,
  ];
}

/**
 * BYT-511: reclaims this session's own dead lock when its integrate run died
 * mid-merge. Applies only when the session record is still `ready` (the run
 * never recorded a conflict or handed anything off) and its integration
 * worktree holds an unfinished merge of exactly its ready commit. A merge with
 * nothing that aborting could lose is saved (stale-merge.ts) and aborted under
 * the reclaim lock, so integrate redoes it from the ready commit. Returns the
 * report lines; undefined when this case does not apply. Throws, keeping the
 * lock and merge, when the merge is not provably the session's own and safe.
 */
async function reclaimOwnInterruptedMergeLock(
  lockPath: string,
  owner: LockMetadata,
  ownerSession: LockOwnerSession,
  repositoryId: string,
  integrationWorktree: string,
): Promise<string[] | undefined> {
  const session = ownerSession.session;
  if (
    !session ||
    session.id !== owner.sessionId ||
    session.status !== "ready" ||
    session.awaitingConflictResolution
  )
    return undefined;
  const worktree = session.integrationWorktreePath ?? integrationWorktree;
  const recovery = await inspectStaleLock(worktree);
  if (!recovery.merge) return undefined;
  const merge = await inspectLeftoverMerge(worktree, session.id);
  const blockers = [...merge.blockers];
  if (session.repositoryId !== repositoryId)
    blockers.push(
      `the session belongs to repository ${session.repositoryId}, not ${repositoryId}`,
    );
  if (
    !session.readyCommit ||
    merge.mergeHeads.length !== 1 ||
    merge.mergeHeads[0] !== session.readyCommit
  )
    blockers.push(
      `MERGE_HEAD is ${merge.mergeHeads.join(", ") || "empty"}, not the session's ready commit ${session.readyCommit ?? "(none recorded)"}`,
    );
  if (
    session.integrationWorktreeDetached &&
    session.conflictIntegrationHead &&
    session.conflictIntegrationHead !== merge.head
  )
    blockers.push(
      `HEAD is ${merge.head}, not the recorded integration start ${session.conflictIntegrationHead}`,
    );
  const stale = `Stale lock for ${owner.sessionId} (${ownerSession.label}) has a dead PID ${owner.pid} on ${owner.hostname}`;
  if (blockers.length)
    throw new Error(
      `${stale}, but it was not removed: an unfinished Git merge exists in ${worktree} and was kept, because ${blockers.join("; ")}. ` +
        `Inspect ${worktree} and ${lockPath} manually.`,
    );
  let saved: SavedMerge | undefined;
  await reclaimDeadLock(lockPath, owner, async () => {
    saved = await saveAndAbortMerge(worktree, merge, {
      sessionId: owner.sessionId,
      pid: owner.pid,
      lockPath,
    });
  });
  return [
    savedMergeLine(worktree, saved!),
    `Removed stale lock ${lockPath} of ${owner.sessionId} (${ownerSession.label}; dead pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt}): its own integration stopped mid-merge, so the merge is redone from ready commit ${session.readyCommit}.`,
  ];
}

/**
 * BYT-260: why `reclaimFinishedOwnerLock` would keep the dead lock of
 * `closingSessionId` once that session is closed, with one safe fix; undefined
 * when the lock would be released. Checked before the session is closed, so a
 * cancelled session is refused instead of closed with its lock kept.
 */
export async function finishedOwnerLockBlocker(
  integrationWorktree: string,
  closingSessionId: string,
): Promise<{ reason: string; fix: string } | undefined> {
  const recovery = await inspectStaleLock(integrationWorktree);
  if (recovery.safe) return undefined;
  if (!recovery.merge)
    return {
      reason: `the shared integration worktree ${integrationWorktree} is dirty, so its repository lock could not be released`,
      fix: `Run git -C "${integrationWorktree}" status, keep or discard what is left there, then rerun this command.`,
    };
  const merge = await inspectLeftoverMerge(
    integrationWorktree,
    closingSessionId,
  );
  if (!merge.blockers.length) return undefined;
  return {
    reason: `the shared integration worktree ${integrationWorktree} holds an unfinished Git merge that cannot be saved and aborted automatically, because ${merge.blockers.join("; ")}`,
    fix: merge.blockers.some((blocker) =>
      blocker.includes("unfinished session"),
    )
      ? "Finish or resume the unfinished session named above first, then rerun this command."
      : `Run git -C "${integrationWorktree}" merge --abort (it discards only that unfinished integration merge), then rerun this command.`,
  };
}

/**
 * Removes a dead owner's file lock. A separate exclusive reclaim lock keeps
 * two reclaimers from both deleting: under it the record is re-read and must
 * still be the same dead owner, and only reclaimers remove another's lock.
 * `beforeUnlink` runs under the reclaim lock once the owner is verified,
 * while its lock still keeps every integration out.
 */
async function reclaimDeadLock(
  lockPath: string,
  owner: LockMetadata,
  beforeUnlink?: () => Promise<void>,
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
      await beforeUnlink?.();
      await unlink(lockPath);
    },
    () => releaseFileLock(reclaim),
  );
}

export interface LockOwnerSession {
  /** The owner's session record; absent when none is stored. */
  session?: Session;
  /** The ticket its summary starts with (`BYT-218: ...`), when it names one. */
  ticket: string | null;
  /** Finished (succeeded, no changes, abandoned) or without a record: it never releases the lock itself. */
  finished: boolean;
  /** "ticket BYT-218, session abandoned", for messages. */
  label: string;
}

export const TICKET = /^\s*\[?([A-Z][A-Z0-9]{0,15}-\d{1,9})\b/;

/** BYT-240: the session behind a dead lock owner, named in stale lock messages. */
export async function describeLockOwner(
  sessionId: string,
): Promise<LockOwnerSession> {
  const session = /^[\w.-]{1,128}$/.test(sessionId)
    ? await readSession(sessionId).catch(() => undefined)
    : undefined;
  const ticket = session
    ? (TICKET.exec(session.taskSummary ?? "")?.[1] ?? null)
    : null;
  const state = session ? `session ${session.status}` : "no session record";
  return {
    ...(session ? { session } : {}),
    ticket,
    finished: !session || terminalStatuses.includes(session.status),
    label: ticket ? `ticket ${ticket}, ${state}` : state,
  };
}

/** Whether a local PID runs. Windows and POSIX both report ESRCH for a gone process; EPERM means it runs as another user. */
export function isProcessAlive(pid: number): boolean {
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
