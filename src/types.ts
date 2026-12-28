import type { ProgressDeclaration } from "./test-counter.js";

export type Command = [string, ...string[]];

export interface ValidationCommandSpec {
  name?: string;
  command: Command;
  /** How the check reports test counts (checks.json `progress`). */
  progress?: ProgressDeclaration;
  resources?: {
    shared?: string[];
    exclusive?: string[];
  };
  failure?: {
    classification?: "transient";
    maxAttempts?: number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
  };
}

export type ValidationCommand = Command | ValidationCommandSpec;

export interface ParallelCommandGroup {
  parallel: ValidationCommand[];
}

export type ValidationStep = ValidationCommand | ParallelCommandGroup;

export interface ValidationTier {
  name: string;
  paths: string[];
  sourceValidationCommands: ValidationStep[];
  integrationValidationCommands: ValidationStep[];
  bypassIntegrationWorktree?: boolean;
  /**
   * Lightweight checks only: run this tier's commands at once, without waiting
   * for or holding a build queue slot. Never for builds or test suites.
   */
  bypassBuildQueue?: boolean;
  /**
   * Asserts that changes confined to this tier's paths cannot change other
   * validation commands' results. When the merged integration tree differs
   * from a session's validated source tree only in this tier's paths, the
   * tier's integration commands run on the merged tree and the session's
   * source results are reused for its other integration commands.
   */
  reuseSourceValidationOnTargetMove?: boolean;
}

export interface RepositoryConfig {
  path: string;
  gitCommonDir: string;
  defaultBranch: string;
  integrationBranch: string;
  targetBranch?: string;
  promotion?: PromotionConfig;
  /** Runtime-only inherited global policy; never persisted per repository. */
  globalDefaultTargetBranch?: string;
  /** Runtime-only inherited global PR participants; never persisted per repository. */
  globalDefaultPromotion?: DefaultPromotionConfig;
  /**
   * Runtime-only: the include file this registration came from (its 1-based
   * position and resolved path). Absent for local registrations.
   */
  includedFrom?: { number: number; path: string };
  gpgProgram?: string;
  setupCommands: Command[];
  setupCommandPolicy?: "advisory" | "required";
  /**
   * Quick setup only (such as a warm-cache frozen-lockfile install): run every
   * setupCommands entry without a build queue slot. A sibling key, not an
   * object form, so older coordinators keep running plain argument arrays.
   */
  setupBypassBuildQueue?: boolean;
  sourceValidationCommands: ValidationStep[];
  integrationValidationCommands: ValidationStep[];
  validationTiers?: ValidationTier[];
  /**
   * Extra path patterns (validation tier `paths` syntax) whose change can
   * alter validation; `seshx adopt` flags them in `adopt.validationFiles`
   * beside its built-in patterns.
   */
  validationFilePaths?: string[];
  postIntegrationCommands: Command[];
  conflictInstructions: string;
  validationCache?: "off" | "session" | "repository";
  /**
   * BYT-444: when failing test files the session did not change fail their
   * rerun too, run them on a clean checkout of the target tip to tell
   * "already failing on the target" from "fails only with this change".
   * On when omitted.
   */
  targetCheck?: boolean;
  /**
   * BYT-444: how many more times source validation runs the test files the
   * session changed, after the command that ran them passed, to catch flaky
   * tests before handoff. 2 when omitted; 0 turns it off.
   */
  changedTestRepeats?: number;
  /** Overrides the global integrationBatching defaults for this repository. */
  integrationBatching?: IntegrationBatchingConfig;
}

/**
 * Batching of sessions that wait to integrate at the same time. Omitted keys
 * fall back to the global value, then to enabled with at most 8 sessions.
 */
export interface IntegrationBatchingConfig {
  enabled?: boolean;
  /** Sessions merged into one candidate, including its leader (1-64). */
  maxSessions?: number;
}

export type PromotionConfig =
  | { type: "none" }
  | {
      type: "pull-request";
      mode?: "shared-target" | "session-branch";
      productionBranch?: string;
      remote?: string;
      reviewers?: string[];
      assignees?: string[];
    };

export interface DefaultPromotionConfig {
  reviewers?: string[];
  assignees?: string[];
}

/** When a delivery policy counts a session's work as landed. */
export type DeliveryCompletion =
  "local" | "target-pushed" | "production-merged";

/**
 * The delivery rule `begin` resolved from a `sesh-integrator/delivery-policy@1`
 * file and recorded on the session. `integrate` and `resume` use it instead of
 * the repository's `targetBranch` and `promotion`; policy changes affect only
 * new sessions.
 */
export interface SessionDelivery {
  /** The policy's optional `version`, or null. */
  version: string | null;
  /** SHA-256 (lowercase hex) of the policy file bytes read by `begin`. */
  sha256: string;
  /** Lowercase GitHub `owner/name` the rule was resolved for. */
  repository: string;
  targetBranch: string;
  /** Normalized: pull-request rules always carry mode, productionBranch and remote. */
  promotion: PromotionConfig;
  completion: DeliveryCompletion;
  /** Whether a `repositories` entry matched or only `defaults` applied. */
  source: "repository" | "defaults";
}

export interface Config {
  /** Canonical Git common directories, independent of registration. */
  disabledRepositories?: string[];
  lockWaitSeconds: number;
  /** Legacy alias for harnessCommands.codex. */
  codexCommand?: string;
  harnessCommands?: Partial<Record<import("./harness.js").Harness, string>>;
  conflictResolutionMode?: "current-session" | "nested-agent" | "nested-codex";
  defaultTargetBranch?: string;
  defaultPromotion?: DefaultPromotionConfig;
  /** Delivery policy used by `begin` when `--policy-file` is not given. */
  deliveryPolicyFile?: string;
  /** Defaults for every repository; repository settings override them. */
  integrationBatching?: IntegrationBatchingConfig;
  /** Files of shared settings and registrations; local values override them. */
  include?: ConfigInclude[];
  repositories: RepositoryConfig[];
  /** Runtime-only result of loading `include`; never persisted. */
  includeReports?: IncludeReport[];
  /**
   * Runtime-only: top-level settings taken from an include because
   * `config.json` does not set them, with the value as loaded. `writeConfig`
   * leaves an unchanged one out of `config.json`.
   */
  includedSettings?: Map<string, { number: number; value: unknown }>;
}

/** One `include` entry: a file of shared settings and registrations, and its values. */
export interface ConfigInclude {
  /** Absolute, `~`-relative, or relative to the runtime directory. */
  path: string;
  /** Values for `{{name}}` placeholders in the file's string values. */
  vars?: Record<string, string>;
}

/** What loading one `include` entry produced. */
export interface IncludeReport {
  /** 1-based position in `include`. */
  number: number;
  /** The entry's path as written (empty when it has none). */
  path: string;
  /** The absolute file path, when the entry's path is usable. */
  resolvedPath?: string;
  /** Why none of this include's registrations were loaded. */
  error?: string;
  /** Registration paths in use from this include. */
  loaded: string[];
  /**
   * Registration paths replaced by a local registration or a later include.
   * `identical` is set for a local registration equal to the included one.
   */
  overridden: { path: string; by: "local" | number; identical?: boolean }[];
  /** Registration paths skipped because their checkout does not exist yet. */
  missingCheckouts: string[];
  /** What happened to each top-level setting this include sets. */
  settings?: IncludedSettingReport[];
  /** Top-level keys the file has that are neither settings nor `repositories`. */
  ignoredKeys?: string[];
}

/** One top-level setting from an include file. */
export interface IncludedSettingReport {
  key: string;
  /**
   * `used`: in effect. `include`: a later include sets it. `cleared`: this
   * last include sets it to `null`, removing earlier includes' value.
   * `local-same` / `local-differs`: `config.json` sets it to the same / a
   * different value.
   */
  outcome: "used" | "include" | "cleared" | "local-same" | "local-differs";
  /** The later include, for `include`. */
  by?: number;
}

export type SessionStatus =
  | "active"
  | "ready"
  | "validation_pending"
  | "promotion_pending"
  | "succeeded"
  | "no_changes"
  | "abandoned"
  | "needs_review";

export type RolloutDisposition = "none" | "applied" | "automated" | "manual";

export type TaskStatus =
  "pending" | "in_progress" | "completed" | "blocked" | "skipped";

export interface SessionTask {
  /** Stable identifier, independent of the task's position in the list. */
  id: number;
  title: string;
  description?: string;
  status: TaskStatus;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CoordinatorIdentity {
  buildId: string;
  version: string;
  stateContract: number;
  recoveryContract: number;
  cliPath: string;
}

/** A failed remote replay that resume rebuilt on a newer remote target. */
export interface RemoteRecoveryRefresh {
  /** Remote target commit the failed replay merged. */
  fromCommit: string;
  /** Newer remote target commit, descended from `fromCommit`. */
  toCommit: string;
  refreshedAt: string;
  /** Worktree still holding the failed replay's uncommitted merge. */
  preservedWorktree: string;
  /** Worktree holding the rebuilt replay. */
  worktree: string;
  /** The validation failure of the preserved replay, when recorded. */
  validationFailure?: ValidationFailureRecord;
}

/** An unpushed local target promotion moved back to a commit the remote holds. */
export interface WithdrawnLocalPromotion {
  /** Session whose unpushed promotion the target held. */
  sessionId: string;
  /** Local target commit withdrawn, still kept under `preservedRef`. */
  fromCommit: string;
  /** Commit the local target was restored to, already on the remote. */
  toCommit: string;
  withdrawnAt: string;
  /** `remote_replay`: at the start of the owner's replay; `diverged_target`: by a later integration. */
  reason: "remote_replay" | "diverged_target";
  preservedRef: string;
  /** The integration staging branch moved back with the target. */
  stagingRestored: boolean;
}

export interface LocalTargetRecovery {
  baseCommit: string;
  targetCommit: string;
  stagingBefore: string;
  worktree: string;
  resolvedCommit?: string;
  resultCommit?: string;
  /**
   * Set when `resume` rebuilt this attempt because the local target advanced
   * past a snapshot that had failed validation: the target commit that stale
   * snapshot merged, the target commit this attempt merges, and when.
   */
  rebuild?: LocalTargetRebuild;
}

export interface LocalTargetRebuild {
  previousTargetCommit: string;
  targetCommit: string;
  rebuiltAt: string;
}

/**
 * One automatic re-integration by `integrate` or `resume`: the target moved
 * past the commit a validated integration was built on before it could be
 * promoted, so the integration was merged onto the newer target and fully
 * revalidated in a local target recovery.
 */
/**
 * BYT-277: a merge of the moved target branch into the session's source
 * branch while the task was still running (`seshx catch-up`).
 */
export interface TargetCatchUp {
  targetBranch: string;
  /** Target commit merged into the source branch. */
  targetCommit: string;
  /** Session base before this merge: its start commit or the previous catch-up's target commit. */
  previousBase: string;
  /** New target commits the merge brought in. */
  commitCount: number;
  /** Files the session changed that those commits also changed. */
  overlap: string[];
  /** Files that conflicted; resolved before `catch-up --continue` committed the merge. */
  conflictedFiles: string[];
  startedAt: string;
  /** Set once the merge commit exists. */
  mergeCommit?: string;
  mergedAt?: string;
}

export interface TargetReintegration {
  /** 1-based attempt within the command run that made it. */
  attempt: number;
  /** Target commit the earlier integration was validated against. */
  previousTargetCommit: string;
  /** Target commit the re-integration merges. */
  targetCommit: string;
  /** The validated integration that could not be promoted. */
  validatedCommit: string;
  reintegratedAt: string;
}

/**
 * Where an adopted session's work came from: a remote branch written
 * elsewhere, such as in a cloud sandbox, and brought in by `seshx adopt`.
 * Validation that ran there is never trusted; the session's own local
 * `validate` and integration checks decide.
 */
/** Whether the source worktree's setup commands last succeeded, and for which inputs. */
export interface SessionSetup {
  state: "succeeded" | "failed";
  /** Digest of package.json and lockfiles the setup ran against, when present. */
  inputs?: string;
  recordedAt: string;
  /** Failure message (command, exit code and output tail) when state is failed. */
  error?: string;
  /** Set when validate or integrate reran setup before validating. */
  retry?: {
    reason: string;
    at: string;
    state: "succeeded" | "failed";
  };
}

export interface SessionAdoption {
  remote: string;
  branch: string;
  /** Remote branch head commit whose net diff was adopted. */
  headSha: string;
  /** The pull request adopt was given, when it was given one. */
  pullRequestUrl?: string;
  /** Merge base of the head and the target; the session starts here. */
  baseCommit: string;
  /** Commits on the branch that were not in the target. */
  commitCount: number;
  fetchedAt: string;
  /** The single local commit carrying the net diff, once created. */
  adoptedCommit?: string;
  /**
   * Net-diff paths that can alter what validation runs, sorted; empty when
   * none. Flagged only: adoption still validates and integrates.
   */
  validationFiles?: string[];
}

/**
 * Why and when a session was abandoned. Abandoning changes only the session
 * record; branches, worktrees, commits and recovery evidence stay in place.
 */
export interface SessionAbandonment {
  abandonedAt: string;
  /** User-supplied explanation; never a secret value. */
  reason: string;
  /**
   * Status restored by `seshx restore`: `active`, or `needs_review` or
   * `validation_pending` for a recovery session closed as superseded.
   */
  previousStatus: SessionStatus;
  /** Audit bucket and evidence observed immediately before abandoning. */
  bucket: string;
  evidence: string[];
  /** Whether `--include-unsaved` was required and given. */
  includedUnsaved?: boolean;
  /**
   * The successfully promoted session in the same repository whose work
   * replaces this one, verified on the target when abandoning.
   */
  supersededBy?: {
    sessionId: string;
    promotedCommit: string;
    targetBranch: string;
    /** Target head the promoted commit was verified against. */
    targetHead: string;
  };
  /** Set when the abandonment is moved to the history by a restore. */
  restoredAt?: string;
}

/**
 * BYT-512: a failed integration set aside by `seshx reopen`, which returned
 * the session to `active` so new commits can fix it. Its evidence is kept.
 */
export interface SessionReopening {
  reopenedAt: string;
  /** User-supplied explanation; never a secret value. */
  reason: string;
  previousStatus: SessionStatus;
  readyCommit: string;
  readyAt?: string;
  completionSummary?: string;
  validationFailure?: ValidationFailureRecord;
  latestError?: string;
  /** The failed attempt's recovery bundle, archived. */
  recoveryBundle?: RecoveryBundlePointer;
  integrationWorktreePath?: string;
  /**
   * What reopening did to that worktree: `merge-aborted` (its merge of the
   * ready commit), `removed` (a clean detached session-owned worktree),
   * `unchanged` or `absent`.
   */
  integrationWorktree: "merge-aborted" | "removed" | "unchanged" | "absent";
}

export interface Session {
  coordinator?: CoordinatorIdentity;
  recoveryCoordinator?: CoordinatorIdentity;
  localTargetRecovery?: LocalTargetRecovery;
  localTargetRecoveryHistory?: LocalTargetRecovery[];
  /** Automatic re-integrations onto a target that moved before promotion. */
  targetReintegrations?: TargetReintegration[];
  /** BYT-277: merges of the moved target into the source branch, oldest first. */
  targetCatchUps?: TargetCatchUp[];
  /** BYT-277: a catch-up merge stopped on conflicts, waiting for `catch-up --continue`. */
  pendingTargetCatchUp?: TargetCatchUp;
  /**
   * Staging commit when a detached integration worktree was created (all
   * zeros when staging did not exist); the staging ref advances from it.
   */
  integrationStagingBefore?: string;
  /** Missing in legacy sessions means Codex. */
  harness?: import("./harness.js").Harness;
  id: string;
  closedAt?: string;
  satisfiedBySessionId?: string;
  tasks?: SessionTask[];
  tasksUpdatedAt?: string;
  /**
   * Heartbeat set under the session record lock whenever a lifecycle or
   * `tasks` command records work. Read-only commands never set it. Missing in
   * records written only by older coordinators; never backfilled.
   */
  lastActivityAt?: string;
  /** Present only while the status is `abandoned`. */
  abandonment?: SessionAbandonment;
  /** Earlier abandonments undone by `seshx restore`, oldest first. */
  abandonmentHistory?: SessionAbandonment[];
  /** BYT-512: failed integrations `seshx reopen` set aside, oldest first. */
  reopenings?: SessionReopening[];
  status: SessionStatus;
  repositoryPath: string;
  repositoryId: string;
  worktreePath: string;
  launchWorktreePath?: string;
  managedSourceWorktree?: boolean;
  branch: string;
  startCommit: string;
  integrationCommitAtStart: string | null;
  startedAt: string;
  taskSummary: string;
  dependsOn: string[];
  /** Delivery rule recorded by `begin` from a delivery policy; absent without one. */
  delivery?: SessionDelivery;
  /** Provenance recorded by `seshx adopt`; absent for ordinary sessions. */
  adoption?: SessionAdoption;
  /** Outcome of the source worktree's setup commands (dependency install). */
  setup?: SessionSetup;
  readyCommit?: string;
  readyAt?: string;
  completionSummary?: string;
  rolloutDisposition?: RolloutDisposition;
  rolloutFollowUps?: string[];
  validationTier?: string;
  changedPaths?: string[];
  sourceValidatedAt?: string;
  sourceValidatedCommit?: string;
  sourceValidatedTree?: string;
  validationCacheEntries?: ValidationCacheEntry[];
  validationFailure?: ValidationFailureRecord;
  /** Validation commands never run again on the same tree without `--retry`. */
  failedValidations?: FailedValidation[];
  /** Failing tests in files the session did not change that passed on rerun. */
  validationReruns?: ValidationRerun[];
  integratedCommit?: string;
  integratedAt?: string;
  targetBranch?: string;
  targetCommitBeforeIntegration?: string;
  promotedCommit?: string;
  promotedAt?: string;
  pullRequestUrl?: string;
  remotePromotedAt?: string;
  remoteRecoveryCommit?: string;
  /**
   * Session-owned detached worktree replaying the validated commit on a moved
   * remote target, used when the shared integration worktree is not exactly
   * clean at that commit. Absent when the shared worktree was used.
   */
  remoteRecoveryWorktree?: string;
  remoteRecoveryBaseline?: string;
  /**
   * Automatic replays on a moved remote target over the whole session. A
   * record only: each run has its own limit, so resume can try again.
   */
  remoteRecoveryAttempts?: number;
  /**
   * Failed remote replays rebuilt on a newer remote target by resume, oldest
   * first. Refreshes do not count as remote recovery attempts.
   */
  remoteRecoveryRefreshHistory?: RemoteRecoveryRefresh[];
  /**
   * A validated remote replay committed but not yet pushed. The local target
   * moves to it only after the push succeeds (BYT-413).
   */
  remoteReplayCommit?: string;
  /**
   * Unpushed local target promotions moved back off the target, so a later
   * session does not find the target diverged from its remote (BYT-413).
   */
  withdrawnLocalPromotions?: WithdrawnLocalPromotion[];
  recoveryPhase?:
    | "merge"
    | "post_integration"
    | "promotion"
    | "pull_request"
    | "remote_promotion"
    | "local_target";
  latestError?: string;
  conflictPromptPath?: string;
  conflictIntegrationHead?: string;
  integrationWorktreePath?: string;
  integrationWorktreeDetached?: boolean;
  awaitingConflictResolution?: boolean;
  waitingForLock?: boolean;
  /**
   * Written by a batching-aware `integrate` process while it waits for the
   * repository lock. Older coordinators never write it, so their waiting
   * sessions are never claimed into a batch.
   */
  integrationWait?: IntegrationWaiter;
  /** The latest integration batch this session led or joined. */
  integrationBatch?: IntegrationBatchMembership;
  /** Earlier batch memberships, oldest first. */
  integrationBatchHistory?: IntegrationBatchMembership[];
  postIntegrationResults?: CommandExecutionResult[];
  gitBaseline?: GitObservation;
  recoveryBundle?: RecoveryBundlePointer;
  latestIncidentId?: string;
}

export interface IntegrationWaiter {
  /** Batch protocol version the waiting process understands. */
  batching: 1;
  pid: number;
  hostname: string;
  since: string;
}

/**
 * How a session took part in an integration batch.
 * - `batched`: merged into a validated combined candidate; the session status
 *   reports its promotion result.
 * - `isolated`: integrated alone by the leader after a combined validation
 *   failed; the session status reports that result.
 * - `excluded`: its merge conflicted with the batch; it integrates alone.
 * - `released`: the batch ended without integrating it; it integrates itself.
 */
export interface IntegrationBatchMembership {
  id: string;
  leaderSessionId: string;
  role: "leader" | "member";
  joinedAt: string;
  /** Sessions merged into the latest candidate this session was part of, in merge order. */
  members: string[];
  outcome?: "batched" | "isolated" | "excluded" | "released";
  reason?: string;
  /** Validated staging commit shared by every member of the candidate. */
  stagingCommit?: string;
  validationTier?: string;
  resolvedAt?: string;
}

export interface Incident {
  version: 1;
  id: string;
  sessionId: string;
  repositoryId: string;
  createdAt: string;
  status: SessionStatus;
  phase?: Session["recoveryPhase"];
  fingerprint: string;
  category: string;
  confidence: "high" | "medium" | "low";
  diagnosis: string;
  proposedFix: string;
  fixScope: "instructions" | "project" | "environment" | "user-state";
  /** `known`: a failure with a fixed diagnosis (a build-queue wait timeout), not investigated. */
  investigationSource: "agent" | "fallback" | "known";
  investigationError?: string;
  /**
   * Files the failure names (failing test files and failure locations),
   * split by whether this session's commits changed them. Absent when the
   * failure names no file or the session's changes could not be read.
   * `unknown`: files whose reported name fits a changed file but could be
   * another one; present only when there are any.
   */
  failingFiles?: {
    changedBySession: string[];
    notChangedBySession: string[];
    unknown?: string[];
  };
  error: string;
  evidence: {
    readyCommit?: string;
    integratedCommit?: string;
    integrationWorktreePath?: string;
    conflictPromptPath?: string;
    validationFailure?: ValidationFailureRecord;
  };
}

export interface RecoveryBundlePointer {
  version: 1;
  attemptId: string;
  path: string;
  manifestHash: string;
  state: "open" | "archived";
  createdAt: string;
  archivedAt?: string;
}

export interface RecoverySnapshot {
  kind:
    | "conflict-index"
    | "merged-tree"
    | "staging-commit"
    | "validation"
    | "local-target";
  localTarget?: LocalTargetRecovery;
  sequence: number;
  createdAt: string;
  ref?: string;
  object?: string;
  indexFile?: string;
  indexHash?: string;
  validation?: {
    outcome: "passed" | "failed";
    tree: string;
    failure?: ValidationFailureRecord;
  };
}

export interface RecoveryBundleManifest {
  version: 1;
  sessionId: string;
  attemptId: string;
  repositoryId: string;
  createdAt: string;
  baseCommit: string;
  sourceCommit: string;
  targetCommit: string;
  refs: { base: string; source: string; target: string; rollout: string };
  rollout: { disposition: RolloutDisposition; followUps: string[] };
  snapshots: RecoverySnapshot[];
  archivedAt?: string;
  previousManifestHash?: string;
}

/** A validation command that reached a failing verdict on an exact tree. */
export interface FailedValidation {
  tree: string;
  command: Command;
  fingerprint: string;
  phase: "source" | "integration";
  failedAt: string;
  message: string;
  logPath?: string;
  /** The `--retry` reason this failure was last run again for. */
  retryReason?: string;
}

export interface ValidationFailureRecord {
  phase: "source" | "integration";
  command: Command;
  classification: "transient" | "unclassified";
  attempts: number;
  maxAttempts: number;
  exhausted: boolean;
  sharedResources: string[];
  exclusiveResources: string[];
  failedAt: string;
  message: string;
  /** Exit code of the failed command; absent when it could not be run. */
  exitCode?: number;
  /** The command was killed by a signal, so it reached no verdict. */
  interrupted?: true;
  /** Bounded, best-effort secret-redacted tail of the failed command output. */
  outputTail?: { stdout: string; stderr: string; truncated: boolean };
  /** Full redacted output under the runtime logs directory. */
  logPath?: string;
  /** Why the full log could not be written; the tail is still recorded. */
  logError?: string;
  /** Failing test names parsed from the output, when the runner reports them. */
  failingTests?: string[];
  /** First error line of the output. */
  firstErrorLine?: string;
  /** "file:line" locations named in the output, test files first. */
  failureLocations?: string[];
  /** Shared build queue load when the failure was recorded. */
  queueLoad?: QueueLoadNote;
  /**
   * The one rerun of failing test files this session did not change, when it
   * ran and did not pass. The fields above describe the first run.
   */
  unchangedFileRerun?: {
    command: Command;
    files: string[];
    /** "failed": non-zero exit; "unconfirmed": exit 0 without naming every file. */
    outcome: "failed" | "unconfirmed";
    exitCode?: number;
    failingTests?: string[];
    firstErrorLine?: string;
    logPath?: string;
    /** BYT-444: the same files on a clean checkout of the target tip. */
    targetCheck?: TargetCheck;
  };
  /**
   * BYT-444: a test file the session changed passed in the command's run and
   * then failed when it ran again on its own: likely flaky.
   */
  changedTestRepeat?: {
    command: Command;
    files: string[];
    /** Which extra run failed (1-based) and how many were planned. */
    run: number;
    runs: number;
    exitCode: number;
    failingTests?: string[];
    firstErrorLine?: string;
    logPath?: string;
  };
}

/**
 * BYT-444: the failing files a session did not change, run on a clean
 * checkout of the target tip after their rerun failed in the session.
 *
 * - `failing-on-target`: they fail there too: already broken (or flaky) on
 *   the target, not caused by this session.
 * - `passing-on-target`: they pass there. With `targetMoved`, the target has
 *   commits the session lacks, which likely carry a fix (`seshx catch-up`);
 *   without, they fail only with this session's change.
 * - `unconfirmed`: exit 0 without showing that every file ran.
 * - `not-run`: the check could not run (`reason` says why); the failure
 *   blocks as before.
 */
/** Runs `command` (limited to `files`) on a clean checkout of the target tip. */
export type TargetCheckRunner = (
  command: Command,
  files: string[],
) => Promise<TargetCheck>;

export interface TargetCheck {
  outcome:
    "failing-on-target" | "passing-on-target" | "unconfirmed" | "not-run";
  targetBranch: string;
  /** The target commit checked; null when none could be read. */
  targetCommit: string | null;
  /** The session's base commit. */
  baseCommit: string;
  /** Whether the target tip has commits the session's base lacks. */
  targetMoved: boolean;
  command: Command;
  files: string[];
  exitCode?: number;
  failingTests?: string[];
  firstErrorLine?: string;
  logPath?: string;
  reason?: string;
  checkedAt: string;
}

/**
 * A failing test, in a file the session did not change, that passed when its
 * file was rerun once. Validation passed; the test is likely flaky.
 */
export interface ValidationRerun {
  phase: "source" | "integration";
  /** The validation command whose run failed. */
  command: Command;
  /** The command that reran only the failing files. */
  rerunCommand: Command;
  test: string;
  file: string;
  firstError?: string;
  /** Full output of the failed first run. */
  logPath?: string;
  passedAt: string;
}

export interface QueueLoadNote {
  sampledAt: string;
  /** Running queue entries, counting the failed command when it ran. */
  running?: number;
  /** Waiting queue entries with live owners. */
  waiting?: number;
  capacity?: number | "unlimited";
  /**
   * Lightweight commands running outside the queue (bypassBuildQueue),
   * counting the failed command when it ran without a slot.
   */
  bypassed?: number;
  /** Why the queue could not be inspected. */
  unavailable?: string;
}

export interface GitCommandObservation extends CommandResult {
  args: string[];
}

export interface GitPathObservation {
  path: string;
  tracked: boolean;
  accessible: boolean;
  status: string | null;
  worktreeRaw: string | null;
  indexRaw: string | null;
  indexEntry: string | null;
  contentHash: string | null;
  errors: string[];
}

export interface GitObservation {
  version: 1;
  capturedAt: string;
  head: string;
  commands: {
    status: GitCommandObservation;
    worktreeDiff: GitCommandObservation;
    stagedDiff: GitCommandObservation;
    index: GitCommandObservation;
  };
  paths: GitPathObservation[];
  unscopedErrors: string[];
}

export interface LockMetadata {
  pid: number;
  hostname: string;
  sessionId: string;
  acquiredAt: string;
  startedAt: string;
}

export interface RuntimePaths {
  root: string;
  config: string;
  state: string;
  codexHome: string;
  sessions: string;
  locks: string;
  logs: string;
  worktrees: string;
  sourceWorktrees: string;
  indexes: string;
  performance: string;
  cache: string;
  recoveryBundles: string;
  recoveryWorktrees: string;
  incidents: string;
}

export interface ValidationCacheEntry {
  fingerprint: string;
  tree: string;
  command: Command;
  completedAt: string;
}

export interface SessionIndexEntry {
  version: 1;
  id: string;
  repositoryId: string;
  worktreePath: string;
  status: SessionStatus;
  startedAt: string;
  readyAt?: string;
  integratedAt?: string;
  promotedAt?: string;
  taskSummary: string;
  completionSummary?: string;
  updatedAt: string;
}

export interface CommandResult {
  code: number;
  /** The signal that killed the command, when one did. */
  signal?: string;
  stdout: string;
  stderr: string;
}

export interface CommandExecutionResult {
  command: Command;
  exitCode: number;
  stdout: string;
  stderr: string;
}
