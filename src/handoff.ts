import { checksWithoutTestCounts, withChecks } from "./checks.js";
import {
  QueueCancellation,
  QueueOwnershipUncertain,
} from "./queued-process.js";
import { worktreePaths } from "./worktree-location.js";
import { requireCapabilities } from "./capabilities.js";
import { withCleanup } from "./file-lock.js";
import {
  DELIVERY_STATE_CONTRACT,
  retainCoordinator,
  enrollmentStopped,
  unfinished,
} from "./coordinator.js";
import { runAgent } from "./agent.js";
import { parseHarness, type Harness } from "./harness.js";
import {
  assertRepositoryEnabled,
  isRepositoryDisabled,
  repositoryCommonDir,
} from "./enablement.js";
import { withConfigLock } from "./runtime.js";
import { writeCompletionSummary } from "./completion.js";
import {
  checkTrackedFollowUps,
  readTaskRegister,
} from "./follow-up-tracking.js";
import { access, mkdir, readFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  inspectOwnLeftoverMerge,
  saveAndAbortMerge,
  savedMergeLine,
} from "./stale-merge.js";
import { detectAutoConfig } from "./auto-config.js";
import {
  adoptMovedRegistrationLocked,
  followMovedRegistration,
  followMovedRegistrationLocked,
  missingRegistrationsHint,
  relocateMovedIntegrationWorktree,
} from "./moved-repository.js";
import {
  ensureSourceSetup,
  recordValidationCache,
  runSetupWithCache,
  runSetupWithRetry,
  SetupFailure,
  setupOutcome,
  validationCacheFor,
  withValidationReuse,
} from "./cache.js";
import {
  changedPaths,
  detectDefaultBranch,
  fetchRemoteBranchTip,
  git,
  hasMergeInProgress,
  inspectGit,
  isClean,
  listWorktrees,
  observeGitState,
  refCommit,
  remoteTipSource,
  unmergedFiles,
} from "./git.js";
import {
  acquireRepoLock,
  LockWaitStopped,
  releaseRepoLock,
  type LockHandle,
  type StaleMergeExpectation,
} from "./lock.js";
import {
  batchLockWatcher,
  integrateWaitingBatch,
  integrationWaiter,
  releaseStaleBatchClaim,
  reportBatchResolution,
  resolvedByBatch,
  recordDeferredIncidents,
  type BatchOperations,
  type BatchResult,
  type DeferredIncident,
} from "./integration-batch.js";
import {
  run,
  runCommandList,
  runValidation,
  ValidationFailure,
} from "./process.js";
import {
  assertValidationNotRepeated,
  forgetFailedValidation,
  rememberFailedValidation,
  ValidationAlreadyFailed,
} from "./repeat-validation.js";
import { recordValidationReruns } from "./unchanged-file-rerun.js";
import { targetCheckRunner } from "./target-check.js";
import {
  recoverDivergedTarget,
  withdrawLocalPromotion,
} from "./target-withdrawal.js";
import { failedIncludesText } from "./config-include.js";
import {
  DEFAULT_INTEGRATION_BRANCH,
  abandonedSessionMessage,
  applyGlobalTargetPolicy,
  ensureRuntime,
  findLatestSessionForWorktree,
  finishNoChangesSession,
  makeSessionId,
  readConfig,
  readRepositorySessionIndex,
  readSession,
  readSessions,
  recordSessionActivity,
  repoId,
  runtimePaths,
  writeConfig,
  writeLog,
  writeSession,
} from "./runtime.js";
import {
  bindPerformanceSession,
  measurePhase,
  recordPerformanceMetric,
} from "./performance.js";
import type {
  Command,
  Config,
  GitPathObservation,
  LocalTargetRecovery,
  RepositoryConfig,
  RolloutDisposition,
  Session,
  SessionAdoption,
  SessionDelivery,
  SessionIndexEntry,
  SessionSetup,
} from "./types.js";
import {
  selectValidation,
  sourceValidatedLocally,
  validationQueueBypass,
  type SelectedValidation,
} from "./validation.js";
import {
  planSourceReuse,
  queueBypassWithReuse,
  recordSourceReuseResult,
  reportSourceReuse,
} from "./target-move-reuse.js";
import {
  assessBeginBaseline,
  assessCompletionState,
  type HandoffStateDecision,
} from "./source-state.js";
import { preflightCommitSigning } from "./signing.js";
import {
  ensureGlobalTargetBranch,
  promoteValidatedCommit,
  PromotionBlockedError,
  TargetMovedError,
  targetBranch,
} from "./promotion.js";
import { promoteByPullRequest, pullRequestPromotion } from "./pull-request.js";
import { assertDeliversOnlyOwnWork } from "./delivery-scope.js";
import {
  recordLocalTargetRecovery,
  verifyRecoveryBundle,
  archiveRecoveryBundle,
  ensureRecoveryBundle,
  reconstructRecoveryWorktree,
  recordStagingCommitRecovery,
  recordValidationRecovery,
  snapshotRecoveryState,
} from "./recovery.js";
import { recordIncident, writeIncidentSummary } from "./incident.js";
import {
  deliveryPolicyPath,
  resolveSessionDelivery,
  syncRemote,
  withDelivery,
} from "./delivery-policy.js";
import { syncTargetBranch, type TargetSync } from "./sync-target.js";
import { assertNoPendingCatchUp, sessionBase } from "./session-base.js";

export async function initCommand(): Promise<void> {
  await requireCapabilities();
  const paths = await ensureRuntime();
  process.stdout.write(
    `Initialized sesh-integrator runtime at ${paths.root}\n`,
  );
  process.stdout.write(`Configuration: ${paths.config}\n`);
}

export async function registerCommand(
  pathArgument?: string,
  autoConfig = false,
  setupCommands: Command[] = [],
  movedFrom?: string,
): Promise<RepositoryConfig> {
  const registrationCwd = pathArgument ?? process.cwd();
  if (
    !isRepositoryDisabled(
      await readConfig(true),
      await repositoryCommonDir(registrationCwd),
    )
  )
    await requireCapabilities(registrationCwd, true);
  return withConfigLock(() =>
    registerRepository(pathArgument, autoConfig, setupCommands, movedFrom),
  );
}

async function registerRepository(
  pathArgument: string | undefined,
  autoConfig: boolean,
  setupCommands: Command[],
  movedFrom: string | undefined,
): Promise<RepositoryConfig> {
  const registrationPath = pathArgument ?? process.cwd();
  let context;
  try {
    context = await inspectGit(registrationPath);
  } catch (error) {
    const [inside, head] = await Promise.all([
      run("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: registrationPath,
      }),
      run("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: registrationPath,
      }),
    ]);
    if (
      inside.code === 0 &&
      inside.stdout.trim() === "true" &&
      head.code !== 0
    ) {
      throw new Error(
        "Cannot register a repository with an unborn default branch; create its initial commit first",
      );
    }
    throw error;
  }
  const config = await readConfig();
  // A moved checkout keeps its registration: adopt it before looking it up.
  if (movedFrom) await adoptMovedRegistrationLocked(config, context, movedFrom);
  else await followMovedRegistrationLocked(config, context);
  if (isRepositoryDisabled(config, context.gitCommonDir))
    process.stdout.write(
      "Repository remains disabled; registration does not enable it. Run seshx enable to re-enable it.\n",
    );
  await reportAdoption(context.worktreePath, context.gitCommonDir);
  const existing = config.repositories.find(
    (repo) => repo.gitCommonDir === context.gitCommonDir,
  );
  if (existing?.includedFrom) {
    // Registration writes only local entries, never into an include file.
    const source = `include ${existing.includedFrom.number} (${existing.includedFrom.path})`;
    if (setupCommands.length > 0)
      throw new Error(
        `This repository's registration comes from ${source}. Change its setup commands in that file, or add a local registration with the same path to replace it.`,
      );
    if (!isRepositoryDisabled(config, context.gitCommonDir))
      await ensureGlobalTargetBranch(existing);
    process.stdout.write(
      `Repository already registered by ${source}; nothing written.${autoConfig ? " Auto-configuration skipped: change detected commands in that file, or add a local registration with the same path to replace it." : ""}\n${JSON.stringify(existing, null, 2)}\n`,
    );
    return existing;
  }
  if (existing) {
    if (!isRepositoryDisabled(config, context.gitCommonDir))
      await ensureGlobalTargetBranch(existing);
    configureExplicitSetup(existing, setupCommands);
    if (autoConfig) {
      await autoConfigureRepository(existing);
    }
    if (autoConfig || setupCommands.length > 0)
      await writeConfig(config, "seshx register");
    process.stdout.write(
      `Repository already registered:\n${JSON.stringify(existing, null, 2)}\n`,
    );
    return existing;
  }
  // A local entry would silently replace the registration a failed include
  // might provide once it loads again, so refuse until it does.
  const failed = failedIncludesText(config);
  if (failed)
    throw new Error(
      `Not registering ${context.worktreePath}: ${failed}. A local registration would replace an included one for the same path, so fix or remove that include first (see seshx status).`,
    );
  const repository: RepositoryConfig = {
    path: context.worktreePath,
    gitCommonDir: context.gitCommonDir,
    defaultBranch: await detectDefaultBranch(context.worktreePath),
    integrationBranch: DEFAULT_INTEGRATION_BRANCH,
    setupCommands,
    ...(setupCommands.length > 0
      ? { setupCommandPolicy: "required" as const }
      : {}),
    sourceValidationCommands: [],
    integrationValidationCommands: [],
    validationTiers: [],
    postIntegrationCommands: [],
    promotion: { type: "none" },
    conflictInstructions: "",
  };
  applyGlobalTargetPolicy(config, repository);
  if (!isRepositoryDisabled(config, context.gitCommonDir))
    await ensureGlobalTargetBranch(repository);
  if (autoConfig) await autoConfigureRepository(repository);
  config.repositories.push(repository);
  await writeConfig(config, "seshx register");
  process.stdout.write(`Registered ${repository.path}\n`);
  process.stdout.write(`Integration branch: ${repository.integrationBranch}\n`);
  process.stdout.write(`Target branch: ${targetBranch(repository)}\n`);
  return repository;
}

function configureExplicitSetup(
  repository: RepositoryConfig,
  setupCommands: Command[],
): void {
  if (setupCommands.length === 0) return;
  if (repository.setupCommands.length > 0) {
    throw new Error(
      "Setup commands are already configured; edit the central config explicitly to replace them",
    );
  }
  repository.setupCommands = setupCommands;
  repository.setupCommandPolicy = "required";
}

async function autoConfigureRepository(
  repository: RepositoryConfig,
): Promise<void> {
  const detected = await detectAutoConfig(repository.path);
  if (!detected) {
    process.stdout.write(
      "Auto-configuration found no supported setup convention, lockfile, or package scripts.\n",
    );
    return;
  }

  const configured: string[] = [];
  const preserved: string[] = [];
  for (const [label, key] of [
    ["setup", "setupCommands"],
    ["source validation", "sourceValidationCommands"],
    ["integration validation", "integrationValidationCommands"],
    ["post-integration", "postIntegrationCommands"],
  ] as const) {
    if (repository[key].length > 0) {
      if (
        key === "setupCommands" &&
        repository.setupCommandPolicy === undefined &&
        commandsEqual(repository.setupCommands, detected.setupCommands)
      ) {
        repository.setupCommandPolicy = "advisory";
      }
      preserved.push(label);
      continue;
    }
    if (detected[key].length > 0) {
      if (key === "setupCommands") {
        repository.setupCommands = detected.setupCommands;
      } else if (key === "sourceValidationCommands") {
        repository.sourceValidationCommands = detected.sourceValidationCommands;
      } else if (key === "integrationValidationCommands") {
        repository.integrationValidationCommands =
          detected.integrationValidationCommands;
      } else {
        repository.postIntegrationCommands = detected.postIntegrationCommands;
      }
      if (key === "setupCommands") {
        repository.setupCommandPolicy = "advisory";
      }
      configured.push(label);
    }
  }
  if ((repository.validationTiers ?? []).length > 0) {
    preserved.push("validation tiers");
  } else if (detected.validationTiers.length > 0) {
    repository.validationTiers = detected.validationTiers;
    configured.push("validation tiers");
  }

  process.stdout.write(
    `Auto-configuration detected ${detected.environments.join(", ")}.\n`,
  );
  process.stdout.write(
    configured.length > 0
      ? `Configured: ${configured.join(", ")}.\n`
      : "No empty command lists had matching scripts.\n",
  );
  if (preserved.length > 0) {
    process.stdout.write(`Preserved existing: ${preserved.join(", ")}.\n`);
  }
  if (repository.postIntegrationCommands.length === 0) {
    process.stdout.write(
      "Post-integration remains empty; add a handoff:post-integration script to opt in.\n",
    );
  }
}

export interface BeginOptions {
  /** Delivery policy file; overrides the global `deliveryPolicyFile`. */
  policyFile?: string;
  /** Fast-forward the local target from its remote before branching. */
  syncTarget?: boolean;
  /** `seshx adopt`: provenance, start point and duplicate check. */
  adoption?: BeginAdoption;
}

/** How `seshx adopt` asks `begin` to create its session. */
export interface BeginAdoption {
  record: SessionAdoption;
  /** Commit the new managed source worktree starts from. */
  startPoint: string;
  /**
   * Runs under the configuration lock before a session is created. A
   * returned session is reported instead, so concurrent reruns never
   * create two sessions for one adopted head.
   */
  findExisting: () => Promise<Session | undefined>;
}

export interface BeginResult {
  session: Session;
  /** Present only with `--sync-target`. */
  sync?: TargetSync;
  /** Set when `adoption.findExisting` returned a session instead. */
  existing?: boolean;
}

export async function beginCommand(
  summary: string,
  dependsOn: string[],
  autoBranch = true,
  createWorktree = false,
  harness: Harness = "codex",
  options: BeginOptions = {},
): Promise<BeginResult> {
  await requireCapabilities();
  parseHarness(harness);
  if (await enrollmentStopped(harness))
    throw new Error(
      `New ${harness} enrollment is stopped by uninstall. Existing sessions can finish; run seshx setup --harness ${harness} --yes to enroll new work.`,
    );
  if (!summary.trim()) throw new Error('begin requires --summary "..."');
  await followMovedRegistration();
  if (createWorktree && !autoBranch) {
    throw new Error(
      "--create-worktree cannot be combined with --no-auto-branch",
    );
  }
  if (options.adoption && !createWorktree)
    throw new Error("An adopted session always uses a new source worktree");
  const sessionId = makeSessionId();
  const config = await readConfig();
  const policyPath = deliveryPolicyPath(
    options.policyFile,
    config,
    runtimePaths().config,
  );
  let delivery: SessionDelivery | undefined;
  let sync: TargetSync | undefined;
  if (policyPath || options.syncTarget) {
    assertRepositoryEnabled(config, await repositoryCommonDir(process.cwd()));
    const registered = findRepository(
      config,
      (await inspectGit(process.cwd())).gitCommonDir,
    );
    // Policy errors fail begin before anything changes.
    if (policyPath)
      delivery = await resolveSessionDelivery(policyPath, registered);
    if (delivery)
      process.stdout.write(
        `Delivery policy ${delivery.version ?? "(unversioned)"} sha256 ${delivery.sha256}: ${delivery.repository} (${delivery.source}) -> target ${delivery.targetBranch}, promotion ${describePromotion(delivery)}, completion ${delivery.completion}\n`,
      );
    if (options.syncTarget) {
      const repository = withDelivery(registered, delivery);
      sync = await measurePhase("sync_target", async () =>
        syncTargetBranch(
          repository,
          syncRemote(repository),
          sessionId,
          config.lockWaitSeconds,
        ),
      );
      process.stdout.write(
        `Target sync: ${sync.branch} ${sync.result}${sync.remote ? ` from ${sync.remote}` : " (no remote configured)"}${sync.before !== sync.after ? ` (${sync.before ?? "absent"} -> ${sync.after})` : ""}\n`,
      );
    }
  }
  const adoption = options.adoption;
  const { session, existing } = await withConfigLock(async () => {
    const found = await adoption?.findExisting();
    if (found) return { session: found, existing: true };
    return {
      session: await beginUnlocked(
        summary,
        dependsOn,
        autoBranch,
        createWorktree,
        harness,
        sessionId,
        delivery,
        adoption,
      ),
      existing: false,
    };
  });
  return {
    session,
    ...(sync ? { sync } : {}),
    ...(existing ? { existing } : {}),
  };
}

function describePromotion(delivery: SessionDelivery): string {
  const promotion = delivery.promotion;
  return promotion.type === "pull-request"
    ? `pull-request (${promotion.mode ?? "shared-target"}) to ${promotion.productionBranch ?? "main"} via ${promotion.remote ?? "origin"}`
    : "none";
}

async function beginUnlocked(
  summary: string,
  dependsOn: string[],
  autoBranch: boolean,
  createWorktree: boolean,
  harness: Harness,
  sessionId: string,
  delivery: SessionDelivery | undefined,
  adoption?: BeginAdoption,
): Promise<Session> {
  const config = await readConfig();
  assertRepositoryEnabled(config, await repositoryCommonDir(process.cwd()));
  const launchContext = await inspectGit(process.cwd());
  const repository = withDelivery(
    findRepository(config, launchContext.gitCommonDir),
    delivery,
  );
  await reportAdoption(launchContext.worktreePath, launchContext.gitCommonDir);
  if (delivery)
    await ensureGlobalTargetBranch(repository, true, syncRemote(repository));
  else await ensureGlobalTargetBranch(repository);
  if (launchContext.branch === repository.integrationBranch) {
    throw new Error(
      `Cannot begin on integration branch ${launchContext.branch}`,
    );
  }
  const activeStatuses: Session["status"][] = [
    "active",
    "ready",
    "validation_pending",
    "promotion_pending",
    "needs_review",
  ];
  const duplicate = await findLatestSessionForWorktree(
    launchContext.worktreePath,
    activeStatuses,
  );
  if (duplicate)
    throw new Error(
      `Checkout already has handoff session ${duplicate.id}; continue from ${duplicate.worktreePath}`,
    );
  for (const dependency of dependsOn) {
    if (!(await readSession(dependency))) {
      throw new Error(`Unknown dependency session: ${dependency}`);
    }
  }
  const retained = await retainCoordinator();
  // Earlier coordinators would ignore a recorded delivery rule, so such
  // sessions carry a contract only delivery-aware coordinators accept.
  const coordinator = delivery
    ? { ...retained, stateContract: DELIVERY_STATE_CONTRACT }
    : retained;
  let context = launchContext;
  let managedSourceWorktree = false;
  let branch = context.branch;
  // An adopted branch never reuses the caller's worktree.
  if (createWorktree && (adoption || !launchContext.linkedWorktree)) {
    await ensureRuntime();
    const worktree = join(
      (await worktreePaths(repository.path)).sourceWorktrees,
      repoId(repository.gitCommonDir),
      sessionId,
    );
    branch = `codex/${sessionId.replaceAll("_", "-")}`;
    const effectiveTarget = targetBranch(repository);
    const sourceBase = adoption
      ? await refCommit(repository.path, adoption.startPoint)
      : await refCommit(repository.path, `refs/heads/${effectiveTarget}`);
    if (!sourceBase) {
      throw new Error(
        adoption
          ? `Adoption start point not found: ${adoption.startPoint}`
          : `Target branch not found: ${effectiveTarget}`,
      );
    }
    await mkdir(dirname(worktree), { recursive: true });
    await git(
      ["worktree", "add", "-b", branch, worktree, sourceBase],
      launchContext.worktreePath,
    );
    context = await inspectGit(worktree);
    managedSourceWorktree = true;
    process.stdout.write(`Created source worktree ${context.worktreePath}\n`);
  } else if (createWorktree) {
    process.stdout.write(
      `Using existing linked source worktree ${context.worktreePath}\n`,
    );
  }
  try {
    const baseline = await measurePhase("source_baseline", async () =>
      observeGitState(context.worktreePath),
    );
    reportStateDecision("begin", assessBeginBaseline(baseline));
    let setupRecord: SessionSetup | undefined;
    try {
      const setup = await measurePhase("setup", async () =>
        runSetupWithCache(repository, context.worktreePath),
      );
      recordPerformanceMetric("setupCacheHit", setup.cacheHit);
      if (repository.setupCommands.length > 0)
        setupRecord = await setupOutcome(context.worktreePath);
    } catch (error) {
      if (
        error instanceof QueueCancellation ||
        error instanceof QueueOwnershipUncertain ||
        repository.setupCommandPolicy !== "advisory"
      )
        throw error;
      process.stderr.write(
        `Warning: auto-configured setup failed during begin; continuing without it. Validation retries it once first. ${errorMessage(error)}\n`,
      );
      setupRecord = await setupOutcome(context.worktreePath, error);
    }
    const afterSetup = await observeGitState(context.worktreePath);
    const afterSetupContext = await inspectGit(context.worktreePath);
    if (afterSetup.head !== baseline.head) {
      throw new Error(
        "Setup command changed HEAD; no handoff session was created",
      );
    }
    if (afterSetupContext.branch !== context.branch) {
      throw new Error(
        "Setup command changed the current branch; no handoff session was created",
      );
    }
    reportStateDecision(
      "setup",
      assessCompletionState(baseline, afterSetup, []),
    );
    const effectiveTarget = targetBranch(repository);
    if (
      !branch ||
      branch === repository.defaultBranch ||
      branch === effectiveTarget
    ) {
      if (!autoBranch) {
        if (!branch) throw new Error("Cannot begin on a detached HEAD");
        throw new Error(
          `Cannot begin on ${branch === effectiveTarget ? "target" : "default"} branch ${branch}`,
        );
      }
      branch = `codex/${sessionId.replaceAll("_", "-")}`;
      await git(["switch", "-c", branch], context.worktreePath);
      process.stdout.write(`Created task branch ${branch}\n`);
    }
    const integrationCommitAtStart = await refCommit(
      repository.path,
      `refs/heads/${repository.integrationBranch}`,
    );
    const session: Session = {
      id: sessionId,
      status: "active",
      repositoryPath: repository.path,
      repositoryId: repoId(repository.gitCommonDir),
      worktreePath: context.worktreePath,
      ...(context.worktreePath !== launchContext.worktreePath
        ? {
            launchWorktreePath: launchContext.worktreePath,
            managedSourceWorktree: true,
          }
        : {}),
      branch,
      startCommit: context.head,
      integrationCommitAtStart,
      startedAt: new Date().toISOString(),
      taskSummary: summary.trim(),
      harness,
      coordinator,
      dependsOn: [...new Set(dependsOn)],
      ...(delivery ? { delivery, targetBranch: delivery.targetBranch } : {}),
      ...(adoption ? { adoption: { ...adoption.record } } : {}),
      ...(setupRecord ? { setup: setupRecord } : {}),
      gitBaseline: baseline,
    };
    await writeSession(session);
    bindPerformanceSession(session.id);
    process.stdout.write(`Started ${session.id}\n`);
    process.stdout.write(`Base commit: ${session.startCommit}\n`);
    process.stdout.write(`Continue task in: ${session.worktreePath}\n`);
    return session;
  } catch (error) {
    if (managedSourceWorktree) {
      process.stderr.write(
        `Source worktree preserved after begin failed: ${context.worktreePath}\n`,
      );
    }
    throw error;
  }
}

async function findSessionsLaunchedFrom(
  launchWorktreePath: string,
  statuses: Session["status"][],
): Promise<Session[]> {
  return (await readSessions()).filter(
    (session) =>
      session.launchWorktreePath === launchWorktreePath &&
      statuses.includes(session.status),
  );
}

/**
 * Locate the session for a source lifecycle command. The returned repository
 * configuration applies the session's recorded delivery rule, if any.
 */
export async function resolveSourceSession(
  statuses: Session["status"][],
  sessionId?: string,
  requireEnabled = true,
): Promise<{
  source: Awaited<ReturnType<typeof inspectGit>>;
  repository: RepositoryConfig;
  session: Session;
}> {
  const resolved = await resolveRegisteredSourceSession(
    statuses,
    sessionId,
    requireEnabled,
  );
  return {
    ...resolved,
    repository: withDelivery(resolved.repository, resolved.session.delivery),
  };
}

async function resolveRegisteredSourceSession(
  statuses: Session["status"][],
  sessionId: string | undefined,
  requireEnabled: boolean,
): Promise<{
  source: Awaited<ReturnType<typeof inspectGit>>;
  repository: RepositoryConfig;
  session: Session;
}> {
  await followMovedRegistration();
  const config = await readConfig(true);
  if (requireEnabled)
    assertRepositoryEnabled(config, await repositoryCommonDir(process.cwd()));
  const current = await inspectGit(process.cwd());
  const repository = findRepository(config, current.gitCommonDir);
  if (sessionId) {
    const session = await readSession(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    if (session.repositoryId !== repoId(repository.gitCommonDir)) {
      throw new Error(differentRepositoryMessage(session, repository));
    }
    if (!statuses.includes(session.status)) {
      if (session.status === "abandoned")
        throw new Error(abandonedSessionMessage(session));
      throw new Error(
        `Session ${sessionId} is ${session.status}; expected ${statuses.join(" or ")}`,
      );
    }
    return {
      source: await inspectGit(session.worktreePath),
      repository,
      session,
    };
  }
  const attached = await findLatestSessionForWorktree(
    current.worktreePath,
    statuses,
  );
  if (attached) return { source: current, repository, session: attached };
  const launched = await findSessionsLaunchedFrom(
    current.worktreePath,
    statuses,
  );
  if (launched.length === 1) {
    return {
      source: await inspectGit(launched[0]!.worktreePath),
      repository,
      session: launched[0]!,
    };
  }
  if (launched.length > 1) {
    throw new Error(
      `Multiple matching sessions were launched from this checkout: ${launched.map((item) => item.id).join(", ")}. Select one with --session <session-id>`,
    );
  }
  if (!statuses.includes("abandoned")) {
    const abandoned = await findLatestSessionForWorktree(current.worktreePath, [
      "abandoned",
    ]);
    if (abandoned) throw new Error(abandonedSessionMessage(abandoned));
  }
  throw new Error(
    `No ${statuses.join(" or ")} session exists for this worktree`,
  );
}

export async function commitCommand(
  message: string,
  sessionId?: string,
): Promise<Session> {
  if (!message.trim()) throw new Error('commit requires --message "..."');
  const { source, repository, session } = await resolveSourceSession(
    ["active"],
    sessionId,
  );
  await requireCapabilities(source.worktreePath);
  bindPerformanceSession(session.id);
  assertNoPendingCatchUp(session, "commit");
  if (source.branch !== session.branch) {
    throw new Error(
      `Source branch changed since begin (expected ${session.branch}, found ${source.branch ?? "detached"})`,
    );
  }
  if (!session.gitBaseline) {
    throw new Error(
      "Session predates observable Git baselines; begin a new handoff session before committing",
    );
  }

  // Match observeGitState: without --no-renames a staged rename lists only its
  // new path, so the old path looks like an unrelated deletion.
  const stagedOutput = await git(
    [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "--diff-filter=ACDMRTUXB",
    ],
    source.worktreePath,
  );
  const stagedPaths = stagedOutput.split("\n").filter(Boolean);
  if (stagedPaths.length === 0) {
    throw new Error(
      "No staged task changes. Stage only the intended task paths before running seshx commit",
    );
  }
  for (const path of stagedPaths) {
    const unstaged = await run("git", ["diff", "--quiet", "--", path], {
      cwd: source.worktreePath,
    });
    if (unstaged.code === 1) {
      throw new Error(
        `${path}: staged task path also has unstaged changes; make the source commit snapshot explicit first`,
      );
    }
    if (unstaged.code !== 0) {
      throw new Error(`${path}: could not determine unstaged state`);
    }
  }
  const current = await observeGitState(source.worktreePath);
  const staged = new Set(stagedPaths);
  reportStateDecision(
    "source commit",
    assessCompletionState(
      session.gitBaseline,
      {
        ...current,
        paths: current.paths.filter((path) => !staged.has(path.path)),
      },
      stagedPaths,
    ),
  );

  await preflightCommitSigning(
    repository,
    source.worktreePath,
    "source commit",
  );
  await git(
    withGpgProgram(repository.gpgProgram, ["commit", "-m", message.trim()]),
    source.worktreePath,
  );
  const committed = await inspectGit(source.worktreePath);
  process.stdout.write(`Committed ${session.id} source at ${committed.head}\n`);
  // The commit already exists; a heartbeat failure must not report it failed.
  try {
    const saved = await recordSessionActivity(session.id);
    if (saved?.lastActivityAt) session.lastActivityAt = saved.lastActivityAt;
  } catch (error) {
    process.stderr.write(
      `Warning: commit succeeded but session activity was not recorded: ${errorMessage(error)}\n`,
    );
  }
  return session;
}

export async function integrateCommand(
  summary: string,
  rolloutDisposition: RolloutDisposition | undefined,
  rolloutFollowUps: string[],
  sessionId?: string,
  batchWith: string[] = [],
): Promise<Session> {
  if (!summary.trim()) throw new Error('integrate requires --summary "..."');
  if (!rolloutDisposition) {
    throw new Error(
      "integrate requires --rollout none|applied|automated|manual; source promotion does not imply external-state application",
    );
  }
  if (rolloutDisposition === "manual" && rolloutFollowUps.length === 0) {
    throw new Error('manual rollout requires at least one --follow-up "..."');
  }
  if (rolloutDisposition !== "manual" && rolloutFollowUps.length > 0) {
    throw new Error("--follow-up is valid only with --rollout manual");
  }
  const config = await readConfig(true);
  const resolved = await resolveSourceSession(["active", "ready"], sessionId);
  const { source, repository } = resolved;
  let session = resolved.session;
  await requireCapabilities(source.worktreePath);
  bindPerformanceSession(session.id);
  targetReintegrationsThisRun.delete(session.id);
  assertNoPendingCatchUp(session, "integration");
  if (!source.branch || source.branch !== session.branch) {
    throw new Error(
      `Source branch changed since begin (expected ${session.branch}, found ${
        source.branch ?? "detached"
      })`,
    );
  }

  const committedPaths = await measurePhase("source_state", async () =>
    changedPaths(source.worktreePath, sessionBase(session), source.head),
  );
  await assertSourceHandoffState(
    session,
    source.worktreePath,
    committedPaths,
    "integration",
  );

  // Keep the session editable if the validation contract needs repair.
  const sourceChecks = await withChecks(repository, source.worktreePath);
  await assertIntegrationNotRepeated(
    sourceChecks,
    session,
    source,
    committedPaths,
  );
  // Retries keep the originally persisted classification; check only what is recorded now.
  if (
    rolloutDisposition === "manual" &&
    (session.status === "active" || !session.rolloutDisposition)
  ) {
    checkTrackedFollowUps(
      rolloutFollowUps,
      await readTaskRegister(source.worktreePath, source.head),
    );
  }
  if (session.status === "active") {
    session.status = "ready";
    session.readyCommit = source.head;
    session.readyAt = new Date().toISOString();
    session.completionSummary = summary.trim();
    session.rolloutDisposition = rolloutDisposition;
    session.rolloutFollowUps = rolloutFollowUps;
    delete session.latestError;
    await writeSession(session);
  } else {
    if (session.readyCommit !== source.head) {
      throw new Error(
        `HEAD changed after ready snapshot ${session.readyCommit}; refusing to merge a moving target`,
      );
    }
    if (session.completionSummary !== summary.trim()) {
      process.stdout.write(
        `Keeping originally persisted completion summary for retry.\n`,
      );
    }
    if (!session.rolloutDisposition) {
      session.rolloutDisposition = rolloutDisposition;
      session.rolloutFollowUps = rolloutFollowUps;
      await writeSession(session);
    } else if (
      session.rolloutDisposition !== rolloutDisposition ||
      JSON.stringify(session.rolloutFollowUps ?? []) !==
        JSON.stringify(rolloutFollowUps)
    ) {
      process.stdout.write(
        `Keeping originally persisted rollout classification for retry.\n`,
      );
    }
  }
  process.stdout.write(
    `Ready snapshot ${session.readyCommit} persisted for ${session.id}\n`,
  );
  const validation = selectValidation(
    sourceChecks,
    committedPaths,
    session.readyCommit === source.head && sourceValidatedLocally(session),
  );
  recordPerformanceMetric("validationTier", validation.name);
  recordPerformanceMetric("changedPathCount", validation.changedPaths.length);
  session.validationTier = validation.name;
  session.changedPaths = validation.changedPaths;
  await writeSession(session);
  process.stdout.write(
    `Validation tier: ${validation.name} (${validation.changedPaths.length} changed path(s))${validationQueueBypass(validation) ? "; lightweight, bypasses the build queue" : ""}\n`,
  );

  const canonicalWorktree = join(
    (await worktreePaths(repository.path)).worktrees,
    session.repositoryId,
  );
  let integrationWorktree = canonicalWorktree;
  // Tests use this to act as a coordinator that predates batching: it never
  // advertises itself to batch leaders and never leads a batch.
  const legacyIntegration =
    process.env.PARALLEL_INTEGRATOR_TEST_LEGACY_INTEGRATE === "1";
  const waiter = integrationWaiter();
  session.waitingForLock = true;
  await writeSession(session);
  let lock: LockHandle | undefined;
  let integrationStarted = false;
  let batchResolved = false;
  const deferredIncidents: DeferredIncident[] = [];
  try {
    await assertDependencies(session);
    // Advertise only after dependencies pass: a batch leader may now claim
    // this session and integrate it together with its own.
    if (!legacyIntegration) {
      session.integrationWait = waiter;
      await writeSession(session);
    }
    try {
      lock = await measurePhase("lock_wait", async () =>
        acquireRepoLock(
          session.repositoryId,
          session.id,
          config.lockWaitSeconds,
          integrationWorktree,
          false,
          undefined,
          legacyIntegration
            ? {}
            : { onWait: batchLockWatcher(session.id, waiter.since) },
        ),
      );
    } catch (error) {
      if (!(error instanceof LockWaitStopped)) throw error;
    } finally {
      // A batch leader may have claimed and integrated this session while it
      // waited; its saved record is authoritative from here on.
      session = (await readSession(session.id)) ?? session;
    }
    if (resolvedByBatch(session, waiter.since)) {
      batchResolved = true;
    } else {
      if (!lock) throw new Error("Repository lock was not acquired");
      releaseStaleBatchClaim(session);
      const current = await readConfig();
      assertRepositoryEnabled(current, repository.gitCommonDir);
      session.waitingForLock = false;
      delete session.integrationWait;
      await writeSession(session);
      await assertDependencies(session);
      session.targetBranch ??= targetBranch(repository);
      if (!session.targetCommitBeforeIntegration) {
        const initialTarget = await refCommit(
          repository.path,
          `refs/heads/${session.targetBranch}`,
        );
        if (initialTarget)
          session.targetCommitBeforeIntegration = initialTarget;
      }
      await ensureRecoveryBundle(repository, session);
      await writeSession(session);
      await measurePhase("target_baseline", async () =>
        captureTargetExpectation(repository, session, true),
      );
      integrationWorktree = await selectIntegrationWorktree(
        repository,
        session,
        integrationWorktree,
      );
      if (
        await measurePhase("direct_integration", async () =>
          tryDirectIntegration(
            repository,
            session,
            validation,
            integrationWorktree,
          ),
        )
      ) {
        process.stdout.write(
          `Promoted ${session.id} directly to ${session.targetBranch} at ${session.promotedCommit}\n`,
        );
        writeCompletionSummary(session);
        return session;
      }
      const leader = session;
      const batch: BatchResult = legacyIntegration
        ? { kind: "none" }
        : await integrateWaitingBatch({
            config: current,
            registered:
              current.repositories.find(
                (item) => item.gitCommonDir === repository.gitCommonDir,
              ) ?? repository,
            repository,
            leader,
            canonicalWorktree,
            ops: batchOperations(current, canonicalWorktree),
            deferredIncidents,
            ...(batchWith.length ? { batchWith } : {}),
          });
      if (batch.kind === "done") {
        process.stdout.write(
          `Promoted ${session.id} to ${session.targetBranch} at ${session.promotedCommit} in integration batch ${session.integrationBatch?.id}\n`,
        );
        writeCompletionSummary(session);
        return session;
      }
      if (batch.kind === "failed") {
        integrationStarted = batch.started;
        throw batch.error;
      }
      if (batch.kind === "alone") {
        // Batch promotions moved the target; integrate on top of them.
        await captureTargetExpectation(repository, session, false);
        delete session.integrationWorktreePath;
        delete session.integrationWorktreeDetached;
        delete session.integrationStagingBefore;
        integrationWorktree = await selectIntegrationWorktree(
          repository,
          session,
          canonicalWorktree,
        );
      }
      await measurePhase("worktree_preparation", async () =>
        prepareIntegrationWorktree(repository, session, integrationWorktree),
      );
      integrationStarted = true;
      await mergeAndValidate(config, repository, session, integrationWorktree);
      process.stdout.write(
        `Promoted ${session.id} to ${session.targetBranch} at ${session.promotedCommit}\n`,
      );
      writeCompletionSummary(session);
      return session;
    }
  } catch (error) {
    session.waitingForLock = false;
    delete session.integrationWait;
    session.latestError = errorMessage(error);
    if (error instanceof ValidationFailure) {
      session.validationFailure = error.record;
      session.status = error.record.exhausted
        ? "validation_pending"
        : "needs_review";
    } else if (integrationStarted && error instanceof ValidationAlreadyFailed) {
      session.status = "validation_pending";
    } else if (
      (integrationStarted || session.recoveryPhase === "pull_request") &&
      session.status !== "promotion_pending"
    ) {
      session.status = "needs_review";
    }
    await writeSession(session);
    let failure = error;
    if (lock) {
      const owned = lock;
      lock = undefined;
      try {
        await withCleanup(
          async () => {
            throw error;
          },
          () => releaseRepoLock(owned),
        );
      } catch (combined) {
        failure = combined;
      }
    }
    session.latestError = errorMessage(failure);
    await writeSession(session);
    await safelyRecordIncident(session, failure);
    writeCompletionSummary(session);
    throw failure;
  } finally {
    if (lock) await releaseRepoLock(lock);
    await recordDeferredIncidents(deferredIncidents, safelyRecordIncident);
  }
  if (!batchResolved) return session;
  // A batch leader already integrated this session; report its saved result
  // without integrating again. Like any failed integration, a failure records
  // an incident from this process, outside the repository lock.
  const promoted = reportBatchResolution(session);
  const failure = promoted
    ? undefined
    : new Error(
        session.latestError ??
          `Session ${session.id} is ${session.status} after its integration batch`,
      );
  if (failure) await safelyRecordIncident(session, failure);
  writeCompletionSummary(session);
  if (failure) throw failure;
  return session;
}

/**
 * Refuse an integration that would repeat a failed validation while the
 * session is still editable. A source branch that contains the target merges
 * to its own tree; any other merge is a different tree, checked once it exists.
 */
async function assertIntegrationNotRepeated(
  repository: RepositoryConfig,
  session: Session,
  source: { worktreePath: string; head: string },
  paths: string[],
): Promise<void> {
  if (!session.failedValidations?.length) return;
  const target = await refCommit(
    repository.path,
    `refs/heads/${session.targetBranch ?? targetBranch(repository)}`,
  );
  if (
    !target ||
    (
      await run("git", ["merge-base", "--is-ancestor", target, source.head], {
        cwd: source.worktreePath,
      })
    ).code !== 0
  )
    return;
  const tree = await git(
    ["rev-parse", `${source.head}^{tree}`],
    source.worktreePath,
  );
  const steps = selectValidation(
    repository,
    paths,
    sourceValidatedLocally(session),
  ).integrationCommands;
  assertValidationNotRepeated(
    session,
    tree,
    steps,
    await validationCacheFor(repository, session, tree, steps),
  );
}

/** Lifecycle steps an integration batch leader reuses for its members. */
function batchOperations(
  config: Config,
  canonicalWorktree: string,
): BatchOperations {
  return {
    integrateAlone: async (repository, session) => {
      await captureTargetExpectation(repository, session, false);
      await ensureRecoveryBundle(repository, session);
      delete session.integrationWorktreePath;
      delete session.integrationWorktreeDetached;
      delete session.integrationStagingBefore;
      await writeSession(session);
      const worktree = await selectIntegrationWorktree(
        repository,
        session,
        canonicalWorktree,
      );
      await prepareIntegrationWorktree(repository, session, worktree);
      await mergeAndValidate(config, repository, session, worktree);
    },
    completePullRequest: completePullRequestPromotion,
    assertDependencies,
    assertNoUnstagedChanges,
  };
}

export async function finishCommand(
  summary: string,
  sessionId?: string,
  satisfiedBy?: string,
): Promise<Session> {
  if (!summary.trim()) throw new Error("finish requires a non-empty --summary");
  const { repository, session } = await resolveSourceSession(
    ["active", "no_changes"],
    sessionId,
  );
  if (session.status === "no_changes") {
    writeCompletionSummary(session);
    return session;
  }
  await requireCapabilities(session.worktreePath);
  const lock = await acquireRepoLock(
    session.repositoryId,
    session.id,
    0,
    join(
      (await worktreePaths(repository.path)).worktrees,
      session.repositoryId,
    ),
    true,
    "finish a session",
  );
  return withCleanup(
    async () => {
      assertRepositoryEnabled(await readConfig(), repository.gitCommonDir);
      const finished = await finishNoChangesSession(
        session.id,
        async (latest) => {
          const source = await inspectGit(latest.worktreePath);
          if (
            source.branch !== latest.branch ||
            source.head !== latest.startCommit
          )
            throw new Error(
              "Source branch or commit changed since begin; cannot finish without changes.",
            );
          if (await hasMergeInProgress(source.worktreePath))
            throw new Error(
              "Source has an unfinished merge; cannot finish without changes.",
            );
          await assertSourceHandoffState(
            latest,
            source.worktreePath,
            [],
            "no-change completion",
          );
          if (satisfiedBy) {
            const previous = await readSession(satisfiedBy);
            if (
              !previous ||
              previous.id === latest.id ||
              previous.repositoryId !== latest.repositoryId ||
              previous.status !== "succeeded" ||
              !previous.readyCommit ||
              !previous.promotedCommit
            )
              throw new Error(
                "--satisfied-by must name a successfully promoted session in this repository.",
              );
            try {
              await git(
                [
                  "merge-base",
                  "--is-ancestor",
                  previous.readyCommit,
                  source.head,
                ],
                source.worktreePath,
              );
            } catch {
              throw new Error(
                "The referenced session's source commit is not present in this checkout.",
              );
            }
            latest.satisfiedBySessionId = previous.id;
            // Preserve outstanding rollout/review obligations without claiming this
            // no-change session created or promoted any commit itself.
            if (previous.pullRequestUrl)
              latest.pullRequestUrl = previous.pullRequestUrl;
            if (previous.rolloutDisposition)
              latest.rolloutDisposition = previous.rolloutDisposition;
            if (previous.rolloutFollowUps)
              latest.rolloutFollowUps = [...previous.rolloutFollowUps];
          } else latest.rolloutDisposition = "none";
          latest.completionSummary = summary.trim();
          delete latest.latestError;
        },
      );
      writeCompletionSummary(finished);
      return finished;
    },
    () => releaseRepoLock(lock),
  );
}

export async function validateCommand(sessionId?: string): Promise<Session> {
  const { source, repository, session } = await resolveSourceSession(
    ["active"],
    sessionId,
  );
  await requireCapabilities(source.worktreePath);
  bindPerformanceSession(session.id);
  if (source.branch !== session.branch) {
    throw new Error(
      `Source branch changed since begin (expected ${session.branch}, found ${source.branch ?? "detached"})`,
    );
  }
  assertNoPendingCatchUp(session, "validation");
  const paths = await changedPaths(
    source.worktreePath,
    sessionBase(session),
    source.head,
  );
  await assertSourceHandoffState(
    session,
    source.worktreePath,
    paths,
    "validation",
  );
  if (paths.length === 0) throw new Error("Session has no committed changes");
  // Never validate without dependencies: rerun a failed or stale install once.
  try {
    if (await ensureSourceSetup(repository, session, source.worktreePath)) {
      delete session.latestError;
      await writeSession(session);
      await assertSourceHandoffState(
        session,
        source.worktreePath,
        paths,
        "setup retry",
      );
    }
  } catch (error) {
    if (error instanceof SetupFailure) {
      session.latestError = errorMessage(error);
      await writeSession(session);
      await safelyRecordIncident(session, error);
    }
    throw error;
  }
  const validation = selectValidation(
    await withChecks(repository, source.worktreePath),
    paths,
  );
  const uncounted = await checksWithoutTestCounts(
    validation.sourceCommands,
    source.worktreePath,
  ).catch(() => []);
  if (uncounted.length)
    process.stderr.write(
      `Warning: no way to report test counts for ${uncounted.join(", ")}; add a progress declaration to checks.json (docs/configuration.md, Test progress). Validation continues.\n`,
    );
  const queueBypass = validationQueueBypass(validation);
  process.stdout.write(
    `Validation tier: ${validation.name} (${paths.length} changed path(s))${queueBypass ? "; lightweight, bypasses the build queue" : ""}\n`,
  );
  recordPerformanceMetric("validationTier", validation.name);
  recordPerformanceMetric("changedPathCount", paths.length);
  const tree = await git(
    ["rev-parse", `${source.head}^{tree}`],
    source.worktreePath,
  );
  return withValidationReuse(
    repository,
    tree,
    validation.sourceCommands,
    async () => {
      if (
        (await git(["rev-parse", "HEAD"], source.worktreePath)) !== source.head
      )
        throw new Error("Source commit changed while waiting for validation");
      await assertSourceHandoffState(
        session,
        source.worktreePath,
        paths,
        "validation reuse",
      );
      const cachedFingerprints = await validationCacheFor(
        repository,
        session,
        tree,
        validation.sourceCommands,
      );
      assertValidationNotRepeated(
        session,
        tree,
        validation.sourceCommands,
        cachedFingerprints,
      );
      const successfulCommands: Command[] = [];
      let validationResult;
      try {
        validationResult = await measurePhase("source_validation", async () =>
          runValidation(validation.sourceCommands, source.worktreePath, {
            cachedFingerprints,
            sessionId: session.id,
            resourceWaitSeconds: (await readConfig()).lockWaitSeconds,
            phase: "source",
            ...(queueBypass ? { queueBypass } : {}),
            changedPaths: paths,
            // BYT-444: failing unchanged files are checked on the target tip,
            // and changed test files run again to catch flaky tests.
            ...(targetCheckRunner(repository, session)
              ? { checkOnTarget: targetCheckRunner(repository, session)! }
              : {}),
            changedTestRepeats: repository.changedTestRepeats ?? 2,
            onCommandSuccess: async (command) => {
              successfulCommands.push(command);
            },
          }),
        );
      } catch (error) {
        if (error instanceof ValidationFailure) {
          session.validationFailure = error.record;
          rememberFailedValidation(session, tree, error.record);
        }
        session.latestError = errorMessage(error);
        await writeSession(session);
        await safelyRecordIncident(session, error);
        throw error;
      }
      await assertSourceHandoffState(
        session,
        source.worktreePath,
        paths,
        "source validation",
      );
      if (
        (await git(["rev-parse", "HEAD"], source.worktreePath)) !== source.head
      )
        throw new Error("Source commit changed during validation");
      for (const command of successfulCommands) {
        await recordValidationCache(repository, session, tree, command);
      }
      recordPerformanceMetric(
        "validationCacheHits",
        validationResult.cacheHits,
      );
      recordPerformanceMetric(
        "validationCommandsRun",
        validationResult.executed,
      );
      recordValidationReruns(session, validationResult.reruns);
      session.validationTier = validation.name;
      session.changedPaths = paths;
      session.sourceValidatedAt = new Date().toISOString();
      session.sourceValidatedCommit = source.head;
      session.sourceValidatedTree = tree;
      forgetFailedValidation(session, tree);
      delete session.validationFailure;
      await writeSession(session);
      process.stdout.write(`Validated ${session.id} at ${source.head}\n`);
      return session;
    },
  );
}

export async function resumeCommand(
  sessionId?: string,
  acceptStagedResolution = false,
): Promise<Session> {
  await requireCapabilities();
  await followMovedRegistration();
  const config = await readConfig();
  assertRepositoryEnabled(config, await repositoryCommonDir(process.cwd()));
  const current = await inspectGit(process.cwd());
  const registered = findRepository(config, current.gitCommonDir);
  let session = sessionId
    ? await readSession(sessionId)
    : await findLatestSessionForWorktree(current.worktreePath, [
        "needs_review",
        "validation_pending",
        "promotion_pending",
      ]);
  if (sessionId && !session) throw new Error(`Unknown session: ${sessionId}`);
  if (session && session.repositoryId !== repoId(registered.gitCommonDir))
    throw new Error(differentRepositoryMessage(session, registered));
  if (
    sessionId &&
    session &&
    ![
      "needs_review",
      "validation_pending",
      "promotion_pending",
      "active",
      "ready",
    ].includes(session.status)
  ) {
    throw new Error(
      `Session ${session.id} is not resumable (${session.status})`,
    );
  }
  if (!session && !sessionId) {
    const launched = await findSessionsLaunchedFrom(current.worktreePath, [
      "needs_review",
      "validation_pending",
      "promotion_pending",
    ]);
    if (launched.length > 1)
      throw new Error(
        `Multiple resumable sessions were launched from this checkout: ${launched.map((item) => item.id).join(", ")}. Select one with --session <session-id>`,
      );
    session = launched[0];
  }
  if (session) {
    const recoveryCoordinator = await retainCoordinator();
    session.coordinator ??= recoveryCoordinator;
    session.recoveryCoordinator = recoveryCoordinator;
  }
  const source = session ? await inspectGit(session.worktreePath) : current;
  if (
    !session ||
    !["needs_review", "validation_pending", "promotion_pending"].includes(
      session.status,
    )
  ) {
    const orphaned =
      session ??
      (await findLatestSessionForWorktree(source.worktreePath, [
        "active",
        "ready",
      ]));
    if (orphaned) {
      const integrationWorktree = join(
        (await worktreePaths(registered.path)).worktrees,
        orphaned.repositoryId,
      );
      if (await pathExists(integrationWorktree)) {
        const context = await inspectGit(integrationWorktree);
        const mergeHead = await run("git", ["rev-parse", "MERGE_HEAD"], {
          cwd: integrationWorktree,
        });
        if (
          context.gitCommonDir === registered.gitCommonDir &&
          context.branch === registered.integrationBranch &&
          mergeHead.code === 0 &&
          mergeHead.stdout.trim() === source.head
        ) {
          orphaned.status = "needs_review";
          orphaned.readyCommit = source.head;
          orphaned.readyAt ??= new Date().toISOString();
          orphaned.completionSummary ??= orphaned.taskSummary;
          orphaned.targetBranch ??= targetBranch(
            withDelivery(registered, orphaned.delivery),
          );
          orphaned.conflictIntegrationHead = context.head;
          orphaned.awaitingConflictResolution = true;
          orphaned.latestError =
            "Recovered a preserved integration merge after interrupted session-state persistence";
          await writeSession(orphaned);
          session = orphaned;
          process.stderr.write(
            `Recovered resumable merge state for ${orphaned.id} from ${integrationWorktree}.\n`,
          );
        }
      }
    }
  }
  if (!session) {
    throw new Error("No resumable integration exists for this worktree");
  }
  const repository = withDelivery(registered, session.delivery);
  if (
    !["needs_review", "validation_pending", "promotion_pending"].includes(
      session.status,
    )
  ) {
    throw new Error(`Session ${session.id} has no resumable integration state`);
  }
  bindPerformanceSession(session.id);
  targetReintegrationsThisRun.delete(session.id);
  if (!session.readyCommit) {
    throw new Error("Resumable session is missing its ready commit");
  }
  if (source.branch !== session.branch) {
    throw new Error(
      `Source snapshot changed; expected ${session.branch} at ${session.readyCommit}`,
    );
  }
  const readyIsAncestor =
    source.head === session.readyCommit ||
    (
      await run(
        "git",
        ["merge-base", "--is-ancestor", session.readyCommit!, source.head],
        { cwd: source.worktreePath },
      )
    ).code === 0;
  if (!readyIsAncestor) {
    throw new Error(
      `Source snapshot diverged; expected ${session.branch} to contain ${session.readyCommit}`,
    );
  }
  if (source.head !== session.readyCommit) {
    process.stderr.write(
      `Warning (resume): source branch advanced after ${session.readyCommit}; retrying only the preserved ready commit\n`,
    );
  }
  await assertSourceHandoffState(
    session,
    source.worktreePath,
    session.changedPaths ??
      (await changedPaths(
        source.worktreePath,
        sessionBase(session),
        source.head,
      )),
    "resume",
  );

  let integrationWorktree =
    session.integrationWorktreePath ??
    join(
      (await worktreePaths(repository.path)).worktrees,
      session.repositoryId,
    );
  const staleMerge = await resumeStaleMergeExpectation(repository, session);
  session.waitingForLock = true;
  await writeSession(session);
  let lock: LockHandle | undefined;
  try {
    lock = await measurePhase("lock_wait", async () =>
      acquireRepoLock(
        session.repositoryId,
        session.id,
        config.lockWaitSeconds,
        // A dead owner's lock is judged by the merge in the session's own
        // recovery worktree; the shared integration worktree may hold another
        // session's unfinished merge, which this never touches.
        staleMerge?.worktree ?? integrationWorktree,
        false,
        undefined,
        staleMerge ? { staleMerge } : {},
      ),
    );
    assertRepositoryEnabled(await readConfig(), repository.gitCommonDir);
    session.waitingForLock = false;
    await writeSession(session);
    await assertDependencies(session);
    if (!session.recoveryBundle) {
      // Migration for sessions created by runtimes predating durable bundles.
      await ensureRecoveryBundle(repository, session);
      await writeSession(session);
    }
    const legacyIntegrationWorktree =
      session.integrationWorktreePath ??
      join(
        (await worktreePaths(repository.path)).worktrees,
        session.repositoryId,
      );
    await verifyRecoveryBundle(session);
    if (
      acceptStagedResolution &&
      (session.recoveryPhase !== "local_target" ||
        !session.validationFailure ||
        !session.localTargetRecovery?.resolvedCommit ||
        session.localTargetRecovery.resultCommit)
    )
      throw new Error(
        "--accept-staged-resolution requires a local target resolution with failed validation and no committed result",
      );
    const localTarget = await refCommit(
      repository.path,
      `refs/heads/${session.targetBranch}`,
    );
    if (
      session.recoveryPhase === "local_target" ||
      (session.recoveryPhase === "promotion" &&
        session.integratedCommit &&
        localTarget &&
        localTarget !== session.integratedCommit &&
        (localTarget !== session.targetCommitBeforeIntegration ||
          // A remote refresh may have advanced the recorded target before an
          // isolated staging checkout merged the source from an older base.
          // Reconcile that validated result even when the target stayed put.
          (
            await run(
              "git",
              [
                "merge-base",
                "--is-ancestor",
                localTarget,
                session.integratedCommit,
              ],
              { cwd: repository.path },
            )
          ).code === 1))
    ) {
      await reconcileLocalTarget(repository, session, acceptStagedResolution);
      process.stdout.write(
        `Promoted ${session.id} to ${session.targetBranch} at ${session.promotedCommit}\n`,
      );
      writeCompletionSummary(session);
      return session;
    }
    // Remote phases never rebuild the staging merge: a pull-request resume
    // only needs the promoted commit, and a remote replay continues in the
    // worktree that holds it (session-owned, or the shared one for sessions
    // recorded before remote recovery could use its own worktree).
    if (session.recoveryPhase === "remote_promotion")
      integrationWorktree =
        session.remoteRecoveryWorktree ??
        join(
          (await worktreePaths(repository.path)).worktrees,
          session.repositoryId,
        );
    else if (session.recoveryPhase !== "pull_request")
      integrationWorktree = await reconstructRecoveryWorktree(
        repository,
        session,
        session.awaitingConflictResolution
          ? legacyIntegrationWorktree
          : undefined,
      );
    await writeSession(session);
    if (session.recoveryPhase === "pull_request") {
      await completePullRequestPromotion(repository, session);
    } else if (session.recoveryPhase === "remote_promotion") {
      await resumeRemotePromotion(repository, session, integrationWorktree);
    } else if (
      session.recoveryPhase === "promotion" ||
      session.recoveryPhase === "post_integration"
    ) {
      await runPostIntegrationAndPromote(
        repository,
        session,
        integrationWorktree,
      );
    } else if (session.awaitingConflictResolution) {
      await assertResumableConflict(repository, session, integrationWorktree);
      await validateCommitAndFinish(repository, session, integrationWorktree);
    } else {
      await assertResumableCommitFailure(
        repository,
        session,
        integrationWorktree,
      );
      await validateCommitAndFinish(repository, session, integrationWorktree);
    }
    process.stdout.write(
      `Promoted ${session.id} to ${session.targetBranch} at ${session.promotedCommit}\n`,
    );
    writeCompletionSummary(session);
    return session;
  } catch (error) {
    session.waitingForLock = false;
    if (error instanceof ValidationFailure) {
      session.validationFailure = error.record;
      session.status = error.record.exhausted
        ? "validation_pending"
        : "needs_review";
    } else if (error instanceof ValidationAlreadyFailed) {
      session.status = "validation_pending";
    } else if (session.status !== "promotion_pending") {
      session.status = "needs_review";
    }
    session.latestError = errorMessage(error);
    await writeSession(session);
    let failure = error;
    if (lock) {
      const owned = lock;
      lock = undefined;
      try {
        await withCleanup(
          async () => {
            throw error;
          },
          () => releaseRepoLock(owned),
        );
      } catch (combined) {
        failure = combined;
      }
    }
    session.latestError = errorMessage(failure);
    await writeSession(session);
    await safelyRecordIncident(session, failure);
    writeCompletionSummary(session);
    throw failure;
  } finally {
    if (lock) await releaseRepoLock(lock);
  }
}

async function safelyRecordIncident(
  session: Session,
  error: unknown,
): Promise<void> {
  // The failure it repeats already has its incident.
  if (error instanceof ValidationAlreadyFailed) return;
  try {
    const incident = await recordIncident(session, errorMessage(error));
    writeIncidentSummary(incident);
  } catch (incidentError) {
    process.stderr.write(
      `Warning: failed to record handoff incident: ${errorMessage(incidentError)}\n`,
    );
  }
}

async function selectIntegrationWorktree(
  repository: RepositoryConfig,
  session: Session,
  canonicalPath: string,
): Promise<string> {
  if (session.integrationWorktreePath) return session.integrationWorktreePath;
  if (await pathExists(canonicalPath)) {
    const context = await inspectGit(canonicalPath);
    if (
      context.gitCommonDir === repository.gitCommonDir &&
      context.branch === repository.integrationBranch &&
      ((await hasMergeInProgress(canonicalPath)) ||
        !(await isClean(canonicalPath)))
    ) {
      const isolatedPath = join(
        (await worktreePaths(repository.path)).worktrees,
        `${session.repositoryId}-${session.id}`,
      );
      session.integrationWorktreePath = isolatedPath;
      session.integrationWorktreeDetached = true;
      await writeSession(session);
      process.stdout.write(
        `Shared integration worktree contains preserved review state; using isolated worktree ${isolatedPath}\n`,
      );
      return isolatedPath;
    }
  }
  session.integrationWorktreePath = canonicalPath;
  session.integrationWorktreeDetached = false;
  delete session.integrationStagingBefore;
  await writeSession(session);
  return canonicalPath;
}

async function prepareIntegrationWorktree(
  repository: RepositoryConfig,
  session: Session,
  path: string,
): Promise<void> {
  if (!session.integrationWorktreeDetached && !(await pathExists(path)))
    await relocateMovedIntegrationWorktree(repository, session, path);
  if (await pathExists(path)) {
    const context = await inspectGit(path);
    if (context.gitCommonDir !== repository.gitCommonDir) {
      throw new Error(
        `Integration worktree belongs to a different repository: ${path}`,
      );
    }
    if (
      context.branch !== repository.integrationBranch &&
      !(session.integrationWorktreeDetached && context.branch === null)
    ) {
      throw new Error(
        `Integration worktree is on ${
          context.branch ?? "detached HEAD"
        }, expected ${session.integrationWorktreeDetached ? "a detached integration checkout" : repository.integrationBranch}`,
      );
    }
    if (await hasMergeInProgress(path)) {
      // BYT-511: under this session's lock, a merge of exactly its ready
      // commit can only be one its own earlier run left; this run redoes it.
      const merge = await inspectOwnLeftoverMerge(path, session);
      if (merge.blockers.length)
        throw new Error(
          `Integration worktree is not clean; inspect and recover it manually: ${path} (its unfinished merge was kept, because ${merge.blockers.join("; ")})`,
        );
      const saved = await saveAndAbortMerge(path, merge, {
        sessionId: session.id,
        pid: process.pid,
        lockPath: join(runtimePaths().locks, `${session.repositoryId}.lock`),
      });
      process.stdout.write(
        `${savedMergeLine(path, saved)} An earlier run of ${session.id} left it behind; this run redoes the merge.\n`,
      );
    }
    await assertIntegrationWorktreeReady(session, path);
    await alignIntegrationBranchWithTarget(repository, session, path);
    return;
  }
  const branchRef = `refs/heads/${repository.integrationBranch}`;
  const existing = await refCommit(repository.path, branchRef);
  if (session.integrationWorktreeDetached) {
    const staging = existing ?? session.targetCommitBeforeIntegration;
    if (!staging) throw new Error("Session is missing an integration baseline");
    await git(["worktree", "add", "--detach", path, staging], repository.path);
    session.integrationStagingBefore = existing ?? ZERO_OID;
    // Like the shared worktree's alignment, start from the synced target when
    // staging is behind it, never from the stale staging tip (BYT-218).
    session.conflictIntegrationHead = await fastForwardDetachedToTarget(
      repository,
      session,
      path,
      staging,
    );
    await writeSession(session);
    await assertIntegrationWorktreeReady(session, path);
    return;
  }
  if (existing) {
    await git(
      ["worktree", "add", path, repository.integrationBranch],
      repository.path,
    );
  } else {
    const targetCommit = session.targetCommitBeforeIntegration;
    if (!targetCommit)
      throw new Error("Session is missing target baseline metadata");
    await git(
      [
        "worktree",
        "add",
        "-b",
        repository.integrationBranch,
        path,
        targetCommit,
      ],
      repository.path,
    );
  }
  await assertIntegrationWorktreeReady(session, path);
  await alignIntegrationBranchWithTarget(repository, session, path);
}

async function mergeAndValidate(
  config: Config,
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  if (!session.readyCommit || !session.readyAt || !session.completionSummary) {
    throw new Error("Session is missing persisted ready metadata");
  }
  const integrationHead = await git(["rev-parse", "HEAD"], worktree);
  const merge = await measurePhase("merge", async () =>
    run("git", ["merge", "--no-ff", "--no-commit", session.readyCommit!], {
      cwd: worktree,
    }),
  );
  if (merge.code !== 0) {
    const conflicted = await unmergedFiles(worktree);
    if (conflicted.length === 0) {
      throw new Error(
        `Merge failed without reported conflicts: ${(
          merge.stderr || merge.stdout
        ).trim()}`,
      );
    }
    const nested =
      config.conflictResolutionMode === "nested-agent" ||
      config.conflictResolutionMode === "nested-codex";
    const prompt = await buildConflictPrompt(
      repository,
      session,
      integrationHead,
      conflicted,
      nested,
    );
    const promptPath = await writeLog(
      `${session.id}-conflict-prompt.txt`,
      prompt,
    );
    session.conflictPromptPath = promptPath;
    session.conflictIntegrationHead = integrationHead;
    session.awaitingConflictResolution = true;
    await snapshotRecoveryState(repository, session, worktree);
    await writeSession(session);
    if (nested) {
      await runAgent({
        config,
        harness: session.harness ?? "codex",
        purpose: "resolve",
        cwd: worktree,
        prompt,
      });
      if ((await git(["rev-parse", "HEAD"], worktree)) !== integrationHead)
        throw new Error(
          "Nested resolver changed integration HEAD; preserved for review",
        );
      const check = await run(
        "git",
        ["diff", "--check", "HEAD", "--", ...conflicted],
        {
          cwd: worktree,
          env: { ...process.env, LC_ALL: "C" },
        },
      );
      if (
        check.stdout.includes("leftover conflict marker") ||
        check.stderr.includes("leftover conflict marker")
      )
        throw new Error(
          "Nested resolver left conflict markers; preserved for review",
        );
      if (check.code !== 0 && !check.stdout.trim())
        throw new Error(
          "Could not inspect nested resolution; preserved for review",
        );
      await git(["add", "--", ...conflicted], worktree);
    } else {
      throw new Error(
        `Merge conflict requires resolution by the current agent session. ` +
          `Resolve and stage files in ${worktree} using ${promptPath}, then run seshx resume from ${session.worktreePath}`,
      );
    }
    const remaining = await unmergedFiles(worktree);
    if (remaining.length > 0)
      throw new Error(`Unresolved conflicts remain: ${remaining.join(", ")}`);
  }
  await snapshotRecoveryState(repository, session, worktree);
  await validateCommitAndFinish(repository, session, worktree);
}

async function assertResumableConflict(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  const context = await inspectGit(worktree);
  if (context.gitCommonDir !== repository.gitCommonDir) {
    throw new Error(
      `Integration worktree belongs to a different repository: ${worktree}`,
    );
  }
  if (
    context.branch !== repository.integrationBranch &&
    !(session.integrationWorktreeDetached && context.branch === null)
  ) {
    throw new Error(
      `Integration worktree is on ${context.branch ?? "detached HEAD"}, expected ${repository.integrationBranch}`,
    );
  }
  if (
    !session.conflictIntegrationHead ||
    context.head !== session.conflictIntegrationHead
  ) {
    throw new Error(
      `Integration HEAD changed since the conflict was preserved; expected ${session.conflictIntegrationHead ?? "recorded conflict HEAD"}`,
    );
  }
  if (!(await hasMergeInProgress(worktree))) {
    throw new Error(
      "The preserved integration worktree has no merge in progress",
    );
  }
  const mergeHead = await git(["rev-parse", "MERGE_HEAD"], worktree);
  if (mergeHead !== session.readyCommit) {
    throw new Error(
      `Preserved merge targets ${mergeHead}, expected ready commit ${session.readyCommit}`,
    );
  }
  const remaining = await unmergedFiles(worktree);
  if (remaining.length > 0) {
    throw new Error(
      `Resolve and stage all conflicts before resume: ${remaining.join(", ")}`,
    );
  }
}

async function assertResumableCommitFailure(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  const context = await inspectGit(worktree);
  if (context.gitCommonDir !== repository.gitCommonDir) {
    throw new Error(
      `Integration worktree belongs to a different repository: ${worktree}`,
    );
  }
  if (
    context.branch !== repository.integrationBranch &&
    !(session.integrationWorktreeDetached && context.branch === null)
  ) {
    throw new Error(
      `Integration worktree is on ${context.branch ?? "detached HEAD"}, expected ${repository.integrationBranch}`,
    );
  }
  if (!(await hasMergeInProgress(worktree))) {
    throw new Error(
      "The preserved integration worktree has no merge in progress",
    );
  }
  const mergeHead = await git(["rev-parse", "MERGE_HEAD"], worktree);
  if (mergeHead !== session.readyCommit) {
    throw new Error(
      `Preserved merge targets ${mergeHead}, expected ready commit ${session.readyCommit}`,
    );
  }
  const remaining = await unmergedFiles(worktree);
  if (remaining.length > 0) {
    throw new Error(
      `Preserved non-conflict retry unexpectedly has unresolved files: ${remaining.join(", ")}`,
    );
  }
  const expected = await run(
    "git",
    ["merge-tree", "--write-tree", context.head, session.readyCommit],
    { cwd: worktree },
  );
  const expectedTree = expected.stdout.split("\n", 1)[0]?.trim();
  if (expected.code !== 0 || !expectedTree) {
    throw new Error("Could not reconstruct the preserved clean merge tree");
  }
  const stagedTree = await git(["write-tree"], worktree);
  if (stagedTree !== expectedTree) {
    throw new Error(
      "Preserved integration index changed after the non-conflict failure; refusing automatic retry",
    );
  }
}

async function validateCommitAndFinish(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  repository = await withChecks(repository, worktree);
  // Local-target recovery always reruns the full commands in the queue.
  const validation =
    session.recoveryPhase === "local_target"
      ? {
          name: "full",
          integrationCommands: repository.integrationValidationCommands,
          bypassBuildQueue: false,
        }
      : selectValidation(
          repository,
          session.changedPaths ??
            (await changedPaths(
              worktree,
              sessionBase(session),
              session.readyCommit,
            )),
          session.validationTier !== "full" && sourceValidatedLocally(session),
        );
  const queueBypass = validationQueueBypass(validation);
  const setup = await measurePhase("integration_setup", async () =>
    runSetupWithRetry(repository, worktree),
  );
  recordPerformanceMetric("integrationSetupCacheHit", setup.cacheHit);
  recordPerformanceMetric("integrationSetupRetried", setup.retried);
  const tree = await git(["write-tree"], worktree);
  const reuseRepository =
    session.recoveryPhase === "local_target"
      ? { ...repository, validationCache: "off" as const }
      : repository;
  // Target movement limited to an opt-in tier's paths keeps source results
  // for the session's other commands; anything else reruns the full plan.
  const sourceReuse = await planSourceReuse({
    repository,
    session,
    worktree,
    mergedTree: tree,
    steps: validation.integrationCommands,
  });
  reportSourceReuse(sourceReuse);
  const integrationSteps = sourceReuse.steps;
  const integrationQueueBypass = queueBypassWithReuse(sourceReuse, queueBypass);
  const sessionPaths = await sessionChangedPaths(session, worktree);
  await withValidationReuse(
    reuseRepository,
    tree,
    integrationSteps,
    async () => {
      if ((await git(["write-tree"], worktree)) !== tree)
        throw new Error(
          "Integration tree changed while waiting for validation",
        );
      await assertNoUnstagedChanges(session, worktree);
      const cachedFingerprints =
        session.recoveryPhase === "local_target"
          ? new Set<string>()
          : await validationCacheFor(
              repository,
              session,
              tree,
              integrationSteps,
            );
      assertValidationNotRepeated(
        session,
        tree,
        integrationSteps,
        new Set([...cachedFingerprints, ...sourceReuse.reused]),
      );
      const successfulCommands: Command[] = [];
      let result;
      try {
        result = await measurePhase("integration_validation", async () =>
          runValidation(integrationSteps, worktree, {
            cachedFingerprints,
            sourceReuse: {
              fingerprints: sourceReuse.reused,
              reason: `target moved only by ${sourceReuse.tier} paths`,
            },
            sessionId: session.id,
            resourceWaitSeconds: (await readConfig()).lockWaitSeconds,
            phase: "integration",
            ...(integrationQueueBypass
              ? { queueBypass: integrationQueueBypass }
              : {}),
            ...(sessionPaths ? { changedPaths: sessionPaths } : {}),
            onCommandSuccess: async (command) => {
              successfulCommands.push(command);
            },
          }),
        );
        await recordValidationRecovery(repository, session, worktree, "passed");
      } catch (error) {
        if (error instanceof ValidationFailure) {
          rememberFailedValidation(session, tree, error.record);
          await recordValidationRecovery(
            repository,
            session,
            worktree,
            "failed",
            error.record,
          );
        }
        throw error;
      }
      await assertNoUnstagedChanges(session, worktree);
      if ((await git(["write-tree"], worktree)) !== tree)
        throw new Error("Integration tree changed during validation");
      for (const command of successfulCommands) {
        await recordValidationCache(repository, session, tree, command);
      }
      recordPerformanceMetric(
        "integrationValidationCacheHits",
        result.cacheHits,
      );
      recordPerformanceMetric(
        "integrationValidationCommandsRun",
        result.executed,
      );
      recordSourceReuseResult(sourceReuse, result.sourceReused ?? []);
      recordValidationReruns(session, result.reruns);
      forgetFailedValidation(session, tree);
      delete session.validationFailure;
    },
  );
  const integrationBranchAdvanced = await hasMergeInProgress(worktree);
  if (integrationBranchAdvanced) {
    await measurePhase("integration_commit", async () => {
      await preflightCommitSigning(repository, worktree, "integration commit");
      await git(
        withGpgProgram(repository.gpgProgram, [
          "commit",
          "-m",
          `Integrate ${session.id}: ${session.taskSummary}`,
        ]),
        worktree,
      );
    });
  } else {
    process.stdout.write(
      `Ready commit was already present on the integration branch; no merge commit needed.\n`,
    );
  }
  session.integratedCommit = await git(["rev-parse", "HEAD"], worktree);
  await recordStagingCommitRecovery(
    repository,
    session,
    session.integratedCommit,
  );
  if (session.recoveryPhase === "local_target" && session.localTargetRecovery) {
    session.localTargetRecovery.resultCommit = session.integratedCommit;
    await recordLocalTargetRecovery(repository, session);
    await writeSession(session);
  }
  // BYT-314: staging holds only promoted work. A validated commit that is
  // never promoted must not become the base another session integrates onto,
  // so the shared worktree's commit is moved back off staging here and staging
  // advances to the promoted commit only after promotion succeeds.
  if (integrationBranchAdvanced && !session.integrationWorktreeDetached)
    await holdStagingUntilPromotion(repository, worktree);
  session.integratedAt = new Date().toISOString();
  session.waitingForLock = false;
  session.awaitingConflictResolution = false;
  await writeSession(session);

  await runPostIntegrationAndPromote(
    repository,
    session,
    worktree,
    integrationBranchAdvanced || session.recoveryPhase === "local_target",
  );
}

async function tryDirectIntegration(
  repository: RepositoryConfig,
  session: Session,
  validation: SelectedValidation,
  integrationWorktree: string,
): Promise<boolean> {
  if (!validation.bypassIntegrationWorktree) return false;
  if (!sourceValidatedLocally(session)) {
    process.stdout.write(
      "Direct integration bypass skipped: ready commit was not validated by seshx validate.\n",
    );
    return false;
  }
  if (
    validation.integrationCommands.length > 0 ||
    repository.postIntegrationCommands.length > 0
  ) {
    process.stdout.write(
      "Direct integration bypass skipped: integration or post-integration commands require a worktree.\n",
    );
    return false;
  }
  if (!session.readyCommit) return false;
  await refreshTargetBaseline(repository, session);
  const branchRef = `refs/heads/${repository.integrationBranch}`;
  const existingIntegrationHead = await refCommit(repository.path, branchRef);
  const targetCommit = session.targetCommitBeforeIntegration;
  if (!targetCommit) return false;
  let integrationHead = existingIntegrationHead ?? targetCommit;
  if (existingIntegrationHead && existingIntegrationHead !== targetCommit) {
    const stagingBehindTarget = await run(
      "git",
      ["merge-base", "--is-ancestor", existingIntegrationHead, targetCommit],
      { cwd: repository.path },
    );
    if (stagingBehindTarget.code !== 0) return false;
    integrationHead = targetCommit;
  }
  if (!integrationHead) return false;

  let integratedCommit: string;
  const ancestor = await run(
    "git",
    ["merge-base", "--is-ancestor", integrationHead, session.readyCommit],
    { cwd: repository.path },
  );
  if (ancestor.code === 0) {
    integratedCommit = session.readyCommit;
  } else {
    const mergeTree = await run(
      "git",
      ["merge-tree", "--write-tree", integrationHead, session.readyCommit],
      { cwd: repository.path },
    );
    if (mergeTree.code !== 0) {
      process.stdout.write(
        "Direct integration bypass found a conflict or unsupported Git; using the integration worktree.\n",
      );
      return false;
    }
    const tree = mergeTree.stdout.split("\n", 1)[0]?.trim();
    if (!tree) return false;
    const signCommit = await commitSigningEnabled(repository.path);
    if (signCommit) {
      await preflightCommitSigning(
        repository,
        repository.path,
        "direct integration commit",
      );
    }
    integratedCommit = await git(
      withGpgProgram(repository.gpgProgram, [
        "commit-tree",
        tree,
        "-p",
        integrationHead,
        "-p",
        session.readyCommit,
        ...(signCommit ? ["-S"] : []),
        "-m",
        `Integrate ${session.id}: ${session.taskSummary}`,
      ]),
      repository.path,
    );
  }

  if (
    !(await removeOwnedIntegrationWorktree(repository, integrationWorktree))
  ) {
    process.stdout.write(
      "Direct integration bypass skipped: integration worktree is not safely removable.\n",
    );
    return false;
  }
  if (await isBranchCheckedOut(repository, branchRef)) {
    process.stdout.write(
      "Direct integration bypass skipped: integration branch is checked out in another worktree.\n",
    );
    return false;
  }
  // Staging advances only once promotion succeeds (BYT-314).
  session.integratedCommit = integratedCommit;
  await recordStagingCommitRecovery(repository, session, integratedCommit);
  session.integratedAt = new Date().toISOString();
  session.waitingForLock = false;
  session.awaitingConflictResolution = false;
  session.postIntegrationResults = [];
  await runPostIntegrationAndPromote(repository, session, integrationWorktree);
  return true;
}

async function captureTargetExpectation(
  repository: RepositoryConfig,
  session: Session,
  refreshSharedRemote = false,
): Promise<void> {
  const branch = targetBranch(repository);
  let commit =
    (await refCommit(repository.path, `refs/heads/${branch}`)) ??
    (branch === repository.integrationBranch
      ? await refCommit(
          repository.path,
          `refs/heads/${repository.defaultBranch}`,
        )
      : null);
  if (!commit) throw new Error(`Target branch not found: ${branch}`);
  const promotion = pullRequestPromotion(repository);
  if (refreshSharedRemote && promotion?.mode === "shared-target") {
    const remote = await fetchSharedTarget(
      repository,
      promotion.remote,
      branch,
    );
    if (remote) {
      const localContainsRemote = await run(
        "git",
        ["merge-base", "--is-ancestor", remote, commit],
        { cwd: repository.path },
      );
      if (localContainsRemote.code !== 0) {
        const remoteContainsLocal = await run(
          "git",
          ["merge-base", "--is-ancestor", commit, remote],
          { cwd: repository.path },
        );
        if (remoteContainsLocal.code === 0) {
          await promoteValidatedCommit(repository, remote, commit);
        } else if (
          // BYT-413: a target holding only a known session's unpushed
          // integration is restored to the remote; anything else is refused.
          !(await recoverDivergedTarget({
            repository,
            session,
            remoteName: promotion.remote,
            local: commit,
            remote,
          }))
        ) {
          throw new Error(
            `Remote ${promotion.remote}/${branch} history was replaced or diverged: fetched ${remote}, local target ${commit}. No unfinished session records ${commit} as its unpushed integration. Refusing to establish an integration baseline; inspect the remote history manually. ${remoteTipSource(promotion.remote, branch)}`,
          );
        }
        commit = remote;
      }
      session.remoteRecoveryBaseline = remote;
      session.remoteRecoveryAttempts = 0;
    }
  }
  session.targetBranch = branch;
  session.targetCommitBeforeIntegration = commit;
  await writeSession(session);
}

async function fetchSharedTarget(
  repository: RepositoryConfig,
  remote: string,
  branch: string,
): Promise<string | undefined> {
  const advertised = await run(
    "git",
    ["ls-remote", "--exit-code", "--heads", remote, branch],
    { cwd: repository.path },
  );
  if (advertised.code === 2) return undefined;
  if (advertised.code !== 0) {
    throw new Error(
      `Could not inspect shared target ${remote}/${branch}: ${(advertised.stderr || advertised.stdout).trim()}`,
    );
  }
  const fetched = await fetchRemoteBranchTip(repository.path, remote, branch);
  if (!fetched.ok) {
    throw new Error(
      `Could not fetch shared target ${remote}/${branch}: ${fetched.detail}`,
    );
  }
  return fetched.commit;
}

const ZERO_OID = "0000000000000000000000000000000000000000";

/** Automatic re-integrations one `integrate` or `resume` run may make. */
const MAX_TARGET_REINTEGRATIONS = 3;
/** Re-integrations made so far in this process, by session. */
const targetReintegrationsThisRun = new Map<string, number>();

async function commitContains(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  return (
    (
      await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
        cwd,
      })
    ).code === 0
  );
}

/**
 * Re-reads the local target once the integration worktree exists, right
 * before the session is merged into it. Anything that advanced it after the
 * baseline was captured (a sync from the remote, a commit in the target
 * checkout) becomes the new baseline, so the integration is built on the
 * newest tip. Rewritten history is left for promotion to refuse.
 */
async function refreshTargetBaseline(
  repository: RepositoryConfig,
  session: Session,
): Promise<void> {
  const branch = session.targetBranch;
  const recorded = session.targetCommitBeforeIntegration;
  if (!branch || !recorded || branch === repository.integrationBranch) return;
  const current = await refCommit(repository.path, `refs/heads/${branch}`);
  if (
    !current ||
    current === recorded ||
    !(await commitContains(repository.path, recorded, current))
  )
    return;
  process.stdout.write(
    `Target ${branch} advanced from ${recorded} to ${current} before integration started; integrating onto ${current}.\n`,
  );
  session.targetCommitBeforeIntegration = current;
  await writeSession(session);
}

/**
 * Moves a new detached integration worktree from the staging tip `head` to
 * the freshly re-read target and returns the resulting HEAD. Like the shared
 * worktree's alignment, staging ahead of or diverged from the target (such as
 * another session's unpromoted or failed integration) is refused, so it never
 * rides along in this session's delivery (BYT-314).
 */
async function fastForwardDetachedToTarget(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
  head: string,
): Promise<string> {
  await refreshTargetBaseline(repository, session);
  const target = session.targetCommitBeforeIntegration;
  if (!target) throw new Error("Session is missing target baseline metadata");
  await moveStagingCheckoutToTarget(
    repository,
    session,
    worktree,
    head,
    target,
  );
  return target;
}

async function alignIntegrationBranchWithTarget(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  // Re-read the target now that the worktree exists, so a sync that landed
  // while it was being prepared is integrated onto rather than missed.
  await refreshTargetBaseline(repository, session);
  const target = session.targetCommitBeforeIntegration;
  if (!target) throw new Error("Session is missing target baseline metadata");
  const staging = await git(["rev-parse", "HEAD"], worktree);
  await moveStagingCheckoutToTarget(
    repository,
    session,
    worktree,
    staging,
    target,
  );
}

/**
 * Fast-forwards an integration checkout at staging tip `staging` to `target`.
 * Staging that is ahead of or diverged from the target holds work that was
 * never promoted; integrating onto it would deliver that work too.
 */
async function moveStagingCheckoutToTarget(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
  staging: string,
  target: string,
): Promise<void> {
  if (staging === target) return;
  if (await commitContains(worktree, staging, target)) {
    await git(["merge", "--ff-only", "--no-edit", target], worktree);
    return;
  }
  const relation = (await commitContains(worktree, target, staging))
    ? "ahead of"
    : "divergent from";
  throw new Error(
    `Staging branch ${repository.integrationBranch} at ${staging} is ${relation} target ${session.targetBranch} at ${target}. Run seshx reconcile to audit historical integrations before starting new work.`,
  );
}

/**
 * Moves the shared integration worktree's new merge commit back off staging,
 * keeping it as the session's validated (and recovery-ref protected) commit.
 * Staging advances to it only after promotion succeeds.
 */
async function holdStagingUntilPromotion(
  repository: RepositoryConfig,
  worktree: string,
): Promise<void> {
  if (targetBranch(repository) === repository.integrationBranch) return;
  const before = await git(["rev-parse", "HEAD^1"], worktree);
  await git(["reset", "--keep", before], worktree);
}

/**
 * Advances staging to the commit just promoted to the target, when staging
 * is an ancestor of it. A clean canonical worktree holding staging is
 * fast-forwarded in place; staging held by preserved review state, or that
 * moved elsewhere, is left alone and fast-forwards at the next integration.
 */
async function advanceStagingToPromoted(
  repository: RepositoryConfig,
  session: Session,
): Promise<void> {
  const promoted = session.promotedCommit;
  if (!promoted || targetBranch(repository) === repository.integrationBranch)
    return;
  const branchRef = `refs/heads/${repository.integrationBranch}`;
  const staging = await refCommit(repository.path, branchRef);
  if (staging === promoted) return;
  const leave = () =>
    process.stdout.write(
      `Left ${repository.integrationBranch} at ${staging ?? "(missing)"}; another worktree holds it or it moved. It fast-forwards to the promoted target at the next integration.\n`,
    );
  if (staging && !(await commitContains(repository.path, staging, promoted)))
    return void leave();
  const holders = (await listWorktrees(repository.path)).filter(
    (item) => item.branch === branchRef,
  );
  const holder = holders[0];
  if (holders.length > 1) return void leave();
  if (holder) {
    if (
      holder.head === staging &&
      (await pathExists(holder.path)) &&
      !(await hasMergeInProgress(holder.path)) &&
      // No tracked changes. Untracked files the fast-forward would overwrite
      // make it refuse; a status failure (such as an inaccessible tracked
      // file the integration already preserves) does not throw here.
      (
        await run("git", ["diff", "--quiet", "HEAD", "--"], {
          cwd: holder.path,
        })
      ).code === 0 &&
      (
        await run("git", ["merge", "--ff-only", "--no-edit", promoted], {
          cwd: holder.path,
        })
      ).code === 0
    )
      return;
    return void leave();
  }
  const update = await run(
    "git",
    ["update-ref", branchRef, promoted, staging ?? ZERO_OID],
    { cwd: repository.path },
  );
  if (update.code !== 0) leave();
}

async function runPostIntegrationAndPromote(
  repository: RepositoryConfig,
  session: Session,
  integrationWorktree: string,
  integrationBranchAdvanced = true,
  includePullRequest = true,
): Promise<void> {
  session.recoveryPhase = "promotion";
  await writeSession(session);
  let targetWorktree: string | undefined;
  try {
    targetWorktree = await measurePhase("promotion", async () =>
      completePromotion(
        repository,
        session,
        integrationBranchAdvanced &&
          repository.postIntegrationCommands.length > 0,
      ),
    );
  } catch (error) {
    // A remote replay (no pull request step here) keeps its own recovery.
    if (!(error instanceof TargetMovedError) || !includePullRequest)
      throw error;
    // The re-integration promotes, runs post-integration checks and
    // completes the pull request itself; nothing is left to do here.
    await reintegrateOntoMovedTarget(repository, session, error);
    return;
  }
  await advanceStagingToPromoted(repository, session);
  if (integrationBranchAdvanced) {
    session.recoveryPhase = "post_integration";
    await writeSession(session);
    const commandWorktree =
      targetBranch(repository) === repository.integrationBranch
        ? integrationWorktree
        : targetWorktree;
    if (repository.postIntegrationCommands.length > 0 && !commandWorktree) {
      throw new Error(
        `Target branch ${targetBranch(repository)} has no checked-out worktree for post-integration commands`,
      );
    }
    session.postIntegrationResults = await measurePhase(
      "post_integration",
      async () =>
        runCommandList(
          repository.postIntegrationCommands,
          commandWorktree ?? integrationWorktree,
          "post-integration command",
        ),
    );
    await writeSession(session);
    const failed = session.postIntegrationResults.find(
      (result) => result.exitCode !== 0,
    );
    if (failed) {
      throw new Error(
        `Post-integration check failed after target promotion (${failed.exitCode}): ${failed.command.join(" ")}`,
      );
    }
  } else {
    session.postIntegrationResults = [];
  }
  if (includePullRequest)
    await completePullRequestPromotion(repository, session);
}

/**
 * The target moved past a validated integration before it was promoted.
 * Instead of stopping for `seshx resume`, run the same local target
 * reconciliation resume uses: merge the newer target in an isolated worktree,
 * revalidate fully and promote. Bounded per run; a conflict still stops for
 * review exactly as on resume.
 */
async function reintegrateOntoMovedTarget(
  repository: RepositoryConfig,
  session: Session,
  moved: TargetMovedError,
): Promise<void> {
  const attempt = (targetReintegrationsThisRun.get(session.id) ?? 0) + 1;
  const branch = session.targetBranch ?? targetBranch(repository);
  if (attempt > MAX_TARGET_REINTEGRATIONS) {
    const reintegrated = (session.targetReintegrations ?? [])
      .slice(-MAX_TARGET_REINTEGRATIONS)
      .map((item) => item.targetCommit);
    const message = `Target ${branch} kept moving: ${session.id} was re-integrated and revalidated ${MAX_TARGET_REINTEGRATIONS} times (onto ${reintegrated.join(", ")}), and ${branch} moved again to ${moved.targetCommit} before promotion. The validated integration ${session.integratedCommit} is preserved on ${repository.integrationBranch}. Once ${branch} settles, run seshx resume to re-integrate onto its newest tip and revalidate.`;
    session.latestError = message;
    await writeSession(session);
    throw new PromotionBlockedError(message);
  }
  targetReintegrationsThisRun.set(session.id, attempt);
  await reconcileLocalTarget(repository, session, false, attempt);
}

async function completePullRequestPromotion(
  repository: RepositoryConfig,
  session: Session,
): Promise<void> {
  session.recoveryPhase = "pull_request";
  await writeSession(session);
  const { lockWaitSeconds } = await readConfig();
  const pullRequestUrl = await measurePhase("pull_request", async () =>
    promoteByPullRequest(repository, session, {
      turnWaitMs: lockWaitSeconds * 1000,
      replay: async (remoteCommit) =>
        recoverMovedRemoteTarget(repository, session, remoteCommit),
    }),
  );
  if (pullRequestUrl) {
    session.pullRequestUrl = pullRequestUrl;
    session.remotePromotedAt = new Date().toISOString();
  }
  await writeSession(session);
  await promoteReplayAfterPush(repository, session);
  session.status = "succeeded";
  await archiveRecoveryBundle(session);
  delete session.recoveryPhase;
  delete session.latestError;
  await writeSession(session);
}

/** True when `path` is a worktree of this repository, exactly clean at `commit`. */
async function isExactCleanWorktree(
  repository: RepositoryConfig,
  path: string,
  commit: string,
  branch: string | null,
): Promise<boolean> {
  if (!(await pathExists(path))) return false;
  const context = await inspectGit(path);
  return (
    context.gitCommonDir === repository.gitCommonDir &&
    context.branch === branch &&
    context.head === commit &&
    !(await hasMergeInProgress(path)) &&
    (await isClean(path))
  );
}

/**
 * Chooses where to replay a validated commit on a moved remote target: always
 * a session-owned detached worktree (a recorded one still clean at that
 * commit, or a new one). The shared integration worktree holds the staging
 * branch; a failed replay left there would pin staging to unpushed work
 * (BYT-413), and it may hold another session's unfinished merge, which is
 * never reset, cleaned or aborted.
 */
async function selectRemoteRecoveryWorktree(
  repository: RepositoryConfig,
  session: Session,
): Promise<{ path: string; detached: boolean }> {
  const validated = session.integratedCommit;
  if (!validated)
    throw new Error("Remote recovery is missing the validated commit");
  for (const owned of [
    session.remoteRecoveryWorktree,
    session.localTargetRecovery?.worktree,
    session.integrationWorktreeDetached
      ? session.integrationWorktreePath
      : undefined,
  ]) {
    if (
      owned &&
      (await isExactCleanWorktree(repository, owned, validated, null))
    )
      return { path: owned, detached: true };
  }
  const path = join(
    (await worktreePaths(repository.path)).recoveryWorktrees,
    session.id,
    `remote-${Date.now()}-${(session.remoteRecoveryAttempts ?? 0) + 1}`,
  );
  await mkdir(dirname(path), { recursive: true });
  await git(["worktree", "add", "--detach", path, validated], repository.path);
  process.stdout.write(
    `Replaying on the remote target in session-owned worktree ${path}\n`,
  );
  return { path, detached: true };
}

async function recoverMovedRemoteTarget(
  repository: RepositoryConfig,
  session: Session,
  remoteCommit: string,
): Promise<void> {
  const selected = await selectRemoteRecoveryWorktree(repository, session);
  const worktree = selected.path;
  const context = await inspectGit(worktree);
  if (
    !(await isExactCleanWorktree(
      repository,
      worktree,
      session.integratedCommit!,
      selected.detached ? null : repository.integrationBranch,
    ))
  ) {
    throw new Error(
      `Remote recovery worktree ${worktree} is not in the exact clean validated state ${session.integratedCommit}; refusing remote recovery`,
    );
  }
  if (selected.detached) {
    session.remoteRecoveryWorktree = worktree;
    session.integrationWorktreePath = worktree;
    session.integrationWorktreeDetached = true;
  } else delete session.remoteRecoveryWorktree;
  session.remoteRecoveryCommit = remoteCommit;
  if (!session.remoteRecoveryBaseline) {
    if (!session.targetCommitBeforeIntegration) {
      throw new Error("Session is missing target baseline metadata");
    }
    session.remoteRecoveryBaseline = session.targetCommitBeforeIntegration;
  }
  session.remoteRecoveryAttempts = (session.remoteRecoveryAttempts ?? 0) + 1;
  await withdrawRejectedPromotion(repository, session, remoteCommit);
  session.recoveryPhase = "remote_promotion";
  session.conflictIntegrationHead = context.head;
  session.awaitingConflictResolution = true;
  await writeSession(session);
  const merge = await run(
    "git",
    ["merge", "--no-ff", "--no-commit", remoteCommit],
    { cwd: worktree },
  );
  if (merge.code !== 0) {
    const conflicted = await unmergedFiles(worktree);
    if (conflicted.length === 0) {
      throw new Error(
        `Could not replay validated integration on remote target ${remoteCommit}: ${(merge.stderr || merge.stdout).trim()}`,
      );
    }
    session.status = "needs_review";
    session.latestError =
      `Remote target recovery conflicts with ${remoteCommit}: ${conflicted.join(", ")}. ` +
      `Resolve and stage files in ${worktree}, then run seshx resume from ${session.worktreePath}`;
    await writeSession(session);
    throw new Error(session.latestError);
  }
  await validateRemoteRecoveryAndContinue(repository, session, worktree);
}

/**
 * BYT-413: the push of this session's locally promoted commit was rejected
 * because the remote moved. Until a replay is validated and pushed, the local
 * target goes back to the commit it held before this session promoted, which
 * the remote already contains, so a failed or abandoned replay never leaves
 * it diverged. The promoted commit stays as the session's validated commit
 * and under a preservation ref; the target moves on once the replay is pushed.
 */
async function withdrawRejectedPromotion(
  repository: RepositoryConfig,
  session: Session,
  remoteCommit: string,
): Promise<void> {
  const promoted = session.promotedCommit;
  const before = session.targetCommitBeforeIntegration;
  const branch = targetBranch(repository);
  if (!promoted || !before || promoted === before) return;
  if (
    (await refCommit(repository.path, `refs/heads/${branch}`)) !== promoted ||
    !(await commitContains(repository.path, before, remoteCommit))
  )
    return;
  const outcome = await withdrawLocalPromotion(
    repository,
    session.id,
    promoted,
    before,
    "remote_replay",
  );
  if ("blocked" in outcome) {
    process.stderr.write(
      `Warning: ${branch} keeps the unpushed ${promoted} of ${session.id} while it replays on the remote: ${outcome.blocked}. If the replay does not finish, a later integration, or seshx restore-target, restores ${branch} once that checkout is clean.\n`,
    );
    return;
  }
  (session.withdrawnLocalPromotions ??= []).push(outcome.withdrawn);
  await writeSession(session);
  process.stdout.write(
    `Moved ${branch} back from the unpushed ${promoted} to ${before} until the replay of ${session.id} is validated and pushed.\n`,
  );
}

/**
 * The unfinished merge a run of this session may have left under its own
 * lock when it stopped, so resume can reclaim that lock only over exactly
 * this merge: mid local-target recovery, or mid remote-target replay (where
 * the local target may already hold a result).
 */
async function resumeStaleMergeExpectation(
  repository: RepositoryConfig,
  session: Session,
): Promise<StaleMergeExpectation | undefined> {
  if (
    session.recoveryPhase === "local_target" &&
    session.localTargetRecovery &&
    !session.localTargetRecovery.resultCommit
  )
    return {
      worktree: session.localTargetRecovery.worktree,
      head: session.localTargetRecovery.baseCommit,
      mergeHead: session.localTargetRecovery.targetCommit,
    };
  if (
    session.recoveryPhase === "remote_promotion" &&
    session.conflictIntegrationHead &&
    session.remoteRecoveryCommit
  )
    return {
      worktree:
        session.remoteRecoveryWorktree ??
        join(
          (await worktreePaths(repository.path)).worktrees,
          session.repositoryId,
        ),
      head: session.conflictIntegrationHead,
      mergeHead: session.remoteRecoveryCommit,
    };
  // The plain integration conflict: the owner died while the merge of its
  // ready commit waited for resolution in its integration worktree.
  if (
    !session.recoveryPhase &&
    session.awaitingConflictResolution &&
    session.conflictIntegrationHead &&
    session.readyCommit
  )
    return {
      worktree:
        session.integrationWorktreePath ??
        join(
          (await worktreePaths(repository.path)).worktrees,
          session.repositoryId,
        ),
      head: session.conflictIntegrationHead,
      mergeHead: session.readyCommit,
    };
  return undefined;
}

async function resumeRemotePromotion(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  const context = await inspectGit(worktree);
  const expectedBranch =
    session.remoteRecoveryWorktree === worktree
      ? null
      : repository.integrationBranch;
  if (
    context.gitCommonDir !== repository.gitCommonDir ||
    context.branch !== expectedBranch ||
    context.head !== session.conflictIntegrationHead ||
    !(await hasMergeInProgress(worktree)) ||
    (await git(["rev-parse", "MERGE_HEAD"], worktree)) !==
      session.remoteRecoveryCommit
  ) {
    throw new Error("Preserved remote target recovery state is ambiguous");
  }
  const remaining = await unmergedFiles(worktree);
  if (remaining.length > 0) {
    throw new Error(
      `Resolve and stage all conflicts before resume: ${remaining.join(", ")}`,
    );
  }
  const replay = await refreshFailedRemoteReplay(repository, session, worktree);
  await validateRemoteRecoveryAndContinue(repository, session, replay);
  await completePullRequestPromotion(repository, session);
}

/**
 * A preserved remote replay whose validation failed is revalidated unchanged
 * only while the remote target still points at the commit it merged. When the
 * target moved on (often with the fix for that failure), the replay is rebuilt
 * on the newer target in a new session-owned worktree. The failed merge stays
 * untouched in its worktree and in the session's refresh history, and the
 * refresh never counts as one of the automatic remote recovery attempts.
 */
async function refreshFailedRemoteReplay(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<string> {
  const promotion = pullRequestPromotion(repository);
  const previous = session.remoteRecoveryCommit;
  const head = session.conflictIntegrationHead;
  if (
    !session.validationFailure ||
    !promotion ||
    promotion.mode !== "shared-target" ||
    !previous ||
    !head
  )
    return worktree;
  const branch = targetBranch(repository);
  const label = `${promotion.remote}/${branch}`;
  const fetched = await fetchRemoteBranchTip(
    repository.path,
    promotion.remote,
    branch,
  );
  if (!fetched.ok) {
    process.stderr.write(
      `Warning (resume): could not fetch ${label} to check for a newer target; revalidating the preserved replay of ${previous}: ${fetched.detail}\n`,
    );
    return worktree;
  }
  const current = fetched.commit;
  if (current === previous) return worktree;
  const preserved = `The failed replay of ${previous} is preserved in ${worktree}`;
  if (
    (
      await run("git", ["merge-base", "--is-ancestor", previous, current], {
        cwd: repository.path,
      })
    ).code !== 0
  )
    throw new Error(
      `Remote ${label} moved to ${current}, which does not descend from the failed replay's target ${previous}. Refusing to refresh the replay because rewritten history needs manual inspection; no force push was attempted. ${remoteTipSource(promotion.remote, branch)} ${preserved}`,
    );
  const path = join(
    (await worktreePaths(repository.path)).recoveryWorktrees,
    session.id,
    `remote-${Date.now()}-refresh-${(session.remoteRecoveryRefreshHistory?.length ?? 0) + 1}`,
  );
  await mkdir(dirname(path), { recursive: true });
  await git(["worktree", "add", "--detach", path, head], repository.path);
  const merge = await run("git", ["merge", "--no-ff", "--no-commit", current], {
    cwd: path,
  });
  const conflicted = merge.code === 0 ? [] : await unmergedFiles(path);
  if (merge.code !== 0 && conflicted.length === 0)
    throw new Error(
      `Could not refresh the remote replay from ${previous} to ${current} in ${path}: ${(merge.stderr || merge.stdout).trim()}. ${preserved}`,
    );
  if (merge.code === 0 && !(await hasMergeInProgress(path)))
    throw new Error(
      `Remote ${label} at ${current} already contains the validated commit ${head}; refusing to refresh the replay from ${previous}. ${preserved}`,
    );
  (session.remoteRecoveryRefreshHistory ??= []).push({
    fromCommit: previous,
    toCommit: current,
    refreshedAt: new Date().toISOString(),
    preservedWorktree: worktree,
    worktree: path,
    validationFailure: session.validationFailure,
  });
  session.remoteRecoveryWorktree = path;
  session.integrationWorktreePath = path;
  session.integrationWorktreeDetached = true;
  session.remoteRecoveryCommit = current;
  delete session.validationFailure;
  await writeSession(session);
  process.stdout.write(
    `Refreshed the remote replay of ${session.id} from ${previous} to ${current} (${label} moved on after validation failed). ${preserved}; the rebuilt replay in ${path} runs full validation.\n`,
  );
  if (conflicted.length > 0)
    throw new Error(
      `Refreshed remote replay from ${previous} to ${current} conflicts: ${conflicted.join(", ")}. Resolve and stage files in ${path}, then run seshx resume from ${session.worktreePath}. ${preserved}`,
    );
  return path;
}

async function validateRemoteRecoveryAndContinue(
  repository: RepositoryConfig,
  session: Session,
  worktree: string,
): Promise<void> {
  repository = await withChecks(repository, worktree);
  // A remote replay can change any part of the combined tree, so always run
  // the repository's full integration validation without session-tier caches.
  await runSetupWithRetry(repository, worktree);
  const sessionPaths = await sessionChangedPaths(session, worktree);
  const tree = await git(["write-tree"], worktree);
  assertValidationNotRepeated(
    session,
    tree,
    repository.integrationValidationCommands,
  );
  let result;
  try {
    result = await runValidation(
      repository.integrationValidationCommands,
      worktree,
      {
        sessionId: session.id,
        resourceWaitSeconds: (await readConfig()).lockWaitSeconds,
        phase: "integration",
        ...(sessionPaths ? { changedPaths: sessionPaths } : {}),
      },
    );
  } catch (error) {
    if (error instanceof ValidationFailure)
      rememberFailedValidation(session, tree, error.record);
    throw error;
  }
  forgetFailedValidation(session, tree);
  recordValidationReruns(session, result.reruns);
  delete session.validationFailure;
  await assertNoUnstagedChanges(session, worktree);
  await preflightCommitSigning(
    repository,
    worktree,
    "remote recovery integration commit",
  );
  await git(
    withGpgProgram(repository.gpgProgram, [
      "commit",
      "-m",
      `Replay ${session.id} on remote ${session.targetBranch}`,
    ]),
    worktree,
  );
  const replayed = await git(["rev-parse", "HEAD"], worktree);
  // Staging advances to the replay once it is promoted (BYT-314); a replay
  // moved off the shared worktree keeps a recovery ref meanwhile.
  if (session.remoteRecoveryWorktree !== worktree) {
    await recordStagingCommitRecovery(repository, session, replayed);
    await holdStagingUntilPromotion(repository, worktree);
  }
  session.integratedCommit = replayed;
  session.integratedAt = new Date().toISOString();
  // BYT-413: the local target moves to the replay only after it is pushed
  // (promoteReplayAfterPush); a failed push or later stop leaves it alone.
  session.remoteReplayCommit = replayed;
  session.recoveryPhase = "pull_request";
  session.awaitingConflictResolution = false;
  delete session.conflictIntegrationHead;
  await writeSession(session);
}

/**
 * BYT-413: once the validated replay is on the remote, fast-forward the local
 * target to it and run post-integration checks there. The target may have
 * been moved back or restored since the original promotion, so the
 * expectation is its current commit, which the replay must contain.
 */
async function promoteReplayAfterPush(
  repository: RepositoryConfig,
  session: Session,
): Promise<void> {
  const replay = session.remoteReplayCommit;
  if (!replay) return;
  const branch = targetBranch(repository);
  const local = await refCommit(repository.path, `refs/heads/${branch}`);
  if (!local) throw new Error(`Target branch not found: ${branch}`);
  if (
    local !== replay &&
    !(await commitContains(repository.path, local, replay))
  )
    throw new PromotionBlockedError(
      `The replay ${replay} of ${session.id} is pushed, but local ${branch} at ${local} is not an ancestor of it, so ${branch} was left unchanged. Inspect ${branch}; once it is an ancestor of ${replay}, run seshx resume --session ${session.id}.`,
    );
  session.targetCommitBeforeIntegration = local;
  delete session.remoteReplayCommit;
  await writeSession(session);
  await runPostIntegrationAndPromote(
    repository,
    session,
    session.integrationWorktreePath ?? repository.path,
    true,
    false,
  );
}

async function completePromotion(
  repository: RepositoryConfig,
  session: Session,
  requireCheckedOutTarget = false,
): Promise<string | undefined> {
  if (!session.integratedCommit || !session.targetCommitBeforeIntegration) {
    throw new Error(
      "Session is missing validated integration promotion metadata",
    );
  }
  await assertDeliversOnlyOwnWork({
    cwd: repository.path,
    session,
    tip: session.integratedCommit,
    onTarget: [
      session.targetCommitBeforeIntegration,
      // Work promoted since the baseline is on the target too; a moved target
      // is then handled by promotion's re-integration.
      await refCommit(
        repository.path,
        `refs/heads/${targetBranch(repository)}`,
      ),
      session.remoteRecoveryCommit,
      session.remoteRecoveryBaseline,
    ],
    action: `promotion to ${targetBranch(repository)}`,
  });
  let targetWorktree: string | undefined;
  try {
    targetWorktree = await promoteValidatedCommit(
      repository,
      session.integratedCommit,
      session.targetCommitBeforeIntegration,
      requireCheckedOutTarget,
    );
  } catch (error) {
    if (error instanceof PromotionBlockedError) {
      session.status = "promotion_pending";
      session.recoveryPhase = "promotion";
      session.latestError = error.message;
      await writeSession(session);
    }
    throw error;
  }
  session.promotedCommit = session.integratedCommit;
  session.promotedAt ??= new Date().toISOString();
  delete session.latestError;
  await writeSession(session);
  return targetWorktree;
}

export function withGpgProgram(
  gpgProgram: string | undefined,
  args: string[],
): string[] {
  return gpgProgram ? ["-c", `gpg.program=${gpgProgram}`, ...args] : args;
}

async function commitSigningEnabled(cwd: string): Promise<boolean> {
  const result = await run(
    "git",
    ["config", "--bool", "--get", "commit.gpgSign"],
    { cwd },
  );
  return result.code === 0 && result.stdout.trim() === "true";
}

async function isBranchCheckedOut(
  repository: RepositoryConfig,
  branchRef: string,
): Promise<boolean> {
  const output = await git(
    ["worktree", "list", "--porcelain"],
    repository.path,
  );
  return output.split("\n").some((line) => line === `branch ${branchRef}`);
}

async function removeOwnedIntegrationWorktree(
  repository: RepositoryConfig,
  path: string,
): Promise<boolean> {
  if (!(await pathExists(path))) return true;
  const context = await inspectGit(path);
  if (
    context.gitCommonDir !== repository.gitCommonDir ||
    context.branch !== repository.integrationBranch ||
    (await hasMergeInProgress(path)) ||
    !(await isClean(path))
  ) {
    return false;
  }
  const result = await run("git", ["worktree", "remove", path], {
    cwd: repository.path,
  });
  return result.code === 0;
}

/**
 * Paths the session's commits changed, for rerunning failing test files it
 * did not change. Undefined (no rerun) when they cannot be read.
 */
async function sessionChangedPaths(
  session: Session,
  worktree: string,
): Promise<string[] | undefined> {
  if (session.changedPaths) return session.changedPaths;
  if (!session.readyCommit) return undefined;
  try {
    return await changedPaths(
      worktree,
      sessionBase(session),
      session.readyCommit,
    );
  } catch {
    return undefined;
  }
}

async function assertNoUnstagedChanges(
  session: Session,
  worktree: string,
): Promise<void> {
  const observation = await observeGitState(worktree);
  const unsafe = observation.paths.filter(
    (path) =>
      (path.status === "??" || (!!path.status && path.status[1] !== " ")) &&
      !isAllowedIntegrationInaccessible(session, path),
  );
  if (observation.unscopedErrors.length > 0) {
    throw new Error(
      `Integration Git observation was indeterminate: ${observation.unscopedErrors.join("; ")}`,
    );
  }
  if (unsafe.length > 0) {
    throw new Error(
      `Validation or conflict resolution left unstaged/untracked changes: ${unsafe
        .map((path) => path.path)
        .join(", ")}`,
    );
  }
}

async function assertIntegrationWorktreeReady(
  session: Session,
  worktree: string,
): Promise<void> {
  const observation = await observeGitState(worktree);
  const unsafe = observation.paths.filter(
    (path) => !isAllowedIntegrationInaccessible(session, path),
  );
  if (observation.unscopedErrors.length > 0 || unsafe.length > 0) {
    throw new Error(
      `Integration worktree is not clean; unsafe observable paths: ${unsafe.map((path) => path.path).join(", ") || observation.unscopedErrors.join("; ")}`,
    );
  }
  for (const path of observation.paths) {
    process.stderr.write(
      `Warning (integration worktree): ${path.path} remains inaccessible, tracked, unstaged, and outside the task diff; preserving the integration branch version (disk contents were not verified)\n`,
    );
  }
}

function isAllowedIntegrationInaccessible(
  session: Session,
  path: GitPathObservation,
): boolean {
  const baseline = session.gitBaseline?.paths.find(
    (item) => item.path === path.path && !item.accessible,
  );
  const observablyUnstaged =
    path.status?.[0] === " " ||
    path.status?.[0] === "?" ||
    (path.status === null && path.worktreeRaw?.endsWith(" D") === true);
  return (
    !!baseline &&
    path.tracked &&
    !path.accessible &&
    path.indexRaw === null &&
    !session.changedPaths?.includes(path.path) &&
    observablyUnstaged
  );
}

async function assertDependencies(session: Session): Promise<void> {
  for (const dependencyId of session.dependsOn) {
    const dependency = await readSession(dependencyId);
    if (!dependency)
      throw new Error(`Dependency ${dependencyId} does not exist`);
    if (dependency.status === "needs_review") {
      throw new Error(
        `Dependency ${dependencyId} needs review and blocks integration`,
      );
    }
    if (dependency.status !== "succeeded") {
      throw new Error(
        `Dependency ${dependencyId} has not been promoted successfully (status: ${dependency.status})`,
      );
    }
  }
}

async function buildConflictPrompt(
  repository: RepositoryConfig,
  session: Session,
  integrationHead: string,
  conflictedFiles: string[],
  nested = false,
): Promise<string> {
  const laterIntegrations = (
    await readRepositorySessionIndex(session.repositoryId)
  ).filter(
    (item) =>
      item.repositoryId === session.repositoryId &&
      item.status === "succeeded" &&
      Boolean(item.promotedAt ?? item.integratedAt) &&
      (item.promotedAt ?? item.integratedAt)! > session.startedAt,
  );
  const agentsPath = join(repository.path, "AGENTS.md");
  let repositoryInstructions = "(No repository AGENTS.md found.)";
  try {
    repositoryInstructions = await readFile(agentsPath, "utf8");
  } catch {
    // AGENTS.md is optional.
  }
  const extraInstruction =
    session.harness === "claude"
      ? "CLAUDE.md"
      : session.harness === "gemini" || session.harness === "antigravity"
        ? "GEMINI.md"
        : undefined;
  if (extraInstruction) {
    try {
      repositoryInstructions += `\n\nRepository ${extraInstruction}:\n${await readFile(join(repository.path, extraInstruction), "utf8")}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return (
    `Resolve the current Git merge conflicts in this integration worktree. Do not commit.\n\n` +
    `Incoming session:\n` +
    `- ID: ${session.id}\n` +
    `- Harness: ${session.harness ?? "codex"}\n` +
    `- Task summary: ${session.taskSummary}\n` +
    `- Completion summary: ${session.completionSummary}\n` +
    `- Source branch: ${session.branch}\n` +
    `- Start commit: ${session.startCommit}\n` +
    `- Ready commit: ${session.readyCommit}\n` +
    `- Started at: ${session.startedAt}\n` +
    `- Ready at: ${session.readyAt}\n` +
    `- Integration branch HEAD before merge: ${integrationHead}\n` +
    `- Conflicted files: ${conflictedFiles.join(", ")}\n` +
    `- Explicit dependencies: ${
      session.dependsOn.length ? session.dependsOn.join(", ") : "none"
    }\n\n` +
    `Successful target promotions after this session began:\n${formatLaterIntegrations(
      laterIntegrations,
    )}\n\n` +
    `Repository conflict instructions:\n${
      repository.conflictInstructions || "(none)"
    }\n\n` +
    `Repository AGENTS.md:\n${repositoryInstructions}\n\n` +
    `Rules:\n` +
    `- Timing does not determine which implementation wins. Start time is context only.\n` +
    `- Explicit dependencies must be honored.\n` +
    `- Preserve compatible intent from both sides.\n` +
    `- Prefer the validated current architecture.\n` +
    `- Do not remove behavior merely to make conflicts disappear.\n` +
    `- Leave no unresolved conflict markers.\n` +
    (nested
      ? `- Edit the conflicted files only. Do not stage, commit, or run Git commands; seshx will stage the resolution.\n`
      : `- Stage resolved files, but do not commit.\n`)
  );
}

function formatLaterIntegrations(sessions: SessionIndexEntry[]): string {
  if (sessions.length === 0) return "- none";
  return sessions
    .map(
      (item) =>
        `- ${item.id}: started ${item.startedAt}; promoted ${
          item.promotedAt ?? item.integratedAt
        }; task ${item.taskSummary}; completion ${
          item.completionSummary ?? "(none)"
        }`,
    )
    .join("\n");
}

export function findRepository(
  config: Config,
  gitCommonDir: string,
): RepositoryConfig {
  assertRepositoryEnabled(config, gitCommonDir);
  const repository = config.repositories.find(
    (item) => item.gitCommonDir === gitCommonDir,
  );
  if (!repository) {
    const failed = failedIncludesText(config);
    throw new Error(
      failed
        ? `Repository is not registered, and ${failed}. Fix that include (see seshx status); seshx register refuses new local registrations until it loads.`
        : `Repository is not registered. Run seshx register first.${missingRegistrationsHint(config)}`,
    );
  }
  return repository;
}

/** A session from another repository, or from this one before it moved. */
function differentRepositoryMessage(
  session: Session,
  repository: RepositoryConfig,
): string {
  if (
    session.repositoryPath !== repository.path &&
    !existsSync(session.repositoryPath)
  )
    return `Session ${session.id} was recorded for ${session.repositoryPath}, which no longer exists; seshx does not move sessions to a moved checkout, so it was left unchanged. Inspect it with seshx status --session ${session.id}; if its work is no longer needed, close it with seshx abandon --session ${session.id} --reason "...".`;
  return `Session ${session.id} belongs to a different repository`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function commandsEqual(left: Command[], right: Command[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function assertSourceHandoffState(
  session: Session,
  worktree: string,
  taskPaths: string[],
  phase: string,
): Promise<void> {
  if (!session.gitBaseline) {
    throw new Error(
      `Session ${session.id} predates observable Git baselines and cannot be safely ${phase === "integration" ? "integrated" : "validated"}. Start a new sesh-integrator session.`,
    );
  }
  const current = await observeGitState(worktree);
  reportStateDecision(
    phase,
    assessCompletionState(session.gitBaseline, current, taskPaths),
  );
}

function reportStateDecision(
  phase: string,
  decision: HandoffStateDecision,
): void {
  for (const warning of decision.warnings) {
    process.stderr.write(`Warning (${phase}): ${warning}\n`);
  }
  if (decision.blockers.length > 0) {
    throw new Error(
      `Observable Git state blocked ${phase}:\n- ${decision.blockers.join("\n- ")}`,
    );
  }
}

async function reportAdoption(
  worktree: string,
  commonDir: string,
): Promise<void> {
  const status = await run("git", ["status", "--porcelain"], { cwd: worktree });
  if (status.code !== 0)
    throw new Error("Cannot inspect adoption Git state; no edits imported");
  if (status.stdout.trim())
    process.stdout.write(
      "Adoption: existing dirty work is preserved and excluded from isolated tasks. Dirty target work blocks promotion; after its owner commits it, use seshx resume to reconcile and revalidate. No edits are committed, stashed, or imported.\n",
    );
  const sessions = (await readSessions(true)).filter(
    (s) => s.repositoryId === repoId(commonDir) && unfinished(s),
  );
  if (sessions.length)
    process.stdout.write(
      `Existing managed sessions: ${sessions.map((s) => s.id + " (" + s.status + ")").join(", ")}\n`,
    );
  process.stdout.write(
    "Already-open conversations cannot be discovered or enrolled from Git; continue each managed task by its session ID.\n",
  );
}

/**
 * Merges the committed local target into a validated integration in an
 * isolated worktree, revalidates fully and promotes. `resume` runs it for a
 * moved target; `integrate` and `resume` also run it automatically, as
 * `reintegrationAttempt`, when the target moves again before promotion.
 */
async function reconcileLocalTarget(
  repository: RepositoryConfig,
  session: Session,
  acceptStagedResolution = false,
  reintegrationAttempt?: number,
): Promise<void> {
  await verifyRecoveryBundle(session);
  let state =
    session.recoveryPhase === "local_target"
      ? session.localTargetRecovery
      : undefined;
  if (state) {
    // Other sessions keep integrating while this recovery waits for a conflict
    // fix or a retry, so the staging baseline it recorded may be stale.
    const moved = await localTargetStagingMove(repository, session, state);
    if (moved?.promotedThrough) {
      await finishLocalTargetThroughPromotion(
        repository,
        session,
        state,
        moved.staging,
        moved.promotedThrough,
      );
      return;
    }
    if (moved) {
      process.stdout.write(
        `Staging ${repository.integrationBranch} moved from ${state.stagingBefore} to ${moved.staging} while ${session.id} waited; restarting local target reconciliation from ${moved.staging} with full validation. The stale attempt stays in local target recovery history and ${state.worktree} is preserved.\n`,
      );
      if (acceptStagedResolution)
        process.stdout.write(
          `The staged correction in ${state.worktree} belongs to the stale attempt and is not used.\n`,
        );
      session.integratedCommit = state.baseCommit;
      session.targetCommitBeforeIntegration = state.targetCommit;
      session.awaitingConflictResolution = false;
      delete session.validationFailure;
      acceptStagedResolution = false;
      state = undefined;
    }
  }
  // A snapshot that failed validation is replayed unchanged while the target
  // stays put. When the target has advanced (for example with a fix for a
  // file this session never changed), rebuild from the current target instead
  // of failing the same way on every resume. An explicitly staged correction
  // keeps today's behaviour.
  let rebuildFrom: string | undefined;
  if (
    state &&
    !acceptStagedResolution &&
    state.resolvedCommit &&
    !state.resultCommit &&
    session.validationFailure
  ) {
    const advanced = await localTargetAdvance(repository, session, state);
    if (advanced) {
      process.stdout.write(
        `${session.targetBranch} advanced from ${state.targetCommit} to ${advanced} since ${session.id}'s recovery snapshot failed validation; rebuilding the reconciliation from ${advanced} with full validation. The stale snapshot stays in local target recovery history and ${state.worktree} is preserved.\n`,
      );
      session.integratedCommit = state.baseCommit;
      session.targetCommitBeforeIntegration = state.targetCommit;
      session.awaitingConflictResolution = false;
      delete session.validationFailure;
      rebuildFrom = state.targetCommit;
      state = undefined;
    }
  }
  if (!state) {
    const target = await refCommit(
      repository.path,
      `refs/heads/${session.targetBranch}`,
    );
    const base = session.integratedCommit;
    const expected = session.targetCommitBeforeIntegration;
    const staging = await refCommit(
      repository.path,
      `refs/heads/${repository.integrationBranch}`,
    );
    if (!target || !base || !expected || !staging)
      throw new Error("Missing exact local reconciliation inputs");
    if (
      (
        await run("git", ["merge-base", "--is-ancestor", expected, target], {
          cwd: repository.path,
        })
      ).code !== 0
    )
      throw new Error(
        "Local target history was rewritten; preserve state and inspect ancestry before recovery",
      );
    if (reintegrationAttempt) {
      const why =
        expected === target
          ? `${session.id}'s validated integration ${base} is not a fast-forward of ${session.targetBranch} at ${target}`
          : `Target ${session.targetBranch} moved from ${expected} to ${target} before ${session.id} was promoted`;
      process.stdout.write(
        `${why}; re-integrating onto ${target} and revalidating (attempt ${reintegrationAttempt} of ${MAX_TARGET_REINTEGRATIONS}).\n`,
      );
      (session.targetReintegrations ??= []).push({
        attempt: reintegrationAttempt,
        previousTargetCommit: expected,
        targetCommit: target,
        validatedCommit: base,
        reintegratedAt: new Date().toISOString(),
      });
    }
    // Include later staging results too, preserving the exact earlier result as a parent.
    const worktree = join(
      (await worktreePaths(repository.path)).recoveryWorktrees,
      session.id,
      `local-${Date.now()}-${(session.localTargetRecoveryHistory?.length ?? 0) + 1}`,
    );
    if (session.localTargetRecovery)
      (session.localTargetRecoveryHistory ??= []).push({
        ...session.localTargetRecovery,
      });
    state = {
      baseCommit: base,
      targetCommit: target,
      stagingBefore: staging,
      worktree,
      ...(rebuildFrom
        ? {
            rebuild: {
              previousTargetCommit: rebuildFrom,
              targetCommit: target,
              rebuiltAt: new Date().toISOString(),
            },
          }
        : {}),
    };
    session.localTargetRecovery = state;
    session.recoveryPhase = "local_target";
    session.status = "needs_review";
    await recordLocalTargetRecovery(repository, session);
    await writeSession(session);
  }
  const worktree = state.worktree;
  session.integrationWorktreePath = worktree;
  session.integrationWorktreeDetached = true;
  delete session.integrationStagingBefore;
  session.conflictIntegrationHead = state.baseCommit;
  await writeSession(session);
  if (state.resultCommit) {
    // Commit and validation evidence survived interruption before promotion;
    // staging advances to the result only once it is promoted (BYT-314).
    session.integratedCommit = state.resultCommit;
    session.integratedAt = new Date().toISOString();
    session.awaitingConflictResolution = false;
    delete session.validationFailure;
    session.targetCommitBeforeIntegration = state.targetCommit;
    await runPostIntegrationAndPromote(repository, session, worktree);
    return;
  }
  if (acceptStagedResolution && !(await pathExists(worktree)))
    throw new Error(
      "Cannot accept a staged correction without the preserved local recovery worktree",
    );
  if (!(await pathExists(worktree))) {
    await mkdir(dirname(worktree), { recursive: true });
    await git(
      ["worktree", "add", "--detach", worktree, state.baseCommit],
      repository.path,
    );
  }
  if (
    state.resolvedCommit &&
    !(await hasMergeInProgress(worktree)) &&
    (await git(["rev-parse", "HEAD"], worktree)) === state.baseCommit &&
    (await isClean(worktree))
  ) {
    await run("git", ["merge", "--no-ff", "--no-commit", state.targetCommit], {
      cwd: worktree,
    });
    await git(
      ["read-tree", "--reset", "-u", `${state.resolvedCommit}^{tree}`],
      worktree,
    );
  }
  const context = await inspectGit(worktree);
  let exactCommittedResolution = false;
  if (state.resolvedCommit && context.head !== state.baseCommit) {
    const parents = (
      await git(["rev-list", "--parents", "-n", "1", context.head], worktree)
    )
      .split(" ")
      .slice(1);
    exactCommittedResolution =
      parents.length === 2 &&
      parents.includes(state.baseCommit) &&
      parents.includes(state.targetCommit) &&
      (await git(["rev-parse", `${context.head}^{tree}`], worktree)) ===
        (await git(["rev-parse", `${state.resolvedCommit}^{tree}`], worktree));
  }
  if (
    context.gitCommonDir !== repository.gitCommonDir ||
    context.branch !== null ||
    (context.head !== state.baseCommit && !exactCommittedResolution)
  )
    throw new Error(
      `Local reconciliation HEAD changed; preserve and inspect ${worktree}`,
    );
  if (!state.resolvedCommit) {
    const merging = await hasMergeInProgress(worktree);
    if (!merging) {
      if (!(await isClean(worktree)))
        throw new Error(`Local reconciliation worktree is dirty: ${worktree}`);
      // Only the target is merged into the validated result. Staging is
      // never merged in: it may hold another session's unpromoted work, which
      // must not ride along in this delivery (BYT-314).
      const result = await run(
        "git",
        ["merge", "--no-ff", "--no-commit", state.targetCommit],
        { cwd: worktree },
      );
      if (result.code !== 0 && !(await unmergedFiles(worktree)).length)
        throw new Error(`Local target merge failed: ${result.stderr}`);
    } else if (
      (await git(["rev-parse", "MERGE_HEAD"], worktree)) !== state.targetCommit
    ) {
      throw new Error(
        "Local reconciliation MERGE_HEAD changed; refusing recovery",
      );
    }
    const conflicts = await unmergedFiles(worktree);
    if (conflicts.length) {
      session.awaitingConflictResolution = true;
      const prompt = await buildConflictPrompt(
        repository,
        session,
        state.baseCommit,
        conflicts,
        false,
      );
      session.conflictPromptPath = await writeLog(
        `${session.id}-local-target-conflict.txt`,
        `Local target reconciliation: preserve validated result ${state.baseCommit} and committed target ${state.targetCommit}.\n${prompt}`,
      );
      await snapshotRecoveryState(repository, session, worktree);
      await writeSession(session);
      const rebuilt = state.rebuild
        ? `Rebuilding onto ${session.targetBranch} at ${state.rebuild.targetCommit} conflicts in ${conflicts.join(", ")}; the previous snapshot's worktree is preserved. `
        : "";
      throw new Error(
        `${rebuilt}Resolve and stage local target conflicts in ${worktree} using ${session.conflictPromptPath}, then run seshx resume. Do not commit.`,
      );
    }
    await assertNoUnstagedChanges(session, worktree);
    const markers = await run("git", ["diff", "--cached", "--check"], {
      cwd: worktree,
    });
    if ((markers.stdout + markers.stderr).includes("leftover conflict marker"))
      throw new Error("Local reconciliation still has conflict markers");
    // Durable exact resolved tree with both parents, before validation or commit.
    const tree = await git(["write-tree"], worktree);
    state.resolvedCommit = await git(
      [
        "commit-tree",
        tree,
        "-p",
        state.baseCommit,
        "-p",
        state.targetCommit,
        "-m",
        `Local reconciliation snapshot ${session.id}`,
      ],
      repository.path,
    );
    await recordLocalTargetRecovery(repository, session);
    await writeSession(session);
  } else {
    await assertNoUnstagedChanges(session, worktree);
    const tree = await git(["write-tree"], worktree);
    const preservedTree = await git(
      ["rev-parse", `${state.resolvedCommit}^{tree}`],
      repository.path,
    );
    if (tree !== preservedTree) {
      if (!acceptStagedResolution)
        throw new Error(
          "Resolved local reconciliation tree changed after validation failure; preserved snapshot remains authoritative. Review and stage the correction, then resume --accept-staged-resolution to preserve a new snapshot and fully revalidate",
        );
      if (
        context.head !== state.baseCommit ||
        !(await hasMergeInProgress(worktree)) ||
        (await git(["rev-parse", "MERGE_HEAD"], worktree)) !==
          state.targetCommit
      )
        throw new Error(
          "Staged correction requires the original local recovery HEAD and MERGE_HEAD; preserved snapshots retained",
        );
      const markers = await run("git", ["diff", "--cached", "--check"], {
        cwd: worktree,
      });
      if (
        (markers.stdout + markers.stderr).includes("leftover conflict marker")
      )
        throw new Error("Local reconciliation still has conflict markers");
      // Prior failed trees and validation evidence stay in immutable bundle refs.
      // Publish the replacement snapshot before validating, using the same parents.
      const corrected = await git(
        [
          "commit-tree",
          tree,
          "-p",
          state.baseCommit,
          "-p",
          state.targetCommit,
          "-m",
          `Corrected local reconciliation snapshot ${session.id}`,
        ],
        repository.path,
      );
      state.resolvedCommit = corrected;
      await recordLocalTargetRecovery(repository, session);
      await writeSession(session);
    }
  }
  session.targetCommitBeforeIntegration = state.targetCommit;
  // One reconciliation per resume: additional target movement stays pending.
  await validateCommitAndFinish(repository, session, worktree);
}

/**
 * Re-reads staging for a recorded local-target recovery. Returns undefined
 * when staging is where this recovery left it. Otherwise reports the new tip
 * and, when the target already contains the validated result, that target
 * commit. Staging that no longer contains the recorded baseline is a review stop.
 */
async function localTargetStagingMove(
  repository: RepositoryConfig,
  session: Session,
  state: LocalTargetRecovery,
): Promise<{ staging: string; promotedThrough?: string } | undefined> {
  const staging = await refCommit(
    repository.path,
    `refs/heads/${repository.integrationBranch}`,
  );
  if (staging === state.stagingBefore || staging === state.resultCommit)
    return undefined;
  const target = await refCommit(
    repository.path,
    `refs/heads/${session.targetBranch}`,
  );
  const contains = async (ancestor: string, descendant: string) =>
    (
      await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
        cwd: repository.path,
      })
    ).code === 0;
  if (staging && target && (await contains(state.baseCommit, target)))
    return { staging, promotedThrough: target };
  if (staging && (await contains(state.stagingBefore, staging)))
    return { staging };
  throw new Error(
    `Staging ${repository.integrationBranch} ${staging ? `moved to ${staging}, which no longer contains` : "is missing; it no longer contains"} local target recovery baseline ${state.stagingBefore}, and target ${session.targetBranch}${target ? ` at ${target}` : ""} does not contain validated result ${state.baseCommit}${state.resultCommit ? ` or recovery result ${state.resultCommit}` : ""}. Manual ancestry review required; all recovery inputs retained.`,
  );
}

/**
 * Returns the current local target commit when it is a strict descendant of
 * the target commit the recorded snapshot merged; otherwise undefined, so an
 * unchanged or rewritten target keeps today's behaviour.
 */
async function localTargetAdvance(
  repository: RepositoryConfig,
  session: Session,
  state: LocalTargetRecovery,
): Promise<string | undefined> {
  const target = await refCommit(
    repository.path,
    `refs/heads/${session.targetBranch}`,
  );
  if (!target || target === state.targetCommit) return undefined;
  const descends =
    (
      await run(
        "git",
        ["merge-base", "--is-ancestor", state.targetCommit, target],
        { cwd: repository.path },
      )
    ).code === 0;
  return descends ? target : undefined;
}

/**
 * Closes a local-target recovery whose validated result reached the target
 * through another session's promotion while it waited; a new reconciliation
 * commit would only duplicate that promotion.
 */
async function finishLocalTargetThroughPromotion(
  repository: RepositoryConfig,
  session: Session,
  state: LocalTargetRecovery,
  staging: string,
  target: string,
): Promise<void> {
  process.stdout.write(
    `Staging ${repository.integrationBranch} moved from ${state.stagingBefore} to ${staging} while ${session.id} waited, and ${session.targetBranch} at ${target} already contains its validated result ${state.baseCommit}. Recording the session as integrated through that promotion without a new commit; the stale attempt${state.resultCommit ? ` and its result ${state.resultCommit}` : ""} stay in local target recovery history and ${state.worktree} is preserved.\n`,
  );
  (session.localTargetRecoveryHistory ??= []).push({ ...state });
  delete session.localTargetRecovery;
  const now = new Date().toISOString();
  session.integratedCommit = state.baseCommit;
  session.integratedAt ??= now;
  session.targetCommitBeforeIntegration = state.targetCommit;
  session.promotedCommit = state.baseCommit;
  session.promotedAt = now;
  session.postIntegrationResults = [];
  session.awaitingConflictResolution = false;
  delete session.validationFailure;
  await completePullRequestPromotion(repository, session);
}
