// @slow-test (see docs/development.md, "Test tiers")
// @covers src/pull-request.ts
// Remote replay refresh: a preserved remote_promotion merge whose validation
// failed is rebuilt on a newer remote target instead of revalidated forever.
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  advanceRemote,
  commitFile,
  configureSharedTargetPromotion,
  createFakeGh,
  createFixture,
  exists,
  git,
  removeTemporaryRoots,
  replaceRemoteHistory,
  runCli,
  runCliOkWithEnv,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

/**
 * Leaves a session in remote_promotion with a preserved merge whose full
 * validation failed: the remote target moves with `bad.txt` while the
 * integration validates, and validation fails while `bad.txt` lacks `fixed.txt`.
 */
async function failedRemoteReplay() {
  const fixture = await createFixture();
  const remote = await configureSharedTargetPromotion(fixture);
  const fake = await createFakeGh(fixture);
  advanceRemote(fixture, remote, "remote.txt", "remote\n");
  const writer = join(fixture.root, "remote-mover");
  git(fixture.root, "clone", "--branch", "dev", remote, writer);
  git(writer, "config", "user.name", "Remote User");
  git(writer, "config", "user.email", "remote@example.com");
  const marker = join(fixture.root, "remote-moved");
  const validator = join(fixture.root, "validate.cjs");
  await writeFile(
    validator,
    `const fs = require("fs");
const { execFileSync } = require("child_process");
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, "moved");
  const cwd = ${JSON.stringify(writer)};
  fs.writeFileSync(cwd + "/bad.txt", "bad\\n");
  execFileSync("git", ["add", "bad.txt"], { cwd });
  execFileSync("git", ["commit", "-m", "breaking remote movement"], { cwd });
  execFileSync("git", ["push", "origin", "dev"], { cwd });
}
if (fs.existsSync("bad.txt") && !fs.existsSync("fixed.txt")) process.exit(7);
`,
  );
  await updateConfig(fixture, (config) => {
    config.repositories[0].integrationValidationCommands = [
      [process.execPath, validator],
    ];
  });
  await runCliOkWithEnv(
    fixture,
    fixture.repo,
    ["begin", "--summary", "remote refresh"],
    fake.env,
  );
  const ready = commitFile(fixture.repo, "local.txt", "local\n", "local");
  const failed = await runCli(
    fixture,
    fixture.repo,
    ["integrate", "--summary", "remote refresh"],
    fake.env,
  );
  expect(failed.code, failed.stderr).toBe(1);
  const pending = (await sessions(fixture))[0]!;
  const bad = git(writer, "rev-parse", "HEAD");
  expect(pending.recoveryPhase).toBe("remote_promotion");
  expect(pending.status, pending.latestError).toBe("validation_pending");
  expect(pending.remoteRecoveryCommit).toBe(bad);
  const preserved: string =
    pending.remoteRecoveryWorktree ??
    join(fixture.runtime, "worktrees", pending.repositoryId);
  expect(git(preserved, "rev-parse", "MERGE_HEAD")).toBe(bad);
  return { fixture, remote, fake, writer, pending, bad, ready, preserved };
}

describe.sequential("remote replay refresh", () => {
  it("revalidates an unmoved target, then refreshes onto a fixing target, reclaiming a dead lock", async () => {
    const { fixture, remote, fake, writer, pending, bad, ready, preserved } =
      await failedRemoteReplay();

    // Target not moved: the preserved merge is revalidated unchanged.
    const unchanged = await runCli(fixture, fixture.repo, ["resume"], fake.env);
    expect(unchanged.code).toBe(1);
    expect(unchanged.stdout).not.toContain("Refreshed the remote replay");
    const still = (await sessions(fixture))[0]!;
    expect(still.status).toBe("validation_pending");
    expect(still.remoteRecoveryCommit).toBe(bad);
    expect(still.remoteRecoveryRefreshHistory).toBeUndefined();
    expect(still.remoteRecoveryAttempts).toBe(pending.remoteRecoveryAttempts);

    // The remote target gains the fix, descending from the failed replay's target.
    const fixed = commitFile(writer, "fixed.txt", "fixed\n", "fix");
    git(writer, "push", "origin", "dev");
    // The previous resuming run was killed: its lock names a dead PID.
    const lockPath = join(
      fixture.runtime,
      "locks",
      `${pending.repositoryId}.lock`,
    );
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: 99_999_999,
        hostname: hostname(),
        sessionId: pending.id,
        acquiredAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
        token: "stopped-run",
      }),
    );

    const resumed = await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["resume"],
      fake.env,
    );

    expect(resumed.stdout).toContain(`Removed stale lock ${lockPath}`);
    expect(resumed.stdout).toContain(
      `Refreshed the remote replay of ${pending.id} from ${bad} to ${fixed}`,
    );
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status, completed.latestError).toBe("succeeded");
    expect(completed.remoteRecoveryAttempts).toBe(
      pending.remoteRecoveryAttempts,
    );
    expect(completed.remoteRecoveryRefreshHistory).toHaveLength(1);
    const refresh = completed.remoteRecoveryRefreshHistory[0];
    expect(refresh).toMatchObject({
      fromCommit: bad,
      toCommit: fixed,
      preservedWorktree: preserved,
    });
    expect(refresh.validationFailure.command).toBeTruthy();
    expect(git(remote, "rev-parse", "dev")).toBe(completed.promotedCommit);
    for (const commit of [ready, fixed])
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        commit,
        completed.promotedCommit,
      );
    // The failed attempt is preserved exactly.
    expect(git(preserved, "rev-parse", "MERGE_HEAD")).toBe(bad);
    expect(await exists(lockPath)).toBe(false);
  });

  it("stops for review without touching anything when the target history was replaced", async () => {
    const { fixture, remote, fake, bad, preserved } =
      await failedRemoteReplay();
    replaceRemoteHistory(fixture, remote);
    const replacement = git(remote, "rev-parse", "dev");

    const refused = await runCli(fixture, fixture.repo, ["resume"], fake.env);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `moved to ${replacement}, which does not descend from the failed replay's target ${bad}`,
    );
    const stopped = (await sessions(fixture))[0]!;
    expect(stopped.status).toBe("needs_review");
    expect(stopped.remoteRecoveryCommit).toBe(bad);
    expect(stopped.remoteRecoveryRefreshHistory).toBeUndefined();
    expect(git(preserved, "rev-parse", "MERGE_HEAD")).toBe(bad);
    expect(git(remote, "rev-parse", "dev")).toBe(replacement);
  });

  it("stops for review when the refreshed replay conflicts, then finishes after resolution", async () => {
    const { fixture, remote, fake, writer, bad, preserved } =
      await failedRemoteReplay();
    await writeFile(join(writer, "fixed.txt"), "fixed\n");
    git(writer, "add", "fixed.txt");
    const fixed = commitFile(writer, "local.txt", "remote\n", "fix, conflict");
    git(writer, "push", "origin", "dev");

    const conflicted = await runCli(
      fixture,
      fixture.repo,
      ["resume"],
      fake.env,
    );

    expect(conflicted.code).toBe(1);
    expect(conflicted.stderr).toContain(
      `Refreshed remote replay from ${bad} to ${fixed} conflicts: local.txt`,
    );
    const review = (await sessions(fixture))[0]!;
    expect(review.status).toBe("needs_review");
    expect(review.remoteRecoveryCommit).toBe(fixed);
    expect(review.remoteRecoveryRefreshHistory).toHaveLength(1);
    const rebuilt = review.remoteRecoveryWorktree;
    expect(rebuilt).not.toBe(preserved);
    expect(git(preserved, "rev-parse", "MERGE_HEAD")).toBe(bad);
    expect(git(remote, "rev-parse", "dev")).toBe(fixed);

    await writeFile(join(rebuilt, "local.txt"), "local\nremote\n");
    git(rebuilt, "add", "local.txt");
    await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);

    const completed = (await sessions(fixture))[0]!;
    expect(completed.status, completed.latestError).toBe("succeeded");
    expect(completed.remoteRecoveryRefreshHistory).toHaveLength(1);
    expect(git(remote, "rev-parse", "dev")).toBe(completed.promotedCommit);
    expect(
      await readFile(join(preserved, "bad.txt"), "utf8").catch(() => ""),
    ).toBe("bad\n");
  });
});
