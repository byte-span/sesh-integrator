import { lstat } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { releaseFinishedSessionEntries } from "./build-queue.js";
import {
  planCancelledStaging,
  preserveStagingCommit,
  rewindStaging,
  sessionRepository,
  sharedIntegrationWorktree,
  type Refusal,
  type StagingPlan,
} from "./cancelled-staging.js";
import { hasMergeInProgress } from "./git.js";
import {
  acquireRepoLock,
  describeLockOwner,
  finishedOwnerLockBlocker,
  isProcessAlive,
  readLockMetadata,
  reclaimFinishedOwnerLock,
  releaseRepoLock,
} from "./lock.js";
import {
  assertCompatible,
  terminalStatuses,
  unfinished,
} from "./coordinator.js";
import { run } from "./process.js";
import {
  abandonSessionRecord,
  readConfig,
  readSession,
  readSessions,
  restoreSessionRecord,
  runtimePaths,
} from "./runtime.js";
import {
  AUDIT_BUCKETS,
  AUDIT_BUCKET_LABELS,
  LIVENESS_NOTICE,
  auditLines,
  auditSessionRecords,
  classifySession,
  createAuditContext,
  terminalLines,
  type AuditBucket,
  type AuditContext,
  type AuditedSession,
  type SessionAudit,
} from "./session-audit.js";
import type { Session, SessionAbandonment, SessionStatus } from "./types.js";

/**
 * Abandoning closes a session record without touching Git: its branch,
 * worktree, commits and recovery evidence stay where they are, and
 * `seshx restore` returns it to the status it was abandoned from. Only
 * `active` sessions are abandoned, except that `--superseded-by` also closes
 * a recovery session whose work another promoted session delivered.
 */

/** Statuses `--superseded-by` accepts. */
export const SUPERSEDABLE_STATUSES: readonly SessionStatus[] = [
  "active",
  "needs_review",
  "validation_pending",
];

export const ABANDON_REASON_MAX_LENGTH = 500;

export class AbandonRefusal extends Error {
  constructor(
    message: string,
    /** The audit the refusal was based on, when one was made. */
    readonly audit?: SessionAudit,
  ) {
    super(message);
    this.name = "AbandonRefusal";
  }
}

export interface AbandonPreview {
  session: Session;
  audit: SessionAudit;
}

export interface AbandonOptions {
  reason: string;
  /**
   * Allow a session whose work may be unsaved: the `unsaved` bucket, or an
   * inspection too incomplete to rule unsaved work out.
   */
  includeUnsaved?: boolean;
  /** Shared audit context, for example across a batch. */
  context?: AuditContext;
  /**
   * The record and audit already shown to the user. The abandon is refused
   * when the session changed since. Computed here when omitted.
   */
  preview?: AbandonPreview;
  /**
   * A successfully promoted session in the same repository that delivered
   * this session's work, for example by re-landing it. Its promoted commit
   * must be on the target. Allows `needs_review` and `validation_pending`
   * sessions and unintegrated commits; uncommitted work still needs
   * `includeUnsaved`.
   */
  supersededBy?: string;
  /**
   * BYT-249, BYT-260: the session's task was cancelled (for example a
   * worker's ticket). Also closes `needs_review`, `validation_pending` and
   * `promotion_pending` sessions, including ones with staging or mid-merge
   * recovery state, and one holding the repository lock when that lock's
   * process is gone; its unsaved work and recovery evidence are kept. Refused,
   * with a `Fix:` line, while a process of it may still run, its work was
   * already promoted, or its staging commit shares the staging branch with
   * other work not yet on the target (see cancelled-staging.ts).
   */
  cancelled?: boolean;
}

export interface AbandonResult {
  session: Session;
  /** Audit made under the session record lock immediately before saving. */
  audit: SessionAudit;
}

/** Trimmed reason, or an error for empty, multi-line or overlong text. */
export function validateAbandonReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('abandon requires a non-empty --reason "..."');
  if (trimmed.length > ABANDON_REASON_MAX_LENGTH)
    throw new Error(
      `--reason must be at most ${ABANDON_REASON_MAX_LENGTH} characters`,
    );
  if (/[\x00-\x1f\x7f]/.test(trimmed))
    throw new Error("--reason must be one line without control characters");
  return trimmed;
}

/** Integration or recovery state recorded on the session itself. */
export function recordedLifecycleState(session: Session): string[] {
  const state: string[] = [];
  if (session.readyCommit) state.push(`ready commit ${session.readyCommit}`);
  if (session.integratedCommit)
    state.push(`staging commit ${session.integratedCommit}`);
  if (session.promotedCommit)
    state.push(`promoted commit ${session.promotedCommit}`);
  if (session.recoveryBundle)
    state.push(
      `${session.recoveryBundle.state} recovery bundle ${session.recoveryBundle.path}`,
    );
  if (session.recoveryPhase)
    state.push(`recovery phase ${session.recoveryPhase}`);
  if (session.localTargetRecovery) state.push("local target recovery");
  if (session.waitingForLock) state.push("waiting for the repository lock");
  if (session.awaitingConflictResolution)
    state.push("awaiting conflict resolution");
  return state;
}

function incompleteInspection(audit: SessionAudit): boolean {
  return audit.evidence.some((line) =>
    line.startsWith("inspection incomplete"),
  );
}

/** Whether abandoning needs `--include-unsaved`. */
export function needsIncludeUnsaved(audit: SessionAudit): boolean {
  return audit.bucket === "unsaved" || incompleteInspection(audit);
}

/** Why the session must not be abandoned, or undefined when it may be. */
export function abandonRefusal(
  session: Session,
  audit: SessionAudit,
  includeUnsaved = false,
): string | undefined {
  if (session.status === "abandoned")
    return `it was already abandoned at ${session.abandonment?.abandonedAt ?? "an unknown time"}`;
  if (terminalStatuses.includes(session.status))
    return `it is already finished (${session.status})`;
  if (session.status !== "active")
    return `its status is ${session.status}; finish or resume its lifecycle with its pinned coordinator instead${SUPERSEDABLE_STATUSES.includes(session.status) ? ", or, if another promoted session already delivered its work, close it with --superseded-by <session-id>" : ""}`;
  const state = recordedLifecycleState(session);
  if (state.length)
    return `it has integration or recovery state (${state.join("; ")}); finish or resume its lifecycle instead`;
  if (audit.bucket === "lifecycle")
    return `it is in lifecycle (${audit.evidence.join("; ")})`;
  if (!includeUnsaved && audit.bucket === "unsaved")
    return `it has unsaved work (${audit.evidence.join("; ")}). Review that work; to abandon anyway, rerun with --include-unsaved. The work stays in its branch and worktree either way`;
  if (!includeUnsaved && incompleteInspection(audit))
    return `its state could not be fully inspected, so unsaved work cannot be ruled out (${audit.evidence.join("; ")}). To abandon anyway, rerun with --include-unsaved`;
  return undefined;
}

/**
 * Why a session must not be closed as superseded, or undefined when it may
 * be. Recovery statuses and unintegrated commits are accepted because the
 * superseding session delivered that work. Anything later integrations may
 * build on (a staging or promoted commit, a recovery phase, local target
 * recovery) or that shows the session in use is refused.
 */
export function supersededRefusal(
  session: Session,
  audit: SessionAudit,
  includeUnsaved = false,
): string | undefined {
  if (session.status === "abandoned")
    return `it was already abandoned at ${session.abandonment?.abandonedAt ?? "an unknown time"}`;
  if (terminalStatuses.includes(session.status))
    return `it is already finished (${session.status})`;
  if (!SUPERSEDABLE_STATUSES.includes(session.status))
    return `its status is ${session.status}; only ${SUPERSEDABLE_STATUSES.join(", ")} sessions can be closed as superseded. Finish or resume its lifecycle with its pinned coordinator instead`;
  const blocking: string[] = [];
  if (session.integratedCommit)
    blocking.push(`staging commit ${session.integratedCommit}`);
  if (session.promotedCommit)
    blocking.push(`promoted commit ${session.promotedCommit}`);
  if (session.recoveryPhase)
    blocking.push(`recovery phase ${session.recoveryPhase}`);
  if (session.localTargetRecovery) blocking.push("local target recovery");
  if (blocking.length)
    return `it has staging or promotion state (${blocking.join("; ")}); finish or resume its lifecycle with its pinned coordinator instead`;
  if (session.waitingForLock)
    return "it is recorded as waiting for the repository lock; an integration may still be running";
  if (audit.facts.holdsRepositoryLock)
    return "it holds the repository lock; an integration may still be running";
  if (audit.facts.recordLockPresent)
    return "its session record lock is present; another command may be using it";
  if (!includeUnsaved && audit.facts.uncommittedPaths?.length)
    return `its worktree has ${audit.facts.uncommittedPaths.length} uncommitted path(s) (${audit.facts.uncommittedPaths.slice(0, 5).join(", ")}) that the superseding session did not deliver. Review them; to close it anyway, rerun with --include-unsaved. They stay in the worktree either way`;
  if (!includeUnsaved && incompleteInspection(audit))
    return `its state could not be fully inspected, so unsaved work cannot be ruled out (${audit.evidence.join("; ")}). To close it anyway, rerun with --include-unsaved`;
  return undefined;
}

/** Statuses `--cancelled` accepts. */
export const CANCELLABLE_STATUSES: readonly SessionStatus[] = [
  ...SUPERSEDABLE_STATUSES,
  "promotion_pending",
];

/**
 * BYT-249, BYT-260: why a cancelled task's session must not be closed, with
 * one safe fix, or undefined when it may be. Staging and mid-merge recovery
 * state is accepted: the staging commit is kept as a ref and, when the
 * staging branch holds nothing else beyond the target, staging moves back to
 * the target afterwards (cancelled-staging.ts). The repository lock and a
 * recorded lock wait are accepted once their process is gone on this
 * computer, when the lock can then be released; unsaved work is accepted and
 * stays in the worktree. Another session's lock or merge is never touched.
 */
export async function cancelledRefusal(
  session: Session,
  audit: SessionAudit,
  context: AuditContext,
): Promise<Refusal | undefined> {
  const id = session.id;
  if (session.status === "abandoned")
    return {
      reason: `it was already abandoned at ${session.abandonment?.abandonedAt ?? "an unknown time"}`,
      fix: "None needed; the session is already closed.",
    };
  if (terminalStatuses.includes(session.status))
    return {
      reason: `it is already finished (${session.status})`,
      fix: "None needed; the session is already closed.",
    };
  if (!CANCELLABLE_STATUSES.includes(session.status))
    return {
      reason: `its status is ${session.status}, so an integrate command of it may still be running; only ${CANCELLABLE_STATUSES.join(", ")} sessions are closed as cancelled`,
      fix: `Wait for that command to finish (seshx status --session ${id} shows its result), then rerun this command.`,
    };
  if (session.promotedCommit)
    return {
      reason: `its work was already promoted to ${session.targetBranch ?? "its target"} as ${session.promotedCommit}`,
      fix: `Run seshx resume --session ${id} with its pinned coordinator to finish its delivery; undo the work in a new task if it is not wanted.`,
    };
  if (session.waitingForLock) {
    const waiter = session.integrationWait;
    if (!waiter || waiter.hostname !== hostname() || isProcessAlive(waiter.pid))
      return {
        reason:
          "it is recorded as waiting for the repository lock and its process may still run",
        fix: `Stop its integrate process${waiter ? ` (pid ${waiter.pid} on ${waiter.hostname})` : ""} or wait for it to end, then rerun this command.`,
      };
  }
  const lockPath = join(context.locksDirectory, `${session.repositoryId}.lock`);
  const owner = await readLockMetadata(lockPath);
  if (audit.facts.holdsRepositoryLock) {
    if (
      !owner ||
      owner.sessionId !== id ||
      owner.hostname !== hostname() ||
      isProcessAlive(owner.pid)
    )
      return {
        reason: `it holds the repository lock${owner ? ` and its process ${owner.pid} on ${owner.hostname} may still run` : ", whose owner record could not be read"}`,
        fix: owner
          ? `Stop that process or wait for it to end, then rerun this command${owner.hostname === hostname() ? "" : ` on ${owner.hostname}`}.`
          : `Inspect ${lockPath}; once no seshx command of this session runs, rerun this command.`,
      };
  }
  if (audit.facts.recordLockPresent)
    return {
      reason:
        "its session record lock is present; another command may be using it",
      fix: "Wait for that seshx command to finish, then rerun this command.",
    };
  const shared = await sharedIntegrationWorktree(session);
  const ownsLock = owner?.sessionId === id;
  let sharedMergeCleared = false;
  if (ownsLock) {
    // Refuse now rather than close the session and keep its lock.
    const blocker = await finishedOwnerLockBlocker(shared, id);
    if (blocker) return blocker;
    sharedMergeCleared = await hasMergeInProgress(shared).catch(() => false);
  }
  const plan = await planCancelledStaging(
    session,
    context.config,
    sharedMergeCleared,
  );
  if (plan.kind === "refuse") return plan.refusal;
  if (plan.kind === "rewind" && owner && !ownsLock) {
    const alive = owner.hostname !== hostname() || isProcessAlive(owner.pid);
    return {
      reason: `its staging commit ${session.integratedCommit} must be taken off staging branch ${plan.branch}, but ${owner.sessionId}${alive ? "" : ", whose process is gone,"} holds the repository lock (pid ${owner.pid} on ${owner.hostname})`,
      fix: alive
        ? `Wait for ${owner.sessionId} to finish integrating, then rerun this command.`
        : `Run seshx resume --session ${owner.sessionId} so it releases its lock (or close it with seshx abandon --session ${owner.sessionId} --cancelled if its ticket was cancelled), then rerun this command.`,
    };
  }
  return undefined;
}

type SupersedingCheck =
  | { refusal: string }
  | { superseding: NonNullable<SessionAbandonment["supersededBy"]> };

/**
 * Verify that `supersedingId` is a successfully promoted session in the same
 * repository and target whose promoted commit is reachable from the target
 * head observed by `audit`.
 */
export async function checkSuperseding(
  session: Session,
  audit: SessionAudit,
  supersedingId: string,
): Promise<SupersedingCheck> {
  if (supersedingId === session.id)
    return { refusal: "a session cannot supersede itself" };
  const other = await readSession(supersedingId);
  if (!other)
    return { refusal: `superseding session ${supersedingId} does not exist` };
  if (other.repositoryId !== session.repositoryId)
    return {
      refusal: `superseding session ${supersedingId} belongs to a different repository (${other.repositoryPath})`,
    };
  if (other.status !== "succeeded" || !other.promotedCommit)
    return {
      refusal: `superseding session ${supersedingId} is ${other.status}${other.promotedCommit ? "" : " without a promoted commit"}; name a successfully promoted session`,
    };
  const target = session.targetBranch ?? audit.facts.targetBranch;
  if (!target)
    return {
      refusal:
        "this session's target branch is unknown, so the superseding promotion cannot be verified",
    };
  if (other.targetBranch !== target)
    return {
      refusal: `superseding session ${supersedingId} was promoted to ${other.targetBranch ?? "an unknown branch"}, not this session's target ${target}`,
    };
  const targetHead = audit.facts.targetHead;
  if (!targetHead)
    return {
      refusal: `target ${target} could not be read, so the superseding promotion cannot be verified`,
    };
  const reachable = await run(
    "git",
    ["merge-base", "--is-ancestor", other.promotedCommit, targetHead],
    { cwd: session.repositoryPath },
  );
  if (reachable.code === 1)
    return {
      refusal: `superseding session ${supersedingId}'s promoted commit ${other.promotedCommit} is not reachable from target ${target} (${targetHead})`,
    };
  if (reachable.code !== 0)
    return {
      refusal: `could not verify superseding session ${supersedingId}'s promoted commit on target ${target}: ${(reachable.stderr || reachable.stdout).trim()}`,
    };
  return {
    superseding: {
      sessionId: other.id,
      promotedCommit: other.promotedCommit,
      targetBranch: target,
      targetHead,
    },
  };
}

/**
 * State that must be unchanged between the audit shown to the user and the
 * recheck under the record lock. Target-branch movement by other sessions is
 * deliberately excluded.
 */
export function auditFingerprint(
  session: Session,
  audit: SessionAudit,
): string {
  const facts = audit.facts;
  return JSON.stringify({
    status: session.status,
    lastActivityAt: session.lastActivityAt ?? null,
    tasksUpdatedAt: session.tasksUpdatedAt ?? null,
    branch: session.branch,
    worktreePath: session.worktreePath,
    lifecycle: recordedLifecycleState(session),
    bucket: audit.bucket,
    worktreeHead: facts.worktreeHead,
    branchHead: facts.branchHead,
    uncommittedPaths: facts.uncommittedPaths,
    commitsSinceStart: facts.commitsSinceStart,
    unintegratedCommits: facts.unintegratedCommits,
    holdsRepositoryLock: facts.holdsRepositoryLock,
    recordLockPresent: facts.recordLockPresent,
  });
}

/**
 * Abandon one active session. The session is audited (or the supplied
 * preview is used), refused when it is in lifecycle or recovery, holds a
 * lock, or has unsaved work without `includeUnsaved`, then rechecked under
 * its record lock immediately before saving. Only the record changes.
 */
export async function abandonSession(
  sessionId: string,
  options: AbandonOptions,
): Promise<AbandonResult> {
  const reason = validateAbandonReason(options.reason);
  const includeUnsaved = options.includeUnsaved === true;
  const context = options.context ?? (await createAuditContext());
  let preview = options.preview;
  if (!preview) {
    const session = await readSession(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    preview = { session, audit: await classifySession(session, context) };
  }
  if (preview.session.id !== sessionId)
    throw new Error(
      `Preview belongs to ${preview.session.id}, not ${sessionId}`,
    );
  assertCompatible(preview.session);
  const refuse = (why: string | Refusal, audit: SessionAudit) =>
    new AbandonRefusal(
      typeof why === "string"
        ? `Refusing to abandon ${sessionId}: ${why}. Nothing was changed.`
        : `Refusing to abandon ${sessionId}: ${why.reason}. Nothing was changed.\nFix: ${why.fix}`,
      audit,
    );
  const supersededBy = options.supersededBy;
  const cancelled = options.cancelled === true;
  if (cancelled && supersededBy)
    throw new Error("--cancelled and --superseded-by cannot be combined");
  const refusalFor = async (
    session: Session,
    audit: SessionAudit,
  ): Promise<string | Refusal | undefined> =>
    cancelled
      ? await cancelledRefusal(session, audit, context)
      : supersededBy
        ? supersededRefusal(session, audit, includeUnsaved)
        : abandonRefusal(session, audit, includeUnsaved);
  const initial = await refusalFor(preview.session, preview.audit);
  if (initial) throw refuse(initial, preview.audit);
  if (supersededBy) {
    const check = await checkSuperseding(
      preview.session,
      preview.audit,
      supersededBy,
    );
    if ("refusal" in check) throw refuse(check.refusal, preview.audit);
  }

  let recheck: SessionAudit | undefined;
  const session = await abandonSessionRecord(
    sessionId,
    async (latest) => {
      assertCompatible(latest);
      // Fresh lock observations; this command holds the record lock itself.
      recheck = await classifySession(latest, {
        ...context,
        now: new Date(),
        repositoryLockCache: new Map(),
        heldRecordLocks: new Set([sessionId]),
      });
      const refusal = await refusalFor(latest, recheck);
      if (refusal) throw refuse(refusal, recheck);
      if (
        auditFingerprint(preview.session, preview.audit) !==
        auditFingerprint(latest, recheck)
      )
        throw refuse(
          "it changed after it was inspected; review the new audit and retry",
          recheck,
        );
      let superseding: SessionAbandonment["supersededBy"];
      if (supersededBy) {
        const check = await checkSuperseding(latest, recheck, supersededBy);
        if ("refusal" in check) throw refuse(check.refusal, recheck);
        superseding = check.superseding;
      }
      const includedUnsaved =
        supersededBy || cancelled
          ? !!recheck.facts.uncommittedPaths?.length ||
            incompleteInspection(recheck)
          : needsIncludeUnsaved(recheck);
      const abandonment: SessionAbandonment = {
        abandonedAt: new Date().toISOString(),
        reason,
        previousStatus: latest.status,
        bucket: recheck.bucket,
        evidence: [...recheck.evidence],
        ...(includedUnsaved ? { includedUnsaved: true } : {}),
        ...(superseding ? { supersededBy: superseding } : {}),
      };
      return abandonment;
    },
    cancelled
      ? CANCELLABLE_STATUSES
      : supersededBy
        ? SUPERSEDABLE_STATUSES
        : ["active"],
  );
  return { session, audit: recheck! };
}

/**
 * Return an abandoned session to `active`. Refused when another unfinished
 * session now uses its worktree. The abandonment moves to the history.
 */
export async function restoreSession(sessionId: string): Promise<Session> {
  const session = await readSession(sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  assertCompatible(session);
  return restoreSessionRecord(sessionId, async (latest) => {
    assertCompatible(latest);
    const claimant = (await readSessions(true)).find(
      (other) =>
        other.id !== latest.id &&
        unfinished(other) &&
        other.worktreePath === latest.worktreePath,
    );
    if (claimant)
      throw new Error(
        `Cannot restore ${sessionId}: its worktree ${latest.worktreePath} now belongs to unfinished session ${claimant.id}. Finish or abandon that session first. Nothing was changed.`,
      );
  });
}

/** Buckets `abandon --all` can close. `lifecycle` and `other` never are. */
export const BATCH_ABANDON_BUCKETS: readonly AuditBucket[] = [
  "empty",
  "delivered",
  "corrupt",
  "unsaved",
];

/** Selected without `--bucket`; `unsaved` is added by `includeUnsaved`. */
export const DEFAULT_BATCH_BUCKETS: readonly AuditBucket[] = [
  "empty",
  "delivered",
  "corrupt",
];

export interface BatchAbandonOptions {
  /** Restrict to sessions of the repository containing this path. */
  repo?: string;
  /** Keep only sessions idle for at least this many whole days. */
  idleDays?: number;
  /** Buckets to close; see `resolveBatchBuckets`. */
  buckets?: readonly string[];
  /** Allow the `unsaved` bucket; required to select it. */
  includeUnsaved?: boolean;
  /** Shared audit context; its `now` fixes the idle-day calculation. */
  context?: AuditContext;
}

export interface BatchExclusion extends AuditedSession {
  /** Why the session is left alone. */
  reason: string;
}

export interface BatchAbandonPlan {
  context: AuditContext;
  repo: string | null;
  idleDays: number | null;
  buckets: AuditBucket[];
  /** Whether `--bucket` was given; the default selection otherwise. */
  explicitBuckets: boolean;
  includeUnsaved: boolean;
  /** Sessions the batch would close, each with the audit shown. */
  selected: AuditedSession[];
  /** Matching sessions the batch leaves alone. */
  excluded: BatchExclusion[];
  /** Buckets of every session matching the filters. */
  counts: Record<AuditBucket, number>;
}

export interface BatchClosed extends AbandonResult {
  /** An error reported after the record was saved, such as lock cleanup. */
  warning?: string;
}

export interface BatchSkipped {
  sessionId: string;
  reason: string;
  /** The recheck the skip was based on, when one was made. */
  audit?: SessionAudit;
}

export interface BatchAbandonOutcome {
  closed: BatchClosed[];
  skipped: BatchSkipped[];
}

/**
 * The buckets a batch closes: the given IDs, or empty, delivered and corrupt
 * (plus unsaved with `includeUnsaved`). `lifecycle` is never selectable, and
 * neither is `other`, whose sessions need individual review. `unsaved` needs
 * `includeUnsaved`, which in turn must not contradict an explicit list.
 */
export function resolveBatchBuckets(
  buckets: readonly string[] | undefined,
  includeUnsaved: boolean,
): AuditBucket[] {
  if (buckets === undefined)
    return AUDIT_BUCKETS.filter(
      (bucket) =>
        DEFAULT_BATCH_BUCKETS.includes(bucket) ||
        (includeUnsaved && bucket === "unsaved"),
    );
  if (!buckets.length || buckets.some((bucket) => !bucket))
    throw new Error(
      `--bucket needs a comma-separated list of: ${BATCH_ABANDON_BUCKETS.join(", ")}`,
    );
  const selected: AuditBucket[] = [];
  for (const bucket of buckets) {
    if (!(AUDIT_BUCKETS as readonly string[]).includes(bucket))
      throw new Error(
        `Unknown bucket ${JSON.stringify(bucket)}; use: ${BATCH_ABANDON_BUCKETS.join(", ")}`,
      );
    if (bucket === "lifecycle")
      throw new Error(
        "Sessions in lifecycle are never abandoned; finish or resume each with its pinned coordinator.",
      );
    if (bucket === "other")
      throw new Error(
        "The other bucket cannot be batch-abandoned; review each session with seshx sessions audit and use seshx abandon --session <id>.",
      );
    if (!selected.includes(bucket as AuditBucket))
      selected.push(bucket as AuditBucket);
  }
  if (selected.includes("unsaved") && !includeUnsaved)
    throw new Error("--bucket unsaved requires --include-unsaved");
  if (includeUnsaved && !selected.includes("unsaved"))
    throw new Error(
      "--include-unsaved selects the unsaved bucket; add unsaved to --bucket or drop --include-unsaved",
    );
  return AUDIT_BUCKETS.filter((bucket) => selected.includes(bucket));
}

function batchExclusion(
  { session, audit }: AuditedSession,
  buckets: readonly AuditBucket[],
  includeUnsaved: boolean,
): string | undefined {
  if (!buckets.includes(audit.bucket))
    switch (audit.bucket) {
      case "lifecycle":
        return "in lifecycle; never batch-abandoned. Finish or resume it with its pinned coordinator";
      case "other":
        return `bucket other; never batch-abandoned. Review it and use seshx abandon --session ${session.id}`;
      case "unsaved":
        return "unsaved work; selected only with --include-unsaved";
      default:
        return `bucket ${audit.bucket} not selected by --bucket`;
    }
  try {
    assertCompatible(session);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return abandonRefusal(session, audit, includeUnsaved);
}

/**
 * Audit the matching unfinished sessions and decide which a batch would
 * close. Read-only: nothing is written, locked or fetched.
 */
export async function planBatchAbandon(
  options: BatchAbandonOptions = {},
): Promise<BatchAbandonPlan> {
  const includeUnsaved = options.includeUnsaved === true;
  const buckets = resolveBatchBuckets(options.buckets, includeUnsaved);
  const context = options.context ?? (await createAuditContext());
  const audited = await auditSessionRecords(
    {
      ...(options.repo !== undefined ? { repo: options.repo } : {}),
      ...(options.idleDays !== undefined ? { idleDays: options.idleDays } : {}),
    },
    context,
  );
  const selected: AuditedSession[] = [];
  const excluded: BatchExclusion[] = [];
  for (const entry of audited) {
    const reason = batchExclusion(entry, buckets, includeUnsaved);
    if (reason) excluded.push({ ...entry, reason });
    else selected.push(entry);
  }
  return {
    context,
    repo: options.repo === undefined ? null : resolve(options.repo),
    idleDays: options.idleDays ?? null,
    buckets,
    explicitBuckets: options.buckets !== undefined,
    includeUnsaved,
    selected,
    excluded,
    counts: Object.fromEntries(
      AUDIT_BUCKETS.map((bucket) => [
        bucket,
        audited.filter(({ audit }) => audit.bucket === bucket).length,
      ]),
    ) as Record<AuditBucket, number>,
  };
}

/**
 * Close the planned sessions one at a time. Each is rechecked under its
 * record lock immediately before saving and skipped when it changed since
 * the plan, entered lifecycle, recovery or a lock wait, or its record lock
 * is held. `includeUnsaved` applies only to sessions the plan itself showed
 * as needing it. Only session records change.
 */
export async function applyBatchAbandon(
  plan: BatchAbandonPlan,
  reason: string,
): Promise<BatchAbandonOutcome> {
  const validReason = validateAbandonReason(reason);
  const started = Date.now();
  const outcome: BatchAbandonOutcome = { closed: [], skipped: [] };
  for (const { session, audit } of plan.selected) {
    const recordLock = join(
      plan.context.locksDirectory,
      `session-record-${session.id}`,
    );
    // Skip promptly instead of waiting on another command's record lock.
    if (await pathExists(recordLock)) {
      outcome.skipped.push({
        sessionId: session.id,
        reason: `Refusing to abandon ${session.id}: its session record lock ${recordLock} appeared after it was inspected; another command may be using it. Nothing was changed.`,
      });
      continue;
    }
    try {
      outcome.closed.push(
        await abandonSession(session.id, {
          reason: validReason,
          includeUnsaved: plan.includeUnsaved && needsIncludeUnsaved(audit),
          context: plan.context,
          preview: { session, audit },
        }),
      );
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof AbandonRefusal)) {
        // A failure after the save, such as releasing the lock, still closed it.
        const latest = await readSession(session.id).catch(() => undefined);
        if (
          latest?.status === "abandoned" &&
          latest.abandonment?.reason === validReason &&
          Date.parse(latest.abandonment.abandonedAt) >= started
        ) {
          outcome.closed.push({ session: latest, audit, warning: message });
          continue;
        }
        // The record is saved atomically, so it was not changed.
        message = `Skipped ${session.id}: ${message.replace(/\.?$/, ".")} Nothing was changed.`;
      }
      outcome.skipped.push({
        sessionId: session.id,
        reason: message,
        ...(error instanceof AbandonRefusal && error.audit
          ? { audit: error.audit }
          : {}),
      });
    }
  }
  return outcome;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

const abandonUsage = [
  'Usage: seshx abandon --session <session-id> --reason "..." [--include-unsaved]',
  '       seshx abandon --session <session-id> --superseded-by <session-id> [--reason "..."] [--include-unsaved]',
  '       seshx abandon --session <session-id> --cancelled --reason "..."',
  '       seshx abandon --all [--repo <path>] [--idle-days <n>] [--bucket <list>] [--include-unsaved] [--apply --reason "..."]',
].join("\n");
const restoreUsage = "Usage: seshx restore --session <session-id>";

function sessionIdOption(value: string | undefined, usage: string): string {
  if (!value || value.startsWith("--")) throw new Error(usage);
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Invalid session ID");
  return value;
}

interface AbandonArguments {
  sessionId?: string;
  all: boolean;
  reason?: string;
  includeUnsaved: boolean;
  apply: boolean;
  repo?: string;
  idleDays?: number;
  buckets?: string[];
  supersededBy?: string;
  cancelled: boolean;
}

function parseAbandonArguments(args: string[]): AbandonArguments {
  const parsed: AbandonArguments = {
    all: false,
    includeUnsaved: false,
    apply: false,
    cancelled: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    const hasValue = value !== undefined && !value.startsWith("--");
    if (argument === "--include-unsaved" && !parsed.includeUnsaved)
      parsed.includeUnsaved = true;
    else if (argument === "--cancelled" && !parsed.cancelled)
      parsed.cancelled = true;
    else if (argument === "--all" && !parsed.all) parsed.all = true;
    else if (argument === "--apply" && !parsed.apply) parsed.apply = true;
    else if (argument === "--session" && parsed.sessionId === undefined) {
      parsed.sessionId = sessionIdOption(value, abandonUsage);
      index += 1;
    } else if (argument === "--reason" && parsed.reason === undefined) {
      if (!hasValue) throw new Error(abandonUsage);
      parsed.reason = value;
      index += 1;
    } else if (argument === "--repo" && parsed.repo === undefined) {
      if (!hasValue || !value) throw new Error(abandonUsage);
      parsed.repo = value;
      index += 1;
    } else if (argument === "--idle-days" && parsed.idleDays === undefined) {
      if (value === undefined || !/^\d+$/.test(value))
        throw new Error(
          `--idle-days needs a whole number of days\n${abandonUsage}`,
        );
      parsed.idleDays = Number(value);
      index += 1;
    } else if (argument === "--bucket" && parsed.buckets === undefined) {
      if (!hasValue) throw new Error(abandonUsage);
      parsed.buckets = value.split(",").map((bucket) => bucket.trim());
      index += 1;
    } else if (
      argument === "--superseded-by" &&
      parsed.supersededBy === undefined
    ) {
      parsed.supersededBy = sessionIdOption(value, abandonUsage);
      index += 1;
    } else throw new Error(abandonUsage);
  }
  if (parsed.all && parsed.sessionId !== undefined)
    throw new Error(
      `Use either --session <session-id> or --all, not both\n${abandonUsage}`,
    );
  if (parsed.all && parsed.supersededBy !== undefined)
    throw new Error(
      `--superseded-by closes one session; use it with --session <session-id>, not --all\n${abandonUsage}`,
    );
  if (parsed.cancelled && (parsed.all || parsed.supersededBy !== undefined))
    throw new Error(
      `--cancelled closes one session; use it with --session <session-id> and --reason, without --all or --superseded-by\n${abandonUsage}`,
    );
  if (parsed.supersededBy !== undefined && parsed.reason === undefined)
    parsed.reason = `Superseded by ${parsed.supersededBy}`;
  if (
    !parsed.all &&
    (parsed.apply ||
      parsed.repo !== undefined ||
      parsed.idleDays !== undefined ||
      parsed.buckets !== undefined)
  )
    throw new Error(
      `--apply, --repo, --idle-days and --bucket require --all\n${abandonUsage}`,
    );
  if (!parsed.all && (!parsed.sessionId || parsed.reason === undefined))
    throw new Error(abandonUsage);
  if (parsed.all && parsed.apply && parsed.reason === undefined)
    throw new Error(
      `abandon --all --apply requires --reason "..."\n${abandonUsage}`,
    );
  return parsed;
}

export async function abandonCommand(args: string[]): Promise<void> {
  const parsed = parseAbandonArguments(args);
  if (parsed.all) return batchAbandonCommand(parsed);
  const sessionId = parsed.sessionId!;
  const includeUnsaved = parsed.includeUnsaved;
  const validReason = validateAbandonReason(parsed.reason!);
  const session = await readSession(sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  if (session.status === "abandoned")
    throw new Error(
      `Session ${sessionId} was already abandoned at ${session.abandonment?.abandonedAt ?? "an unknown time"}. Restore it with seshx restore --session ${sessionId}. Nothing was changed.`,
    );
  if (terminalStatuses.includes(session.status))
    throw new Error(
      `Session ${sessionId} is already finished (${session.status}); nothing to abandon.`,
    );
  const context = await createAuditContext();
  const audit = await classifySession(session, context);
  process.stdout.write(
    terminalLines([
      "Session audit before abandoning (nothing has been changed yet)",
      LIVENESS_NOTICE,
      "",
      ...auditLines(audit),
      "",
    ]),
  );
  let result: AbandonResult;
  try {
    result = await abandonSession(sessionId, {
      reason: validReason,
      includeUnsaved,
      context,
      preview: { session, audit },
      ...(parsed.supersededBy ? { supersededBy: parsed.supersededBy } : {}),
      ...(parsed.cancelled ? { cancelled: true } : {}),
    });
  } catch (error) {
    if (error instanceof AbandonRefusal && error.audit && error.audit !== audit)
      process.stdout.write(
        terminalLines([
          "Recheck under the session record lock:",
          ...auditLines(error.audit),
          "",
        ]),
      );
    throw error;
  }
  const saved = result.session;
  const abandonment = saved.abandonment!;
  process.stdout.write(
    terminalLines([
      `Abandoned ${saved.id} at ${abandonment.abandonedAt} (was ${abandonment.previousStatus}, bucket ${abandonment.bucket}).`,
      `  reason: ${abandonment.reason}`,
      ...(abandonment.supersededBy
        ? await supersededLines(saved, abandonment.supersededBy)
        : []),
      `  preserved: branch ${saved.branch}, worktree ${saved.worktreePath}, commits and recovery evidence.${parsed.cancelled ? "" : " No Git, worktree or file changes were made."}`,
      `  restore: seshx restore --session ${saved.id}${abandonment.previousStatus === "active" ? "" : ` (returns it to ${abandonment.previousStatus})`}`,
      ...(parsed.cancelled ? await releaseCancelledLeftovers(saved) : []),
    ]),
  );
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * BYT-249, BYT-260: after `abandon --cancelled`, the session's staging commit
 * is kept as a ref and taken off the staging branch when nothing else there
 * is beyond the target, and the repository lock and build-queue entries its
 * dead processes left are released, with an unfinished merge in the shared
 * integration worktree saved and aborted first (lock.ts). Staging moves only
 * while the repository lock keeps integrations out: under the dead lock
 * before it is removed, or under a lock taken for the move. Each cleanup, and
 * anything kept, is one line of the output.
 */
export async function releaseCancelledLeftovers(
  session: Session,
): Promise<string[]> {
  const lines: string[] = [];
  if (session.recoveryBundle)
    lines.push(
      `  kept: recovery bundle ${session.recoveryBundle.path} (${session.recoveryBundle.state})`,
    );
  const shared = await sharedIntegrationWorktree(session);
  const ownWorktree = session.integrationWorktreePath;
  if (ownWorktree && ownWorktree !== shared && (await pathExists(ownWorktree)))
    lines.push(
      `  kept: recovery worktree ${ownWorktree}${(await hasMergeInProgress(ownWorktree).catch(() => false)) ? " with its unfinished merge" : ""}`,
    );
  const lockPath = join(runtimePaths().locks, `${session.repositoryId}.lock`);
  const owner = await readLockMetadata(lockPath);
  const ownsDeadLock =
    owner?.sessionId === session.id &&
    owner.hostname === hostname() &&
    !isProcessAlive(owner.pid);

  let plan: StagingPlan = { kind: "none" };
  let ref: string | undefined;
  if (session.integratedCommit) {
    try {
      const config = await readConfig(true);
      const repository = sessionRepository(config, session);
      if (repository) {
        ref = await preserveStagingCommit(session, repository.path);
        lines.push(
          `  kept: staging commit ${session.integratedCommit} as ${ref}`,
        );
      }
      plan = await planCancelledStaging(
        session,
        config,
        ownsDeadLock && (await hasMergeInProgress(shared).catch(() => false)),
      );
    } catch (error) {
      plan = {
        kind: "refuse",
        refusal: {
          reason: `its staging commit ${session.integratedCommit} could not be kept or checked: ${errorText(error)}`,
          fix: "Run seshx reconcile to check the staging branch.",
        },
      };
    }
    if (plan.kind === "refuse")
      lines.push(
        `  kept: staging branch unchanged: ${plan.refusal.reason}. Fix: ${plan.refusal.fix}`,
      );
    else if (plan.kind === "none" && plan.note)
      lines.push(`  kept: ${plan.note}`);
  }
  // Errors become a kept line, so the dead lock is still released.
  const rewind = async (): Promise<string[]> => {
    if (plan.kind !== "rewind" || !ref) return [];
    try {
      return [await rewindStaging(plan, ref)];
    } catch (error) {
      return [`  kept: ${errorText(error)}`];
    }
  };
  const report = (line: string) =>
    line.startsWith("  ") ? line : `  cleanup: ${line}`;

  if (ownsDeadLock) {
    try {
      for (const line of await reclaimFinishedOwnerLock(
        lockPath,
        owner,
        await describeLockOwner(session.id),
        shared,
        rewind,
      ))
        lines.push(report(line));
    } catch (error) {
      lines.push(`  kept: ${errorText(error)}`);
    }
  } else if (plan.kind === "rewind") {
    try {
      const lock = await acquireRepoLock(
        session.repositoryId,
        session.id,
        0,
        shared,
        true,
        "move the staging branch off a cancelled session's work",
      );
      try {
        lines.push(...(await rewind()).map(report));
      } finally {
        await releaseRepoLock(lock);
      }
    } catch (error) {
      lines.push(`  kept: ${errorText(error)}`);
    }
  }
  try {
    const queue = await releaseFinishedSessionEntries(session.id);
    lines.push(...queue.released.map((line) => `  cleanup: ${line}`));
    lines.push(
      ...queue.kept.map(
        (entry) =>
          `  kept: build queue entry ${entry.id} (pid ${entry.pid}): ${entry.why ?? "not released"}`,
      ),
    );
  } catch (error) {
    lines.push(
      `  kept: build queue entries could not be checked: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return lines;
}

/** What a superseded close verified, kept, and no longer reports. */
async function supersededLines(
  session: Session,
  superseding: NonNullable<SessionAbandonment["supersededBy"]>,
): Promise<string[]> {
  const lines = [
    `  superseded by: ${superseding.sessionId} (promoted ${superseding.promotedCommit}, reachable from ${superseding.targetBranch} at ${superseding.targetHead})`,
  ];
  if (session.recoveryBundle)
    lines.push(
      `  recovery bundle kept: ${session.recoveryBundle.path} (${session.recoveryBundle.state})`,
    );
  if (session.integrationWorktreePath)
    lines.push(
      `  integration worktree kept: ${session.integrationWorktreePath}`,
    );
  const followUps = session.rolloutFollowUps ?? [];
  if (followUps.length) {
    const other = await readSession(superseding.sessionId).catch(
      () => undefined,
    );
    const theirs = new Set(other?.rolloutFollowUps ?? []);
    const missing = followUps.filter((item) => !theirs.has(item));
    lines.push(
      `  rollout follow-ups: this session's ${followUps.length} are no longer reported; ${superseding.sessionId} records ${theirs.size}.`,
    );
    if (missing.length)
      lines.push(
        `  Check that ${superseding.sessionId} or the repository's task tracking covers each of these, which it does not record verbatim:`,
        ...missing.map((item) => `    - ${item}`),
      );
  }
  return lines;
}

async function batchAbandonCommand(parsed: AbandonArguments): Promise<void> {
  const reason =
    parsed.reason === undefined
      ? undefined
      : validateAbandonReason(parsed.reason);
  const plan = await planBatchAbandon({
    ...(parsed.repo !== undefined ? { repo: parsed.repo } : {}),
    ...(parsed.idleDays !== undefined ? { idleDays: parsed.idleDays } : {}),
    ...(parsed.buckets !== undefined ? { buckets: parsed.buckets } : {}),
    includeUnsaved: parsed.includeUnsaved,
  });
  const lines = batchPlanLines(plan, parsed.apply, reason);
  if (!parsed.apply) {
    lines.push(
      "",
      ...(plan.selected.length
        ? [
            `Nothing was changed. To abandon the ${plan.selected.length} session(s) listed above, run:`,
            `  ${batchApplyCommand(plan, reason)}`,
            "--apply audits again and lists what it will close. Each session is rechecked under its record lock immediately before it is closed, and skipped if it changed.",
          ]
        : ["Nothing was changed; no sessions would be abandoned."]),
    );
    process.stdout.write(terminalLines(lines));
    return;
  }
  if (!plan.selected.length) {
    lines.push("", "Nothing to abandon; nothing was changed.");
    process.stdout.write(terminalLines(lines));
    return;
  }
  process.stdout.write(terminalLines(lines));
  const outcome = await applyBatchAbandon(plan, reason!);
  process.stdout.write(terminalLines(batchOutcomeLines(outcome)));
  if (outcome.skipped.length) process.exitCode = 1;
}

function batchPlanLines(
  plan: BatchAbandonPlan,
  apply: boolean,
  reason: string | undefined,
): string[] {
  const filters = [
    ...(plan.repo !== null ? [`repository ${plan.repo}`] : []),
    ...(plan.idleDays !== null
      ? [`idle at least ${plan.idleDays} day(s)`]
      : []),
  ];
  const lines = [
    apply
      ? "Batch abandon: closing the sessions below. Each is rechecked under its record lock first."
      : "Batch abandon preview (read-only; nothing was changed)",
    LIVENESS_NOTICE,
    "Confirm with each session's owner before closing it.",
    `Runtime: ${runtimePaths().root}`,
    `Filters: ${filters.length ? filters.join("; ") : "none"}`,
    `Selected buckets: ${plan.buckets.map((bucket) => AUDIT_BUCKET_LABELS[bucket]).join(", ")}${plan.explicitBuckets ? "" : plan.includeUnsaved ? " (default plus --include-unsaved)" : " (default)"}`,
    ...(reason !== undefined ? [`Reason: ${reason}`] : []),
    "",
    `${apply ? "Sessions to abandon" : "Would abandon"}: ${plan.selected.length}`,
  ];
  for (const { audit } of plan.selected) {
    lines.push("", ...auditLines(audit));
    if (needsIncludeUnsaved(audit))
      lines.push(
        "  unsaved work: included only because --include-unsaved was given. The work stays in its branch and worktree.",
      );
  }
  lines.push("", `Left alone: ${plan.excluded.length}`);
  for (const { audit, reason: why } of plan.excluded)
    lines.push(
      `  ${audit.sessionId}  [${AUDIT_BUCKET_LABELS[audit.bucket]}]  ${why}`,
    );
  lines.push(
    "",
    `Buckets of matching sessions: ${AUDIT_BUCKETS.map((bucket) => `${AUDIT_BUCKET_LABELS[bucket]} ${plan.counts[bucket]}`).join(", ")}`,
  );
  return lines;
}

function batchApplyCommand(
  plan: BatchAbandonPlan,
  reason: string | undefined,
): string {
  const words = ["seshx", "abandon", "--all"];
  if (plan.repo !== null) words.push("--repo", shellWord(plan.repo));
  if (plan.idleDays !== null) words.push("--idle-days", String(plan.idleDays));
  if (plan.explicitBuckets) words.push("--bucket", plan.buckets.join(","));
  if (plan.includeUnsaved) words.push("--include-unsaved");
  words.push("--apply", "--reason", reason ? shellWord(reason) : '"..."');
  return words.join(" ");
}

function shellWord(value: string): string {
  // Windows shells take a path's backslashes literally. Paths cannot contain
  // double quotes there; other text uses PowerShell's single quotes.
  if (process.platform === "win32")
    return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(value)
      ? value
      : value.includes('"')
        ? `'${value.replace(/'/g, "''")}'`
        : `"${value}"`;
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The closed and skipped sessions, as printed by `abandon --all --apply`. */
export function batchOutcomeLines(outcome: BatchAbandonOutcome): string[] {
  const lines = ["", `Closed: ${outcome.closed.length}`];
  for (const { session, audit, warning } of outcome.closed) {
    lines.push(
      `  ${session.id}  [${AUDIT_BUCKET_LABELS[audit.bucket]}]  abandoned at ${session.abandonment!.abandonedAt}; restore: seshx restore --session ${session.id}`,
    );
    if (warning) lines.push(`    warning: ${warning}`);
  }
  lines.push("", `Skipped: ${outcome.skipped.length}`);
  for (const { sessionId, reason, audit } of outcome.skipped) {
    lines.push(`  ${sessionId}  ${reason}`);
    if (audit)
      lines.push(
        `    recheck: [${AUDIT_BUCKET_LABELS[audit.bucket]}] ${audit.evidence.join("; ")}`,
      );
  }
  lines.push(
    "",
    "Preserved: every branch, worktree, uncommitted file, commit, recovery bundle and ref, incident and lock. Only the closed sessions' records changed.",
    ...(outcome.skipped.length
      ? [
          "Skipped sessions were not changed. Review them with seshx sessions audit.",
        ]
      : []),
  );
  return lines;
}

export async function restoreCommand(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== "--session")
    throw new Error(restoreUsage);
  const sessionId = sessionIdOption(args[1], restoreUsage);
  const session = await restoreSession(sessionId);
  const restored = session.abandonmentHistory!.at(-1)!;
  process.stdout.write(
    terminalLines([
      `Restored ${session.id} to ${session.status}.`,
      `  abandoned: ${restored.abandonedAt} (bucket ${restored.bucket}); reason: ${restored.reason}`,
      `  branch: ${session.branch}`,
      ...(session.coordinator
        ? [
            `  coordinator: ${session.coordinator.cliPath} (use it for this session's lifecycle commands)`,
          ]
        : []),
      ...(session.status === "active"
        ? []
        : [
            `  recovery: its preserved integration is unchanged; continue it with seshx resume --session ${session.id}`,
          ]),
      `Continue task in: ${session.worktreePath}`,
    ]),
  );
}
