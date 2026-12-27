import { existsSync } from "node:fs";
import {
  sessionRepository,
  sharedIntegrationWorktree,
} from "./cancelled-staging.js";
import { requireCapabilities } from "./capabilities.js";
import { assertCompatible } from "./coordinator.js";
import { assertRepositoryEnabled } from "./enablement.js";
import { git, hasMergeInProgress, inspectGit, isClean } from "./git.js";
import { acquireRepoLock, releaseRepoLock, type LockHandle } from "./lock.js";
import { run } from "./process.js";
import { archiveRecoveryBundle } from "./recovery.js";
import { readConfig, readSession, updateSessionRecord } from "./runtime.js";
import type { Session, SessionReopening, SessionStatus } from "./types.js";

/**
 * BYT-512: `seshx reopen` returns a session whose integration validation
 * failed on its own code to `active`, so new commits can fix it through the
 * normal commit, validate and integrate steps. `resume` only ever retries the
 * preserved ready commit, so without this the session could never take a fix.
 *
 * Only the session's own failed integration is undone: its uncommitted merge
 * of the ready commit is aborted (a detached session-owned integration
 * worktree is then removed when clean), and its recovery bundle is archived.
 * The ready commit, failure, bundle and worktree are kept in
 * `session.reopenings`. Anything later integrations may build on (a staging
 * or promoted commit, a recovery phase) or a conflict still being resolved
 * is refused.
 */

export const REOPEN_STATUSES: readonly SessionStatus[] = [
  "validation_pending",
  "needs_review",
];

export const REOPEN_REASON_MAX_LENGTH = 500;

const reopenUsage =
  'Usage: seshx reopen --session <session-id> --reason "<what will change>"';

/** Why the session must not be reopened, or undefined when it may be. */
export function reopenRefusal(session: Session): string | undefined {
  if (!REOPEN_STATUSES.includes(session.status))
    return `its status is ${session.status}; only a session whose integration validation failed (${REOPEN_STATUSES.join(" or ")}) can be reopened`;
  if (session.validationFailure?.phase !== "integration")
    return "it has no recorded integration validation failure; continue it with seshx resume";
  if (!session.readyCommit) return "it has no ready commit";
  if (session.awaitingConflictResolution)
    return "it is waiting for a conflict resolution; resolve and stage it, then run seshx resume";
  if (session.integratedCommit)
    return `it has staging commit ${session.integratedCommit}; continue it with seshx resume`;
  if (session.promotedCommit)
    return `it was already promoted as ${session.promotedCommit}`;
  if (session.recoveryPhase)
    return `it is in recovery phase ${session.recoveryPhase}; continue it with seshx resume`;
  if (session.localTargetRecovery)
    return "it has a local target recovery; continue it with seshx resume";
  if (session.waitingForLock)
    return "it is recorded as waiting for the repository lock; an integration may still be running";
  if (session.pendingTargetCatchUp)
    return "it has an unfinished catch-up merge; finish it with seshx catch-up --continue or --abort";
  return undefined;
}

export function validateReopenReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error(reopenUsage);
  if (trimmed.length > REOPEN_REASON_MAX_LENGTH)
    throw new Error(
      `--reason must be at most ${REOPEN_REASON_MAX_LENGTH} characters`,
    );
  if (/[\x00-\x1f\x7f]/.test(trimmed))
    throw new Error("--reason must be one line without control characters");
  return trimmed;
}

/**
 * Undo the session's own preserved merge in its integration worktree. Returns
 * what was done; throws when the worktree holds anything else.
 */
async function releaseIntegrationWorktree(
  session: Session,
  repositoryPath: string,
  gitCommonDir: string,
): Promise<SessionReopening["integrationWorktree"]> {
  const path = session.integrationWorktreePath;
  if (!path || !existsSync(path)) return "absent";
  const context = await inspectGit(path);
  if (context.gitCommonDir !== gitCommonDir)
    throw new Error(
      `its integration worktree ${path} belongs to a different repository`,
    );
  let aborted = false;
  if (await hasMergeInProgress(path)) {
    const mergeHead = await git(["rev-parse", "MERGE_HEAD"], path);
    if (mergeHead !== session.readyCommit)
      throw new Error(
        `its integration worktree ${path} holds a merge of ${mergeHead}, not of its ready commit ${session.readyCommit}`,
      );
    await git(["merge", "--abort"], path);
    aborted = true;
  }
  if (session.integrationWorktreeDetached && (await isClean(path))) {
    const removed = await run("git", ["worktree", "remove", path], {
      cwd: repositoryPath,
    });
    if (removed.code === 0) return "removed";
  }
  return aborted ? "merge-aborted" : "unchanged";
}

export async function reopenSession(
  sessionId: string,
  reasonText: string,
): Promise<Session> {
  const reason = validateReopenReason(reasonText);
  const initial = await readSession(sessionId);
  if (!initial) throw new Error(`Unknown session: ${sessionId}`);
  assertCompatible(initial);
  const refuse = (why: string) =>
    new Error(`Refusing to reopen ${sessionId}: ${why}. Nothing was changed.`);
  const first = reopenRefusal(initial);
  if (first) throw refuse(first);
  const config = await readConfig();
  const repository = sessionRepository(config, initial);
  if (!repository)
    throw refuse(`its repository ${initial.repositoryPath} is not registered`);
  assertRepositoryEnabled(config, repository.gitCommonDir);
  await requireCapabilities(
    existsSync(initial.worktreePath) ? initial.worktreePath : repository.path,
  );
  let lock: LockHandle | undefined;
  try {
    lock = await acquireRepoLock(
      initial.repositoryId,
      sessionId,
      config.lockWaitSeconds,
      await sharedIntegrationWorktree(initial),
      false,
      "reopen a session",
    );
    const saved = await updateSessionRecord(sessionId, async (session) => {
      assertCompatible(session);
      const refusal = reopenRefusal(session);
      if (refusal) throw refuse(refusal);
      if (session.readyCommit !== initial.readyCommit)
        throw refuse("it changed after it was inspected; retry");
      if (existsSync(session.worktreePath)) {
        const contains = await run(
          "git",
          ["merge-base", "--is-ancestor", session.readyCommit!, "HEAD"],
          { cwd: session.worktreePath },
        );
        if (contains.code !== 0)
          throw refuse(
            `its source branch no longer contains its ready commit ${session.readyCommit}`,
          );
      }
      let integrationWorktree: SessionReopening["integrationWorktree"];
      try {
        integrationWorktree = await releaseIntegrationWorktree(
          session,
          repository.path,
          repository.gitCommonDir,
        );
      } catch (error) {
        throw refuse(error instanceof Error ? error.message : String(error));
      }
      await archiveRecoveryBundle(session);
      const now = new Date().toISOString();
      const reopening: SessionReopening = {
        reopenedAt: now,
        reason,
        previousStatus: session.status,
        readyCommit: session.readyCommit!,
        ...(session.readyAt ? { readyAt: session.readyAt } : {}),
        ...(session.completionSummary
          ? { completionSummary: session.completionSummary }
          : {}),
        ...(session.validationFailure
          ? { validationFailure: session.validationFailure }
          : {}),
        ...(session.latestError ? { latestError: session.latestError } : {}),
        ...(session.recoveryBundle
          ? { recoveryBundle: session.recoveryBundle }
          : {}),
        ...(session.integrationWorktreePath
          ? { integrationWorktreePath: session.integrationWorktreePath }
          : {}),
        integrationWorktree,
      };
      session.reopenings = [...(session.reopenings ?? []), reopening];
      for (const key of [
        "readyCommit",
        "readyAt",
        "completionSummary",
        "rolloutDisposition",
        "rolloutFollowUps",
        "validationFailure",
        "latestError",
        "recoveryBundle",
        "targetCommitBeforeIntegration",
        "integrationWorktreePath",
        "integrationWorktreeDetached",
        "integrationStagingBefore",
        "conflictPromptPath",
        "conflictIntegrationHead",
        "validationTier",
        "changedPaths",
      ] as const)
        delete session[key];
      session.status = "active";
      session.lastActivityAt = now;
      return true;
    });
    if (!saved) throw new Error(`Unknown session: ${sessionId}`);
    return saved;
  } finally {
    if (lock) await releaseRepoLock(lock);
  }
}

export async function reopenCommand(args: string[]): Promise<Session> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!;
    const value = args[index + 1];
    if (
      !["--session", "--reason"].includes(key) ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(key)
    )
      throw new Error(reopenUsage);
    values.set(key, value);
  }
  const sessionId = values.get("--session");
  if (!sessionId || !values.has("--reason")) throw new Error(reopenUsage);
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId))
    throw new Error("Invalid session ID");
  const session = await reopenSession(sessionId, values.get("--reason")!);
  const last = session.reopenings!.at(-1)!;
  process.stdout.write(
    [
      `Reopened ${session.id}: active again, so new commits can fix its failed integration validation.`,
      `  previous: ${last.previousStatus} at ready commit ${last.readyCommit}; kept in the session's reopenings`,
      `  integration worktree: ${last.integrationWorktree}${last.integrationWorktreePath ? ` (${last.integrationWorktreePath})` : ""}`,
      `  next: commit the fix, then seshx validate and seshx integrate --session ${session.id}`,
      `Continue task in: ${session.worktreePath}`,
      "",
    ].join("\n"),
  );
  return session;
}
