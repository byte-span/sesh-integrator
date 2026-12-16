import { printBuildQueue } from "./build-queue.js";
import {
  ExecutionOperationError,
  MissingWorkingDirectoryError,
} from "./execution-error.js";
import { worktreePaths } from "./worktree-location.js";
import { coordinatorDescription } from "./coordinator.js";
import { isRepositoryDisabled, repositoryCommonDir } from "./enablement.js";
import { writeCompletionSummary } from "./completion.js";
import { includeReportLines } from "./config-include.js";
import { currentTask, taskProgress, taskLines } from "./tasks.js";
import { stripVTControlCharacters } from "node:util";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readLockMetadata } from "./lock.js";
import { inspectGit } from "./git.js";
import { movedRegistrationStatus } from "./moved-repository.js";
import { targetBranch, targetBranchSource } from "./promotion.js";
import { pullRequestPromotion } from "./pull-request.js";
import type { Session } from "./types.js";
import {
  describeValidationRerun,
  validationFailureEvidence,
} from "./validation-output.js";
import { describeValidationFiles } from "./validation-files.js";
import {
  readConfig,
  readSession,
  readSessions,
  runtimePaths,
} from "./runtime.js";

export async function statusCommand(sessionId?: string): Promise<void> {
  const paths = runtimePaths();
  const [allSessions, config] = await Promise.all([
    readSessions(),
    readConfig(),
  ]);
  const selected = sessionId ? await readSession(sessionId) : undefined;
  if (sessionId && !selected) throw new Error(`Unknown session: ${sessionId}`);
  const sessions = selected ? [selected] : allSessions;
  process.stdout.write(`Runtime: ${paths.root}\n`);
  await printBuildQueue();
  let currentCommonDir: string | undefined;
  try {
    currentCommonDir = await repositoryCommonDir(process.cwd());
  } catch (error) {
    // Only the expected non-repository case is optional; execution failures
    // must still reach capability reporting.
    if (
      !(error instanceof Error) ||
      !error.message.includes("not a git repository")
    )
      throw error;
  }
  if (currentCommonDir) {
    const registered = config.repositories.some(
      (repo) => repo.gitCommonDir === currentCommonDir,
    );
    process.stdout.write(
      `Current repository: ${currentCommonDir}\nRegistration: ${registered ? "registered" : "unregistered"}\nEnablement: ${isRepositoryDisabled(config, currentCommonDir) ? "disabled (run seshx enable to re-enable)" : "enabled"}\n`,
    );
    try {
      process.stdout.write(
        await movedRegistrationStatus(config, await inspectGit(process.cwd())),
      );
    } catch {
      // Detection is advisory; a repository without commits has nothing moved.
    }
  }
  for (const commonDir of config.disabledRepositories ?? [])
    process.stdout.write(
      `Disabled repository: ${commonDir} (run seshx enable from that repository)\n`,
    );
  process.stdout.write(`Repositories: ${config.repositories.length}\n`);
  // Sources are shown only when includes are configured, so existing output
  // that other tools match stays unchanged.
  const includes = config.includeReports;
  for (const repository of config.repositories) {
    const remote = pullRequestPromotion(repository);
    const source = !includes
      ? ""
      : repository.includedFrom
        ? `; source: include ${repository.includedFrom.number}`
        : "; source: local";
    process.stdout.write(
      `  ${repository.path} [registered, ${isRepositoryDisabled(config, repository.gitCommonDir) ? "disabled" : "enabled"}]: staging ${repository.integrationBranch} -> target ${targetBranch(repository)} (${targetBranchSource(repository)})${remote ? ` -> PR (${remote.mode}) to ${remote.productionBranch} via ${remote.remote}` : ""}${source}\n`,
    );
  }
  if (includes) {
    process.stdout.write(`Includes: ${includes.length}\n`);
    for (const report of includes)
      for (const line of includeReportLines(report))
        process.stdout.write(`  ${terminalSafe(line)}\n`);
    if (
      includes.some((report) =>
        report.settings?.some((setting) => setting.outcome === "local-same"),
      )
    )
      process.stdout.write(
        "  Before removing a redundant setting, finish sessions pinned to coordinators older than included settings: they read settings only from config.json.\n",
      );
  }
  // Abandoned sessions are terminal; list them apart unless one is selected.
  const abandoned = selected
    ? []
    : sessions.filter((session) => session.status === "abandoned");
  const open = selected
    ? sessions
    : sessions.filter((session) => session.status !== "abandoned");
  process.stdout.write(`Sessions: ${open.length}\n`);
  if (open.length === 0) process.stdout.write("  (none)\n");
  for (const session of open) {
    const state = session.waitingForLock
      ? `${session.status} (waiting for lock)`
      : session.status;
    process.stdout.write(`\n${session.id}  ${state}\n`);
    process.stdout.write(
      `  coordinator: ${await coordinatorDescription(session)}\n`,
    );
    if (session.recoveryCoordinator)
      process.stdout.write(
        `  recovery coordinator: ${session.recoveryCoordinator.buildId} ${session.recoveryCoordinator.cliPath}\n`,
      );
    process.stdout.write(`  harness: ${session.harness ?? "codex"}\n`);
    process.stdout.write(`  repo: ${session.repositoryPath}\n`);
    process.stdout.write(`  worktree: ${session.worktreePath}\n`);
    if (session.launchWorktreePath) {
      process.stdout.write(
        `  launch checkout: ${session.launchWorktreePath} (source worktree managed by sesh-integrator)\n`,
      );
    }
    process.stdout.write(`  branch: ${session.branch}\n`);
    if (session.adoption)
      process.stdout.write(
        `  adopted from: ${session.adoption.remote}/${session.adoption.branch} at ${session.adoption.headSha}${session.adoption.pullRequestUrl ? ` (${session.adoption.pullRequestUrl})` : ""}; local commit ${session.adoption.adoptedCommit ?? "not yet created"}\n` +
          `  adopted validation files: ${describeValidationFiles(session.adoption.validationFiles ?? [])}\n`,
      );
    for (const line of [
      ...abandonmentLines(session, !!selected),
      `tasks: ${taskProgress(session)}`,
      `current task: ${currentTask(session)}`,
      ...(selected ? taskLines(session) : []),
    ])
      process.stdout.write(`  ${terminalSafe(line)}\n`);
    process.stdout.write(`  target branch: ${session.targetBranch ?? "-"}\n`);
    if (session.delivery) {
      const { delivery } = session;
      const promotion =
        delivery.promotion.type === "pull-request"
          ? `PR (${delivery.promotion.mode}) to ${delivery.promotion.productionBranch} via ${delivery.promotion.remote}`
          : "no remote promotion";
      process.stdout.write(
        `  delivery policy: ${terminalSafe(`${delivery.repository} (${delivery.source}), ${promotion}, completion ${delivery.completion}, version ${delivery.version ?? "-"}, sha256 ${delivery.sha256}`)}\n`,
      );
    }
    process.stdout.write(`  started: ${session.startedAt}\n`);
    process.stdout.write(
      `  ready: ${session.readyAt ?? "-"} ${session.readyCommit ?? ""}\n`,
    );
    process.stdout.write(
      `  validation: ${session.validationTier ?? "-"} (${session.changedPaths?.length ?? 0} changed path(s))\n`,
    );
    if (session.integrationBatch) {
      const batch = session.integrationBatch;
      process.stdout.write(
        `  integration batch: ${batch.id} (${batch.role === "leader" ? "leader" : `led by ${batch.leaderSessionId}`}; ${batch.outcome ?? "in progress"}${batch.members.length ? `; members ${batch.members.join(", ")}` : ""}${batch.reason ? `; ${terminalSafe(batch.reason)}` : ""})\n`,
      );
    }
    process.stdout.write(
      `  staged/validated: ${session.integratedAt ?? "-"} ${
        session.integratedCommit ?? ""
      }\n`,
    );
    process.stdout.write(
      `  promoted: ${session.promotedAt ?? "-"} ${session.promotedCommit ?? ""}\n`,
    );
    if (session.pullRequestUrl)
      process.stdout.write(`  pull request: ${session.pullRequestUrl}\n`);
    process.stdout.write(
      `  external rollout: ${session.rolloutDisposition ?? "unclassified"}\n`,
    );
    for (const followUp of session.rolloutFollowUps ?? [])
      process.stdout.write(`  rollout follow-up: ${followUp}\n`);
    if (session.recoveryPhase)
      process.stdout.write(`  recovery phase: ${session.recoveryPhase}\n`);
    let integrationWorktree = session.integrationWorktreePath;
    if (!integrationWorktree) {
      try {
        integrationWorktree = join(
          (await worktreePaths(session.repositoryPath)).worktrees,
          session.repositoryId,
        );
      } catch (error) {
        if (error instanceof MissingWorkingDirectoryError) {
          process.stderr.write(
            `Warning: session ${session.id}: ${error.message}; session record preserved.\n`,
          );
        } else {
          const repository = config.repositories.find(
            (repo) => repo.path === session.repositoryPath,
          );
          throw new ExecutionOperationError(
            "inspect session worktree location",
            session.repositoryPath,
            error,
            repository?.gitCommonDir,
          );
        }
      }
    }
    process.stdout.write(
      `  integration worktree: ${integrationWorktree ?? "unavailable (historical checkout missing)"}\n`,
    );
    process.stdout.write(
      `  recovery bundle: ${session.recoveryBundle ? `${session.recoveryBundle.state} ${session.recoveryBundle.path} (${session.recoveryBundle.manifestHash})` : "legacy/not yet created"}\n`,
    );
    if (session.latestError)
      process.stdout.write(`  latest error: ${session.latestError}\n`);
    if (session.latestIncidentId)
      process.stdout.write(`  incident ticket: ${session.latestIncidentId}\n`);
    if (session.validationFailure) {
      const failure = session.validationFailure;
      process.stdout.write(
        `  validation failure: ${failure.classification}, attempt ${failure.attempts}/${failure.maxAttempts}${failure.exhausted ? " (exhausted; resumable)" : ""}\n`,
      );
      process.stdout.write(
        `  validation command: ${failure.command.join(" ")}\n`,
      );
      for (const [label, value] of validationFailureEvidence(failure))
        process.stdout.write(`  ${label}: ${value}\n`);
    }
    const summarized =
      selected && (session.readyCommit || session.status === "no_changes");
    // The completion summary lists them itself.
    if (!summarized)
      for (const rerun of session.validationReruns ?? [])
        process.stdout.write(`  ${describeValidationRerun(rerun)}\n`);
    if (summarized) writeCompletionSummary(session);
    if (session.awaitingConflictResolution && session.status !== "abandoned") {
      process.stdout.write(
        `  resumable conflict: yes (run seshx resume after resolving and staging)\n`,
      );
      if (session.conflictPromptPath)
        process.stdout.write(
          `  conflict prompt: ${session.conflictPromptPath}\n`,
        );
    }
  }
  if (abandoned.length) {
    process.stdout.write(
      `\nAbandoned sessions: ${abandoned.length} (terminal; branches, worktrees, commits and recovery evidence preserved)\n`,
    );
    for (const session of abandoned) {
      process.stdout.write(`\n${session.id}  ${session.status}\n`);
      for (const line of [
        ...abandonmentLines(session, false),
        `repo: ${session.repositoryPath}`,
        `worktree: ${session.worktreePath}`,
        `branch: ${session.branch}`,
        `summary: ${session.taskSummary}`,
      ])
        process.stdout.write(`  ${terminalSafe(line)}\n`);
    }
  }
  process.stdout.write("\nLocks:\n");
  let lockNames: string[] = [];
  try {
    lockNames = (await readdir(paths.locks)).filter((name) =>
      name.endsWith(".lock"),
    );
  } catch {
    // ensureRuntime in readSessions normally creates it.
  }
  if (lockNames.length === 0) process.stdout.write("  (none)\n");
  for (const name of lockNames) {
    const path = join(paths.locks, name);
    const owner = await readLockMetadata(path);
    process.stdout.write(
      owner
        ? `  ${name}: ${owner.sessionId}, pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt}\n`
        : `  ${name}: owner metadata missing or unreadable; inspect conservatively\n`,
    );
  }
}

function terminalSafe(line: string): string {
  return stripVTControlCharacters(line).replace(/[^\x20-\x7e]/g, "?");
}

/** Current abandonment, and with `detailed` its evidence and past restores. */
function abandonmentLines(session: Session, detailed: boolean): string[] {
  const lines: string[] = [];
  const current = session.abandonment;
  if (current) {
    lines.push(
      `abandoned: ${current.abandonedAt} from ${current.previousStatus} (bucket ${current.bucket})`,
      `abandon reason: ${current.reason}`,
      ...(current.supersededBy
        ? [
            `superseded by: ${current.supersededBy.sessionId} (promoted ${current.supersededBy.promotedCommit} to ${current.supersededBy.targetBranch})`,
          ]
        : []),
    );
    if (detailed)
      lines.push(
        ...current.evidence.map((line) => `abandon evidence: ${line}`),
      );
    lines.push(`restore: seshx restore --session ${session.id}`);
  }
  if (detailed)
    for (const past of session.abandonmentHistory ?? [])
      lines.push(
        `restored: ${past.restoredAt ?? "unknown time"} (abandoned ${past.abandonedAt}, bucket ${past.bucket}; reason: ${past.reason})`,
      );
  return lines;
}
