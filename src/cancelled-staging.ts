import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { git, hasMergeInProgress, isClean, refCommit } from "./git.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { repoId } from "./runtime.js";
import { sessionBase } from "./session-base.js";
import type { Config, RepositoryConfig, Session } from "./types.js";
import { worktreePaths } from "./worktree-location.js";

/**
 * BYT-260: the staging commit of a session closed as cancelled. Its work must
 * not reach the target later, so when the staging branch holds that commit and
 * nothing else beyond the target, staging moves back to the target. The
 * commit is kept first as `refs/sesh-integrator/abandoned/<session>/staging-<sha>`
 * (its recovery bundle, when it has one, keeps its own refs too). When later
 * work, or earlier work of another session (BYT-262: the session's own earlier
 * integrations count as its own), not yet on the target shares the staging
 * history, nothing is moved and the session is not closed.
 */

export interface Refusal {
  reason: string;
  /** One safe next step, printed as the `Fix:` line. */
  fix: string;
}

export type StagingPlan =
  | { kind: "none"; note?: string }
  | {
      kind: "rewind";
      repository: RepositoryConfig;
      branch: string;
      staging: string;
      target: string;
      targetBranch: string;
      /** The shared integration worktree when it has staging checked out. */
      checkout?: string;
    }
  | { kind: "refuse"; refusal: Refusal };

export function sessionRepository(
  config: Config,
  session: Session,
): RepositoryConfig | undefined {
  return config.repositories.find(
    (item) => repoId(item.gitCommonDir) === session.repositoryId,
  );
}

/** The shared integration worktree of the session's repository. */
export async function sharedIntegrationWorktree(
  session: Session,
): Promise<string> {
  return join(
    (await worktreePaths(session.repositoryPath)).worktrees,
    session.repositoryId,
  );
}

async function ancestor(
  cwd: string,
  commit: string,
  descendant: string,
): Promise<boolean | "error"> {
  const result = await run(
    "git",
    ["merge-base", "--is-ancestor", commit, descendant],
    { cwd },
  );
  return result.code === 0 ? true : result.code === 1 ? false : "error";
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [left, right].map((path) => realpath(path).catch(() => resolve(path))),
  );
  return process.platform === "win32"
    ? a!.toLowerCase() === b!.toLowerCase()
    : a === b;
}

/** Worktrees with `branch` checked out. */
async function checkouts(repo: string, branch: string): Promise<string[]> {
  const list = await git(["worktree", "list", "--porcelain"], repo);
  const paths: string[] = [];
  let current: string | undefined;
  for (const line of list.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) current = line.slice(9);
    else if (line === `branch refs/heads/${branch}` && current)
      paths.push(current);
  }
  return paths;
}

/**
 * BYT-262: whether every commit under the staging commit's first parent that
 * is not on the target is the session's own work, so moving staging back to
 * the target drops nothing else. A session re-integrated after the target
 * moved leaves its earlier integration commit underneath; that commit
 * (subject `Integrate <session>`) and the session's source commits (from its
 * start commit to its ready commit) count as its own. Any other commit, from
 * another session or none, is someone else's work.
 */
async function earlierWorkIsOwn(
  session: Session,
  repo: string,
  staged: string,
  targetHead: string,
): Promise<boolean | "error"> {
  const earlier = await run(
    "git",
    ["log", "--format=%H%x00%s", `${staged}^1`, `^${targetHead}`, "--"],
    { cwd: repo },
  );
  if (earlier.code !== 0) return "error";
  const commits = earlier.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, subject = ""] = line.split("\0");
      return { sha: sha!, subject };
    });
  if (!commits.length) return true;
  let source = new Set<string>();
  if (session.readyCommit) {
    const own = await run(
      "git",
      ["rev-list", session.readyCommit, `^${sessionBase(session)}`, "--"],
      { cwd: repo },
    );
    if (own.code !== 0) return "error";
    source = new Set(own.stdout.split(/\r?\n/).filter(Boolean));
  }
  const integration = `Integrate ${session.id}`;
  return commits.every(
    ({ sha, subject }) =>
      source.has(sha) ||
      subject === integration ||
      subject.startsWith(`${integration}:`),
  );
}

/**
 * What closing the cancelled `session` must do to the staging branch. Read
 * only. `sharedMergeCleared` says an unfinished merge in the shared
 * integration worktree will be saved and aborted first (the session holds the
 * dead lock over it), so it does not count against moving staging.
 */
export async function planCancelledStaging(
  session: Session,
  config: Config,
  sharedMergeCleared = false,
): Promise<StagingPlan> {
  const staged = session.integratedCommit;
  if (!staged) return { kind: "none" };
  const repository = sessionRepository(config, session);
  if (!repository)
    return {
      kind: "refuse",
      refusal: {
        reason: `its repository ${session.repositoryPath} is not registered, so whether its staging commit ${staged} is still on the staging branch cannot be checked`,
        fix: `Run seshx register "${session.repositoryPath}", then rerun this command.`,
      },
    };
  const repo = repository.path;
  const branch = repository.integrationBranch;
  const target = session.targetBranch ?? targetBranch(repository);
  const [stagingHead, targetHead] = await Promise.all([
    refCommit(repo, `refs/heads/${branch}`),
    refCommit(repo, `refs/heads/${target}`),
  ]);
  if (!stagingHead)
    return {
      kind: "none",
      note: `staging branch ${branch} does not exist, so it cannot carry staging commit ${staged}`,
    };
  if (!targetHead)
    return {
      kind: "refuse",
      refusal: {
        reason: `its target branch ${target} could not be read, so whether staging commit ${staged} must be taken off staging branch ${branch} cannot be decided`,
        fix: `Run git -C "${repo}" branch --list ${target} and restore that branch, then rerun this command.`,
      },
    };
  const inspectError: Refusal = {
    reason: `the ancestry of its staging commit ${staged} on ${branch} and ${target} could not be read`,
    fix: `Run git -C "${repo}" cat-file -t ${staged} to check that the commit exists, then rerun this command.`,
  };
  const onTarget = await ancestor(repo, staged, targetHead);
  if (onTarget === "error") return { kind: "refuse", refusal: inspectError };
  if (onTarget)
    return {
      kind: "none",
      note: `staging commit ${staged} is already on ${target}`,
    };
  const onStaging = await ancestor(repo, staged, stagingHead);
  if (onStaging === "error") return { kind: "refuse", refusal: inspectError };
  if (!onStaging)
    return {
      kind: "none",
      note: `staging branch ${branch} no longer contains staging commit ${staged}`,
    };
  if (stagingHead !== staged)
    return {
      kind: "refuse",
      refusal: {
        reason: `staging branch ${branch} at ${stagingHead} has later work built on its staging commit ${staged}, so taking that commit off staging would also drop the later work`,
        fix: `Run seshx status, finish the sessions integrated after it so ${target} includes that work, then rerun this command.`,
      },
    };
  const below = await earlierWorkIsOwn(session, repo, staged, targetHead);
  if (below === "error") return { kind: "refuse", refusal: inspectError };
  if (!below)
    return {
      kind: "refuse",
      refusal: {
        reason: `its staging commit ${staged} sits on earlier staging work that is not on ${target} yet, so staging branch ${branch} cannot move back to ${target} without dropping that work`,
        fix: `Run seshx status, finish the sessions integrated before it so ${target} includes that work, then rerun this command.`,
      },
    };
  const shared = await sharedIntegrationWorktree(session);
  let checkout: string | undefined;
  for (const path of await checkouts(repo, branch)) {
    if (!(await samePath(path, shared)))
      return {
        kind: "refuse",
        refusal: {
          reason: `staging branch ${branch} is checked out in ${path}, which is not the shared integration worktree, so it cannot be moved safely`,
          fix: `Run git -C "${path}" switch --detach, then rerun this command.`,
        },
      };
    checkout = path;
    const merging = await hasMergeInProgress(path);
    if (merging && sharedMergeCleared) continue;
    if (merging || !(await isClean(path)))
      return {
        kind: "refuse",
        refusal: {
          reason: `the shared integration worktree ${path} has staging branch ${branch} checked out and is not clean, so staging cannot move back to ${target}`,
          fix: `Run git -C "${path}" status, keep or discard what is left there, then rerun this command.`,
        },
      };
  }
  return {
    kind: "rewind",
    repository,
    branch,
    staging: staged,
    target: targetHead,
    targetBranch: target,
    ...(checkout ? { checkout } : {}),
  };
}

/** The ref that keeps a closed session's staging commit. */
export function abandonedStagingRef(session: Session, commit: string): string {
  return `refs/sesh-integrator/abandoned/${session.id}/staging-${commit}`;
}

/** Keep the staging commit as a ref before anything moves. */
export async function preserveStagingCommit(
  session: Session,
  repo: string,
): Promise<string | undefined> {
  const commit = session.integratedCommit;
  if (!commit) return undefined;
  const ref = abandonedStagingRef(session, commit);
  await git(["update-ref", ref, commit], repo);
  return ref;
}

/**
 * Move staging back to the target. Runs while the repository lock keeps
 * every integration out, and re-checks the plan's inputs first: staging must
 * still be exactly the session's staging commit. Returns its report line.
 */
export async function rewindStaging(
  plan: Extract<StagingPlan, { kind: "rewind" }>,
  ref: string,
): Promise<string> {
  const repo = plan.repository.path;
  const branchRef = `refs/heads/${plan.branch}`;
  const current = await refCommit(repo, branchRef);
  if (current !== plan.staging)
    throw new Error(
      `staging branch ${plan.branch} moved from ${plan.staging} to ${current ?? "(missing)"} after it was inspected; it was not moved. Run seshx status and check it.`,
    );
  if (plan.checkout) {
    if (
      (await hasMergeInProgress(plan.checkout)) ||
      !(await isClean(plan.checkout))
    )
      throw new Error(
        `the shared integration worktree ${plan.checkout} is not clean, so staging branch ${plan.branch} was not moved. Fix: Run git -C "${plan.checkout}" status, keep or discard what is left there, then run seshx reconcile.`,
      );
    // Moves the checked-out branch and its clean worktree together; --keep
    // refuses rather than overwrite any local change.
    await git(["reset", "--keep", plan.target], plan.checkout);
  } else {
    await git(["update-ref", branchRef, plan.target, plan.staging], repo);
  }
  return `Moved staging branch ${plan.branch} from ${plan.staging} back to ${plan.targetBranch} at ${plan.target}, so the cancelled work is never promoted; the staging commit is kept as ${ref}.`;
}
