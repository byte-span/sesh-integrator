import { CodedError } from "./delivery-policy.js";
import { readSession } from "./runtime.js";
import type { TargetSync } from "./sync-target.js";
import type { Session, ValidationFailureRecord } from "./types.js";
import { sessionBase } from "./session-base.js";

/**
 * Machine-readable documents printed by `begin --json`, `status --json`,
 * `integrate --json`, `resume --json` and `policy check`. Canonical description: docs/commands.md#machine-readable-output.
 * Fields may be added within a schema version, never removed or retyped.
 */
export const SESSION_STATUS_SCHEMA = "sesh-integrator/session-status@1";
export const ERROR_SCHEMA = "sesh-integrator/error@1";

const RESUMABLE: readonly Session["status"][] = [
  "needs_review",
  "validation_pending",
  "promotion_pending",
];

export function sessionStatusDocument(
  session: Session,
  sync?: TargetSync,
): Record<string, unknown> {
  const delivery = session.delivery;
  return {
    schema: SESSION_STATUS_SCHEMA,
    session: {
      id: session.id,
      status: session.status,
      harness: session.harness ?? null,
      repositoryPath: session.repositoryPath,
      worktreePath: session.worktreePath,
      branch: session.branch,
      startCommit: session.startCommit,
      dependsOn: [...(session.dependsOn ?? [])],
      readyCommit: session.readyCommit ?? null,
      integratedCommit: session.integratedCommit ?? null,
      promotedCommit: session.promotedCommit ?? null,
      targetBranch: session.targetBranch ?? null,
      pullRequestUrl: session.pullRequestUrl ?? null,
      remotePromotedAt: session.remotePromotedAt ?? null,
      recoveryPhase: session.recoveryPhase ?? null,
      latestError: session.latestError ?? null,
      awaitingConflictResolution: session.awaitingConflictResolution ?? false,
      integrationWorktreePath: session.integrationWorktreePath ?? null,
      conflictPromptPath: session.conflictPromptPath ?? null,
      localTargetRebuild: session.localTargetRecovery?.rebuild
        ? { ...session.localTargetRecovery.rebuild }
        : null,
      targetReintegrations: (session.targetReintegrations ?? []).map(
        (item) => ({ ...item }),
      ),
      baseCommit: sessionBase(session),
      targetCatchUps: (session.targetCatchUps ?? []).map((item) => ({
        ...item,
      })),
      pendingTargetCatchUp: session.pendingTargetCatchUp
        ? { ...session.pendingTargetCatchUp }
        : null,
      // BYT-444: the last validation failure's evidence, and flaky tests that
      // passed on rerun, for automation that acts on them.
      validationFailure: session.validationFailure
        ? validationFailureSummary(session.validationFailure)
        : null,
      validationReruns: (session.validationReruns ?? []).map((rerun) => ({
        phase: rerun.phase,
        test: rerun.test,
        file: rerun.file,
        firstError: rerun.firstError ?? null,
        passedAt: rerun.passedAt,
      })),
      // BYT-512: failed integrations `reopen` set aside, oldest first.
      reopenings: (session.reopenings ?? []).map((item) => ({
        reopenedAt: item.reopenedAt,
        reason: item.reason,
        previousStatus: item.previousStatus,
        readyCommit: item.readyCommit,
        integrationWorktree: item.integrationWorktree,
      })),
      rolloutDisposition: session.rolloutDisposition ?? null,
      rolloutFollowUps: [...(session.rolloutFollowUps ?? [])],
      integrationBatch: session.integrationBatch
        ? {
            id: session.integrationBatch.id,
            role: session.integrationBatch.role,
            leaderSessionId: session.integrationBatch.leaderSessionId,
            members: [...session.integrationBatch.members],
            outcome: session.integrationBatch.outcome ?? null,
            stagingCommit: session.integrationBatch.stagingCommit ?? null,
          }
        : null,
      delivery: delivery
        ? {
            version: delivery.version,
            sha256: delivery.sha256,
            repository: delivery.repository,
            targetBranch: delivery.targetBranch,
            promotion: delivery.promotion,
            completion: delivery.completion,
            source: delivery.source,
          }
        : null,
      adoption: session.adoption
        ? {
            remote: session.adoption.remote,
            branch: session.adoption.branch,
            headSha: session.adoption.headSha,
            pullRequestUrl: session.adoption.pullRequestUrl ?? null,
            baseCommit: session.adoption.baseCommit,
            commitCount: session.adoption.commitCount,
            adoptedCommit: session.adoption.adoptedCommit ?? null,
            fetchedAt: session.adoption.fetchedAt,
            validationFiles: [...(session.adoption.validationFiles ?? [])],
          }
        : null,
    },
    resumeCommand: RESUMABLE.includes(session.status)
      ? ["seshx", "resume", "--session", session.id]
      : null,
    ...(sync ? { sync } : {}),
  };
}

function validationFailureSummary(
  failure: ValidationFailureRecord,
): Record<string, unknown> {
  const rerun = failure.unchangedFileRerun;
  const check = rerun?.targetCheck;
  const repeat = failure.changedTestRepeat;
  return {
    phase: failure.phase,
    command: [...failure.command],
    failedAt: failure.failedAt,
    failingTests: [...(failure.failingTests ?? [])],
    firstErrorLine: failure.firstErrorLine ?? null,
    logPath: failure.logPath ?? null,
    unchangedFileRerun: rerun
      ? {
          files: [...rerun.files],
          outcome: rerun.outcome,
          failingTests: [...(rerun.failingTests ?? [])],
          firstErrorLine: rerun.firstErrorLine ?? null,
          targetCheck: check
            ? {
                outcome: check.outcome,
                targetBranch: check.targetBranch,
                targetCommit: check.targetCommit,
                baseCommit: check.baseCommit,
                targetMoved: check.targetMoved,
                files: [...check.files],
                failingTests: [...(check.failingTests ?? [])],
                firstErrorLine: check.firstErrorLine ?? null,
                logPath: check.logPath ?? null,
                reason: check.reason ?? null,
                checkedAt: check.checkedAt,
              }
            : null,
        }
      : null,
    changedTestRepeat: repeat
      ? {
          files: [...repeat.files],
          run: repeat.run,
          runs: repeat.runs,
          failingTests: [...(repeat.failingTests ?? [])],
          firstErrorLine: repeat.firstErrorLine ?? null,
          logPath: repeat.logPath ?? null,
        }
      : null,
  };
}

export async function sessionStatusJson(
  sessionId: string | undefined,
): Promise<Record<string, unknown>> {
  if (!sessionId)
    throw new CodedError(
      "usage",
      "Usage: seshx status --session <session-id> --json",
    );
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId))
    throw new CodedError("usage", "Invalid session ID");
  const session = await readSession(sessionId);
  if (!session)
    throw new CodedError("unknown_session", `Unknown session: ${sessionId}`);
  return sessionStatusDocument(session);
}

export function errorDocument(
  error: unknown,
  fallbackCode: string,
): Record<string, unknown> {
  return {
    schema: ERROR_SCHEMA,
    error: {
      code: error instanceof CodedError ? error.code : fallbackCode,
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

/**
 * Send everything written to stdout, including relayed child output, to
 * stderr so stdout carries exactly one JSON document.
 */
export function divertStdout(): {
  write(text: string): void;
  restore(): void;
} {
  const stdout = process.stdout;
  const original = stdout.write;
  stdout.write = ((...args: unknown[]) =>
    (process.stderr.write as (...values: unknown[]) => boolean).apply(
      process.stderr,
      args,
    )) as typeof stdout.write;
  return {
    write: (text) => {
      original.call(stdout, text);
    },
    restore: () => {
      stdout.write = original;
    },
  };
}
