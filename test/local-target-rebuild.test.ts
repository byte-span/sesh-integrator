// @slow-test (see docs/development.md, "Test tiers")
// Local target recovery: a snapshot that failed validation is rebuilt when the
// target advances, and replayed unchanged while it does not.
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  commitFile,
  createFixture,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  sessions,
  updateConfig,
  type Fixture,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

/**
 * Leaves a session in local target recovery whose validation failed on
 * check.txt, a file the session never changed.
 */
async function failedLocalRecovery(): Promise<{
  fixture: Fixture;
  worktree: string;
  failed: any;
}> {
  const fixture = await createFixture();
  await writeFile(join(fixture.repo, "old.txt"), "old uncommitted work\n");
  await runCliOk(fixture, fixture.repo, [
    "begin",
    "--create-worktree",
    "--summary",
    "task beside a broken check",
  ]);
  const worktree = (await sessions(fixture))[0]!.worktreePath;
  commitFile(worktree, "task.txt", "task\n", "task");
  // Dirty target work defers promotion to a local target recovery.
  expect(
    (await runCli(fixture, worktree, ["integrate", "--summary", "done"])).code,
  ).toBe(1);
  expect((await sessions(fixture))[0]!.status).toBe("promotion_pending");
  await writeFile(join(fixture.repo, "check.txt"), "broken\n");
  git(fixture.repo, "add", ".");
  git(fixture.repo, "commit", "-m", "settle old work with a broken check");
  await updateConfig(fixture, (c) => {
    c.repositories[0].integrationValidationCommands = [
      [
        process.execPath,
        "-e",
        "if(require('fs').readFileSync('check.txt','utf8').includes('broken'))process.exit(1)",
      ],
    ];
  });
  const resumed = await runCli(fixture, worktree, ["resume"]);
  expect(resumed.code, resumed.stderr).toBe(1);
  const failed = (await sessions(fixture))[0]!;
  expect(failed.status).toBe("validation_pending");
  expect(failed.recoveryPhase).toBe("local_target");
  expect(failed.localTargetRecovery.resolvedCommit).toBeTruthy();
  return { fixture, worktree, failed };
}

describe.sequential("local target recovery rebuild", () => {
  it("rebuilds onto an advanced target that fixes a file the session never changed", async () => {
    const { fixture, worktree, failed } = await failedLocalRecovery();
    const staleTarget = failed.localTargetRecovery.targetCommit;
    const staleWorktree = failed.localTargetRecovery.worktree;
    const fix = commitFile(fixture.repo, "check.txt", "fixed\n", "fix check");

    const resumed = await runCliOk(fixture, worktree, [
      "resume",
      "--session",
      failed.id,
      "--json",
    ]);
    expect(resumed.stderr).toContain(`advanced from ${staleTarget} to ${fix}`);
    const document = JSON.parse(resumed.stdout);
    expect(document.session.status).toBe("succeeded");
    expect(document.session.localTargetRebuild).toMatchObject({
      previousTargetCommit: staleTarget,
      targetCommit: fix,
    });
    const done = (await sessions(fixture))[0]!;
    expect(done.readyCommit).toBe(failed.readyCommit);
    expect(done.localTargetRecovery.targetCommit).toBe(fix);
    expect(done.localTargetRecoveryHistory.at(-1)).toMatchObject({
      targetCommit: staleTarget,
      resolvedCommit: failed.localTargetRecovery.resolvedCommit,
    });
    for (const commit of [failed.readyCommit, fix])
      git(fixture.repo, "merge-base", "--is-ancestor", commit, "main");
    expect(await readFile(join(fixture.repo, "check.txt"), "utf8")).toBe(
      "fixed\n",
    );
    expect(await readFile(join(fixture.repo, "task.txt"), "utf8")).toBe(
      "task\n",
    );
    expect(existsSync(staleWorktree)).toBe(true);
  });

  it("replays the preserved snapshot while the target has not moved", async () => {
    const { fixture, worktree, failed } = await failedLocalRecovery();
    const resumed = await runCli(fixture, worktree, ["resume"]);
    expect(resumed.code).toBe(1);
    expect(resumed.stdout + resumed.stderr).not.toContain("rebuilding");
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("validation_pending");
    expect(pending.localTargetRecovery).toEqual(failed.localTargetRecovery);
    expect(pending.localTargetRecovery.rebuild).toBeUndefined();
  });

  it("stops on a rebuild conflict in the session's own file and keeps the worktrees", async () => {
    const { fixture, worktree, failed } = await failedLocalRecovery();
    const staleWorktree = failed.localTargetRecovery.worktree;
    const target = commitFile(
      fixture.repo,
      "task.txt",
      "target version\n",
      "target edits the session's file",
    );

    const resumed = await runCli(fixture, worktree, [
      "resume",
      "--session",
      failed.id,
      "--json",
    ]);
    expect(resumed.code).toBe(1);
    expect(resumed.stderr).toContain(`Rebuilding onto main at ${target}`);
    expect(resumed.stderr).toContain("task.txt");
    expect(resumed.stderr).toContain(
      "Resolve and stage local target conflicts",
    );
    const document = JSON.parse(resumed.stdout);
    expect(document.error.message).toContain("task.txt");
    expect(document.session.localTargetRebuild.targetCommit).toBe(target);
    const stopped = (await sessions(fixture))[0]!;
    expect(stopped.status).toBe("needs_review");
    expect(stopped.awaitingConflictResolution).toBe(true);
    expect(stopped.localTargetRecovery.worktree).not.toBe(staleWorktree);
    expect(existsSync(staleWorktree)).toBe(true);
    expect(
      git(
        stopped.localTargetRecovery.worktree,
        "diff",
        "--name-only",
        "--diff-filter=U",
      ),
    ).toBe("task.txt");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(target);
  });
});
