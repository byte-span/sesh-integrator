import {
  ForeignDeliveryError,
  assertDeliversOnlyOwnWork,
} from "./delivery-scope.js";
import {
  hasMergeInProgress,
  inspectGit,
  isClean,
  listWorktrees,
  refCommit,
} from "./git.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { readSessions, updateSessionRecord } from "./runtime.js";
import type {
  RepositoryConfig,
  Session,
  WithdrawnLocalPromotion,
} from "./types.js";

/**
 * BYT-413: with shared-target pull-request promotion, the local target can
 * hold a session's validated commit before it is pushed. When the push is
 * rejected because the remote moved and the replay then fails or is
 * abandoned, that unpushed commit leaves the local target diverged from the
 * remote, and every later session stops at the divergence guard.
 *
 * Withdrawing moves the local target (and the staging branch, when it holds
 * the same commit) back to a commit the remote already has. The withdrawn
 * commit stays reachable from a preservation ref and from the owning
 * session's record, so nothing is lost.
 */

export const WITHDRAWN_REF_PREFIX = "refs/codex-handoff/withdrawn";

export type WithdrawOutcome =
  { withdrawn: WithdrawnLocalPromotion } | { blocked: string };

/**
 * Moves the local target from `from` back to `to`. Never touches a checked-out
 * target: a worktree holding it is the user's, so that case is left alone and
 * reported as `blocked`.
 */
export async function withdrawLocalPromotion(
  repository: RepositoryConfig,
  owner: string,
  from: string,
  to: string,
  reason: WithdrawnLocalPromotion["reason"],
): Promise<WithdrawOutcome> {
  const branch = targetBranch(repository);
  const ref = `refs/heads/${branch}`;
  const current = await refCommit(repository.path, ref);
  if (current !== from)
    return {
      blocked: `${branch} is at ${current ?? "(missing)"}, not ${from}`,
    };
  const worktrees = await listWorktrees(repository.path);
  const holders = worktrees.filter((item) => item.branch === ref);
  if (holders.length > 0)
    return {
      blocked: `${branch} is checked out in ${holders.map((item) => item.path).join(", ")}`,
    };
  const preservedRef = `${WITHDRAWN_REF_PREFIX}/${owner}/${from}`;
  const preserved = await run("git", ["update-ref", preservedRef, from], {
    cwd: repository.path,
  });
  if (preserved.code !== 0)
    return {
      blocked: `could not preserve ${from} as ${preservedRef}: ${(preserved.stderr || preserved.stdout).trim()}`,
    };
  const moved = await run("git", ["update-ref", ref, to, from], {
    cwd: repository.path,
  });
  if (moved.code !== 0)
    return {
      blocked: `could not move ${branch} from ${from} to ${to}: ${(moved.stderr || moved.stdout).trim()}`,
    };
  return {
    withdrawn: {
      sessionId: owner,
      fromCommit: from,
      toCommit: to,
      withdrawnAt: new Date().toISOString(),
      reason,
      preservedRef,
      stagingRestored: await restoreStaging(repository, from, to),
    },
  };
}

/**
 * Moves the staging branch back with the target when it holds exactly the
 * withdrawn commit. A clean tool-owned worktree holding staging is moved in
 * place; staging held by preserved review state is left alone.
 */
async function restoreStaging(
  repository: RepositoryConfig,
  from: string,
  to: string,
): Promise<boolean> {
  if (targetBranch(repository) === repository.integrationBranch) return false;
  const ref = `refs/heads/${repository.integrationBranch}`;
  if ((await refCommit(repository.path, ref)) !== from) return false;
  const holders = (await listWorktrees(repository.path)).filter(
    (item) => item.branch === ref,
  );
  if (holders.length > 1) return false;
  const holder = holders[0];
  if (!holder)
    return (
      (
        await run("git", ["update-ref", ref, to, from], {
          cwd: repository.path,
        })
      ).code === 0
    );
  try {
    const context = await inspectGit(holder.path);
    if (
      context.gitCommonDir !== repository.gitCommonDir ||
      context.head !== from ||
      (await hasMergeInProgress(holder.path)) ||
      !(await isClean(holder.path))
    )
      return false;
  } catch {
    return false;
  }
  return (
    (await run("git", ["reset", "--keep", to], { cwd: holder.path })).code === 0
  );
}

/**
 * Explains or recovers a local target that diverged from its fetched remote
 * tip. Returns true when the target held only the unpushed promotion of a
 * known unfinished session and was restored to `remote`; returns false when
 * no session owns the extra commits, so the caller keeps refusing it as a
 * remote rewrite. Throws a specific error when a session owns the tip but the
 * target cannot be restored safely.
 */
export async function recoverDivergedTarget(options: {
  repository: RepositoryConfig;
  session: Session;
  remoteName: string;
  local: string;
  remote: string;
}): Promise<boolean> {
  const { repository, session, remoteName, local, remote } = options;
  const branch = targetBranch(repository);
  const owner = (await readSessions()).find(
    (other) =>
      other.id !== session.id &&
      other.repositoryId === session.repositoryId &&
      (other.targetBranch ?? branch) === branch &&
      other.status !== "succeeded" &&
      other.status !== "no_changes" &&
      !other.remotePromotedAt &&
      (other.promotedCommit === local || other.integratedCommit === local),
  );
  if (!owner) return false;
  const label = `${remoteName}/${branch}`;
  const held = `Local ${branch} at ${local} holds an unpushed integration of ${owner.id} (${owner.status}), not a rewrite of ${label}`;
  try {
    await assertDeliversOnlyOwnWork({
      cwd: repository.path,
      session: owner,
      tip: local,
      onTarget: [remote],
      action: `restoring ${branch} to ${label}`,
    });
  } catch (error) {
    if (!(error instanceof ForeignDeliveryError)) throw error;
    throw new Error(
      `${held}, but it also carries commits that are neither ${owner.id}'s nor on ${label} at ${remote}, so it was not restored. Inspect ${branch} manually: ${error.message}`,
    );
  }
  const outcome = await withdrawLocalPromotion(
    repository,
    owner.id,
    local,
    remote,
    "diverged_target",
  );
  if ("blocked" in outcome)
    throw new Error(
      `${held}. It could not be restored to ${label} at ${remote} automatically because ${outcome.blocked}. Switch that worktree to another branch (keeping any changes), then run the same seshx command again; the unpushed work stays with ${owner.id}.`,
    );
  const withdrawn = outcome.withdrawn;
  (session.withdrawnLocalPromotions ??= []).push(withdrawn);
  if (owner.status !== "abandoned")
    await updateSessionRecord(owner.id, (record) => {
      // promotedCommit stays: resume still pushes or replays it.
      (record.withdrawnLocalPromotions ??= []).push(withdrawn);
      return true;
    });
  process.stdout.write(
    `${held}; restored ${branch} to ${label} at ${remote}. The withdrawn commit stays with ${owner.id} and under ${withdrawn.preservedRef}.\n`,
  );
  return true;
}
