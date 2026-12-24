/**
 * BYT-444: failing test files a session did not change failed their rerun
 * too. Before the failure blocks, run the same files on a clean checkout of
 * the target tip, so the failure record tells "already failing (or flaky) on
 * the target" from "fails only with this change", and whether the target has
 * moved on with commits that likely fix it. The result is evidence only:
 * validation still fails, exactly as before; nothing is skipped.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runSetupWithRetry } from "./cache.js";
import { syncRemote } from "./delivery-policy.js";
import { fetchRemoteBranchTip, git, refCommit } from "./git.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { runQueued } from "./queued-process.js";
import { sessionBase } from "./session-base.js";
import type {
  Command,
  RepositoryConfig,
  Session,
  TargetCheck,
  TargetCheckRunner,
} from "./types.js";
import { rerunPassed } from "./unchanged-file-rerun.js";
import { captureValidationOutput } from "./validation-output.js";
import { worktreePaths } from "./worktree-location.js";

/** The target tip to check: the remote's when it is newer than the local target, else the local one. */
export async function targetTip(
  repository: RepositoryConfig,
): Promise<string | null> {
  const branch = targetBranch(repository);
  const local = await refCommit(repository.path, `refs/heads/${branch}`);
  const fetched = await fetchRemoteBranchTip(
    repository.path,
    syncRemote(repository),
    branch,
  );
  if (!fetched.ok || fetched.commit === local) return local;
  if (!local) return fetched.commit;
  const descends = await run(
    "git",
    ["merge-base", "--is-ancestor", local, fetched.commit],
    { cwd: repository.path },
  );
  return descends.code === 0 ? fetched.commit : local;
}

/** A runner for `runValidation`'s `checkOnTarget`, or undefined when `targetCheck` is off. */
export function targetCheckRunner(
  repository: RepositoryConfig,
  session: Session,
): TargetCheckRunner | undefined {
  if (repository.targetCheck === false) return undefined;
  return (command, files) => checkOnTarget(repository, session, command, files);
}

export async function checkOnTarget(
  repository: RepositoryConfig,
  session: Session,
  command: Command,
  files: string[],
): Promise<TargetCheck> {
  const branch = targetBranch(repository);
  const baseCommit = sessionBase(session);
  const base = {
    targetBranch: branch,
    baseCommit,
    command,
    files,
  };
  const notRun = (reason: string, targetCommit: string | null = null) => ({
    ...base,
    outcome: "not-run" as const,
    targetCommit,
    targetMoved: false,
    reason,
    checkedAt: new Date().toISOString(),
  });
  let targetCommit: string | null;
  try {
    targetCommit = await targetTip(repository);
  } catch (error) {
    return notRun(`could not read the target tip: ${message(error)}`);
  }
  if (!targetCommit) return notRun(`${branch} does not exist`);
  const targetMoved =
    targetCommit !== baseCommit &&
    (
      await run(
        "git",
        ["merge-base", "--is-ancestor", targetCommit, baseCommit],
        {
          cwd: repository.path,
        },
      )
    ).code !== 0;
  const path = join(
    (await worktreePaths(repository.path)).recoveryWorktrees,
    session.id,
    `target-check-${Date.now()}`,
  );
  process.stderr.write(
    `Checking the failing files on a clean checkout of ${branch} at ${targetCommit.slice(0, 12)} in ${path}\n`,
  );
  try {
    await mkdir(dirname(path), { recursive: true });
    await git(
      ["worktree", "add", "--detach", path, targetCommit],
      repository.path,
    );
  } catch (error) {
    return notRun(
      `could not check out the target: ${message(error)}`,
      targetCommit,
    );
  }
  try {
    try {
      await runSetupWithRetry(repository, path);
    } catch (error) {
      return notRun(
        `setup failed on the target: ${message(error)}`,
        targetCommit,
      );
    }
    const result = await runQueued(
      command[0],
      command.slice(1),
      path,
      "target check",
      session.id,
    );
    const outcome = rerunPassed(result, files);
    const evidence =
      outcome === "passed"
        ? {}
        : await captureValidationOutput(result, {
            command,
            cwd: path,
            phase: "source",
            attempt: 3,
            sessionId: session.id,
          });
    return {
      ...base,
      outcome:
        outcome === "passed"
          ? "passing-on-target"
          : outcome === "failed"
            ? "failing-on-target"
            : "unconfirmed",
      targetCommit,
      targetMoved,
      exitCode: result.code,
      ...("failingTests" in evidence && evidence.failingTests
        ? { failingTests: evidence.failingTests }
        : {}),
      ...("firstErrorLine" in evidence && evidence.firstErrorLine
        ? { firstErrorLine: evidence.firstErrorLine }
        : {}),
      ...("logPath" in evidence && evidence.logPath
        ? { logPath: evidence.logPath }
        : {}),
      checkedAt: new Date().toISOString(),
    };
  } finally {
    // The checkout is this check's own and disposable.
    const removed = await run("git", ["worktree", "remove", "--force", path], {
      cwd: repository.path,
    });
    if (removed.code !== 0)
      process.stderr.write(
        `Warning: could not remove the target check worktree ${path}: ${(removed.stderr || removed.stdout).trim()}\n`,
      );
  }
}

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
