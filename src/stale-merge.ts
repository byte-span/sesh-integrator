import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { terminalStatuses } from "./coordinator.js";
import { git, unmergedFiles } from "./git.js";
import { run } from "./process.js";
import { readSessions, runtimePaths } from "./runtime.js";

/**
 * BYT-249: an unfinished merge a dead, finished lock owner left in the shared
 * integration worktree. Nobody comes back to finish it, and it blocks every
 * later integration and `begin --sync-target`. When nothing in it can be lost
 * by aborting (no unresolved files, no unstaged or untracked changes) and no
 * unfinished session can resume it, the staged result is saved (a backup ref
 * to the staged tree, plus the staged diff and a record in the runtime's
 * `stale-merges/` folder) and the merge is aborted.
 */

export interface LeftoverMerge {
  head: string;
  mergeHeads: string[];
  /** Why the merge must be left alone; empty when it may be saved and aborted. */
  blockers: string[];
}

export interface SavedMerge {
  /** Folder holding `merge.json` and `staged.diff`. */
  directory: string;
  /** Ref pointing at the staged tree, in the repository's refs. */
  ref: string;
  tree: string;
  head: string;
  mergeHeads: string[];
  stagedFiles: number;
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [left, right].map((path) => realpath(path).catch(() => resolve(path))),
  );
  return process.platform === "win32"
    ? a!.toLowerCase() === b!.toLowerCase()
    : a === b;
}

async function mergeHeadsOf(worktree: string): Promise<string[]> {
  const path = resolve(
    worktree,
    await git(["rev-parse", "--git-path", "MERGE_HEAD"], worktree),
  );
  return (await readFile(path, "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * The unfinished merge in `worktree` and whatever forbids aborting it.
 * `closingSessionId` (BYT-260) is a session about to be closed as cancelled:
 * it never resumes the merge, so it does not count as a session that may.
 */
export async function inspectLeftoverMerge(
  worktree: string,
  closingSessionId?: string,
): Promise<LeftoverMerge> {
  const head = await git(["rev-parse", "HEAD"], worktree);
  const mergeHeads = await mergeHeadsOf(worktree);
  const blockers: string[] = [];
  if (!mergeHeads.length) blockers.push("MERGE_HEAD is empty");
  const unresolved = await unmergedFiles(worktree);
  if (unresolved.length)
    blockers.push(
      `it has unresolved files (${unresolved.slice(0, 5).join(", ")})`,
    );
  // `git()` trims output, which would eat a leading status column.
  const status = await run(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=normal"],
    { cwd: worktree },
  );
  if (status.code !== 0)
    blockers.push(`git status failed: ${status.stderr.trim()}`);
  else {
    const unstaged = status.stdout
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.length > 3 &&
          !unresolved.includes(line.slice(3)) &&
          (line.startsWith("??") || line[1] !== " "),
      )
      .map((line) => line.slice(3));
    if (unstaged.length)
      blockers.push(
        `it has unstaged or untracked changes (${unstaged.slice(0, 5).join(", ")}) that aborting could lose`,
      );
  }
  // A session that may still finish this very merge here keeps it.
  let sessions: Awaited<ReturnType<typeof readSessions>>;
  try {
    sessions = await readSessions(true);
  } catch (error) {
    blockers.push(
      `the session records could not be read to rule out a session resuming it (${error instanceof Error ? error.message : String(error)})`,
    );
    sessions = [];
  }
  for (const session of sessions) {
    if (terminalStatuses.includes(session.status)) continue;
    if (session.id === closingSessionId) continue;
    if (!session.readyCommit || !mergeHeads.includes(session.readyCommit))
      continue;
    if (
      session.integrationWorktreePath &&
      !(await samePath(session.integrationWorktreePath, worktree))
    )
      continue;
    blockers.push(
      `MERGE_HEAD ${session.readyCommit} is the ready commit of unfinished session ${session.id} (${session.status}), which may resume it`,
    );
  }
  return { head, mergeHeads, blockers };
}

/**
 * BYT-511: a merge a dead run of `session` itself left in its integration
 * worktree. Integrate redoes that merge from the ready commit, so the leftover
 * may be saved and aborted when it is exactly that merge (MERGE_HEAD is the
 * session's ready commit and nothing else), the session is ready to integrate,
 * and nothing in it can be lost by aborting.
 */
export async function inspectOwnLeftoverMerge(
  worktree: string,
  session: { id: string; status: string; readyCommit?: string | null },
): Promise<LeftoverMerge> {
  const merge = await inspectLeftoverMerge(worktree, session.id);
  if (
    !session.readyCommit ||
    merge.mergeHeads.length !== 1 ||
    merge.mergeHeads[0] !== session.readyCommit
  )
    merge.blockers.push(
      `MERGE_HEAD is ${merge.mergeHeads.join(", ") || "empty"}, not the ready commit ${session.readyCommit ?? "(none recorded)"} of ${session.id}`,
    );
  if (session.status !== "ready")
    merge.blockers.push(
      `${session.id} is ${session.status}, not ready to integrate again`,
    );
  return merge;
}

const safeName = (text: string) => text.replace(/[^A-Za-z0-9_-]+/g, "-");

/**
 * Saves the staged merge result and aborts the merge. The backup name has no
 * characters Windows paths or Git refs refuse. Throws, changing nothing in
 * the worktree, when saving fails.
 */
export async function saveAndAbortMerge(
  worktree: string,
  merge: LeftoverMerge,
  owner: { sessionId: string; pid: number; lockPath: string },
): Promise<SavedMerge> {
  const savedAt = new Date().toISOString();
  const name = `${safeName(savedAt)}-${safeName(owner.sessionId)}`;
  const directory = join(runtimePaths().root, "stale-merges", name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const diff = await run("git", ["diff", "--cached", "--binary", "HEAD"], {
    cwd: worktree,
  });
  if (diff.code !== 0)
    throw new Error(`could not save the staged diff: ${diff.stderr.trim()}`);
  await writeFile(join(directory, "staged.diff"), diff.stdout, { mode: 0o600 });
  const files = await git(
    ["diff", "--cached", "--name-only", "HEAD"],
    worktree,
  );
  const stagedFiles = files ? files.split("\n").filter(Boolean).length : 0;
  const tree = await git(["write-tree"], worktree);
  const ref = `refs/sesh-integrator/stale-merges/${name}`;
  await git(["update-ref", ref, tree], worktree);
  const saved: SavedMerge = {
    directory,
    ref,
    tree,
    head: merge.head,
    mergeHeads: merge.mergeHeads,
    stagedFiles,
  };
  await writeFile(
    join(directory, "merge.json"),
    JSON.stringify(
      {
        version: 1,
        savedAt,
        worktree,
        lock: owner.lockPath,
        ownerSessionId: owner.sessionId,
        ownerPid: owner.pid,
        ...saved,
        inspect: `git -C "${worktree}" diff ${merge.head} ${tree}`,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  await git(["merge", "--abort"], worktree);
  return saved;
}

/** One line for the run output: what was removed and where its backup is. */
export function savedMergeLine(worktree: string, saved: SavedMerge): string {
  return `Aborted the unfinished merge of ${saved.mergeHeads.join(", ")} into ${saved.head} in ${worktree} (${saved.stagedFiles} staged file(s)); its staged result is saved as ${saved.ref} and in ${saved.directory}.`;
}
