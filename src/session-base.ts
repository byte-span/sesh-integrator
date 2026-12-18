import type { Session } from "./types.js";

/**
 * BYT-277: the commit the session's own changes are measured from. It is the
 * start commit until `seshx catch-up` merges the moved target into the source
 * branch; from then on it is the last merged target commit, so the target's
 * changes never count as the session's.
 */
export function sessionBase(session: Session): string {
  return session.targetCatchUps?.at(-1)?.targetCommit ?? session.startCommit;
}

/** Lifecycle commands wait until a conflicted catch-up merge is finished. */
export function assertNoPendingCatchUp(session: Session, phase: string): void {
  const pending = session.pendingTargetCatchUp;
  if (!pending) return;
  throw new Error(
    `Session ${session.id} has an unfinished catch-up merge of ${pending.targetBranch} (${pending.targetCommit})${pending.conflictedFiles.length ? ` with conflicts in ${pending.conflictedFiles.join(", ")}` : ""}; ${phase} waits for it. Resolve and stage the files, then run seshx catch-up --continue --session ${session.id} (or seshx catch-up --abort --session ${session.id})`,
  );
}
