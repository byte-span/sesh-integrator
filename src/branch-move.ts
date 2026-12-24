import {
  hasMergeInProgress,
  inspectGit,
  isTargetClean,
  listWorktrees,
} from "./git.js";
import { run } from "./process.js";

/**
 * Where a local branch is checked out, for moving it without touching work:
 * `holder` is the one worktree that has it checked out (null when none), or
 * `blocked` says why it cannot move (several holders, or a holder that is
 * dirty, mid-operation or not at `expected`).
 */
export async function branchHolder(
  repositoryPath: string,
  branch: string,
  expected: string,
): Promise<{ holder: string | null } | { blocked: string }> {
  const ref = `refs/heads/${branch}`;
  const holders = (await listWorktrees(repositoryPath)).filter(
    (worktree) => worktree.branch === ref,
  );
  if (holders.length > 1)
    return {
      blocked: `${branch} is checked out in several worktrees (${holders.map((item) => item.path).join(", ")})`,
    };
  const holder = holders[0];
  if (!holder) return { holder: null };
  try {
    const context = await inspectGit(holder.path);
    if (
      context.branch === branch &&
      context.head === expected &&
      !(await hasMergeInProgress(holder.path)) &&
      (await isTargetClean(holder.path))
    )
      return { holder: holder.path };
  } catch {
    // An unreadable worktree is treated like a dirty one.
  }
  return {
    blocked: `${branch} is checked out in ${holder.path}, which has uncommitted changes or an unfinished operation`,
  };
}

/**
 * Moves local `branch` from `from` to `to` atomically against its old value
 * (`update-ref <ref> <to> <from>`). When a clean worktree has it checked out,
 * that worktree is detached at `from` first and the branch is checked back
 * out at `to` afterwards, so its index and files follow the ref. A dirty or
 * busy checkout is refused before anything changes. Never resets or forces.
 */
export async function moveBranch(
  repositoryPath: string,
  branch: string,
  from: string,
  to: string,
): Promise<{ moved: true; checkout: string | null } | { blocked: string }> {
  const ref = `refs/heads/${branch}`;
  const found = await branchHolder(repositoryPath, branch, from);
  if ("blocked" in found) return found;
  const holder = found.holder;
  if (holder) {
    const detached = await run("git", ["checkout", "--quiet", "--detach"], {
      cwd: holder,
    });
    if (detached.code !== 0)
      return {
        blocked: `could not detach ${holder} before moving ${branch}: ${(detached.stderr || detached.stdout).trim()}`,
      };
  }
  const moved = await run("git", ["update-ref", ref, to, from], {
    cwd: repositoryPath,
  });
  if (moved.code !== 0) {
    // The ref did not move: give the checkout its branch back as it was.
    if (holder)
      await run("git", ["checkout", "--quiet", branch], { cwd: holder });
    return {
      blocked: `could not move ${branch} from ${from} to ${to}: ${(moved.stderr || moved.stdout).trim()}`,
    };
  }
  if (holder) {
    const back = await run("git", ["checkout", "--quiet", branch], {
      cwd: holder,
    });
    if (back.code !== 0)
      throw new Error(
        `${branch} moved from ${from} to ${to}, but ${holder} could not check it back out and stays detached at ${from}: ${(back.stderr || back.stdout).trim()}. Run git checkout ${branch} in ${holder}; nothing was lost.`,
      );
  }
  return { moved: true, checkout: holder };
}
