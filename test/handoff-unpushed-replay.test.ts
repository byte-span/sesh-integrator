// @slow-test (see docs/development.md, "Test tiers")
// @covers src/target-withdrawal.ts
// BYT-413: a remote replay that fails validation must not leave the local
// target holding unpushed work, and a target already left diverged that way
// is restored for the next session, while real remote rewrites stay refused.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addWorktree,
  advanceRemote,
  commitFile,
  configureSharedTargetPromotion,
  createFakeGh,
  createFixture,
  git,
  removeTemporaryRoots,
  replaceRemoteHistory,
  runCli,
  runCliOkWithEnv,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";

afterEach(removeTemporaryRoots);

/**
 * The first session's push is rejected because the remote moved with
 * `bad.txt`, and its replay on that remote fails validation.
 */
async function failedReplay() {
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
    ["begin", "--summary", "first"],
    fake.env,
  );
  commitFile(fixture.repo, "first.txt", "first\n", "first");
  const failed = await runCli(
    fixture,
    fixture.repo,
    ["integrate", "--summary", "first"],
    fake.env,
  );
  expect(failed.code, failed.stderr).toBe(1);
  const first = (await sessions(fixture))[0]!;
  expect(first.status, first.latestError).toBe("validation_pending");
  expect(first.recoveryPhase).toBe("remote_promotion");
  return { fixture, remote, fake, writer, first };
}

/** Moves the remote on with the fix, then integrates a second session. */
async function integrateSecond(
  context: Awaited<ReturnType<typeof failedReplay>>,
) {
  const { fixture, fake, writer } = context;
  commitFile(writer, "fixed.txt", "fixed\n", "fix");
  git(writer, "push", "origin", "dev");
  const worktree = await addWorktree(fixture, "second");
  await runCliOkWithEnv(
    fixture,
    worktree,
    ["begin", "--summary", "second"],
    fake.env,
  );
  commitFile(worktree, "second.txt", "second\n", "second");
  return runCli(
    fixture,
    worktree,
    ["integrate", "--summary", "second"],
    fake.env,
  );
}

describe.sequential("unpushed remote replays (BYT-413)", () => {
  it("keeps a failed replay off the local target, so a later session integrates after the remote moves on", async () => {
    const context = await failedReplay();
    const { fixture, remote, first } = context;

    const dev = git(fixture.repo, "rev-parse", "refs/heads/dev");
    expect(dev).toBe(first.targetCommitBeforeIntegration);
    expect(dev).not.toBe(first.promotedCommit);
    git(
      fixture.repo,
      "merge-base",
      "--is-ancestor",
      dev,
      first.remoteRecoveryCommit,
    );
    expect(first.withdrawnLocalPromotions).toHaveLength(1);
    const withdrawn = first.withdrawnLocalPromotions[0];
    expect(withdrawn).toMatchObject({
      reason: "remote_replay",
      fromCommit: first.promotedCommit,
      toCommit: dev,
      stagingRestored: true,
    });
    expect(git(fixture.repo, "rev-parse", withdrawn.preservedRef)).toBe(
      first.promotedCommit,
    );

    const second = await integrateSecond(context);

    expect(second.code, second.stderr).toBe(0);
    const done = (await sessions(fixture)).find((s) => s.id !== first.id)!;
    expect(done.status, done.latestError).toBe("succeeded");
    expect(git(remote, "rev-parse", "dev")).toBe(done.promotedCommit);
    expect(git(fixture.repo, "rev-parse", "refs/heads/dev")).toBe(
      done.promotedCommit,
    );
  });

  it("restores a target an older coordinator left holding an unpushed replay", async () => {
    const context = await failedReplay();
    const { fixture, remote, first } = context;
    // What older coordinators left: dev on the session's unpushed commit.
    git(fixture.repo, "update-ref", "refs/heads/dev", first.promotedCommit);

    const second = await integrateSecond(context);

    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain(
      `holds an unpushed integration of ${first.id}`,
    );
    const done = (await sessions(fixture)).find((s) => s.id !== first.id)!;
    expect(done.status, done.latestError).toBe("succeeded");
    expect(git(remote, "rev-parse", "dev")).toBe(done.promotedCommit);
    const restored = done.withdrawnLocalPromotions[0];
    expect(restored).toMatchObject({
      sessionId: first.id,
      reason: "diverged_target",
      fromCommit: first.promotedCommit,
    });
    expect(git(fixture.repo, "rev-parse", restored.preservedRef)).toBe(
      first.promotedCommit,
    );
    const owner = (await sessions(fixture)).find((s) => s.id === first.id)!;
    expect(owner.withdrawnLocalPromotions.at(-1)).toMatchObject({
      reason: "diverged_target",
    });
  });

  it("still refuses a rewritten remote, even when the target holds an unpushed replay", async () => {
    const { fixture, remote, fake, first } = await failedReplay();
    git(fixture.repo, "update-ref", "refs/heads/dev", first.promotedCommit);
    replaceRemoteHistory(fixture, remote);
    const replacement = git(remote, "rev-parse", "dev");
    const worktree = await addWorktree(fixture, "second");
    await runCliOkWithEnv(
      fixture,
      worktree,
      ["begin", "--summary", "second"],
      fake.env,
    );
    commitFile(worktree, "second.txt", "second\n", "second");

    const refused = await runCli(
      fixture,
      worktree,
      ["integrate", "--summary", "second"],
      fake.env,
    );

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `holds an unpushed integration of ${first.id}`,
    );
    expect(refused.stderr).toContain("so it was not restored");
    expect(git(fixture.repo, "rev-parse", "refs/heads/dev")).toBe(
      first.promotedCommit,
    );
    expect(git(remote, "rev-parse", "dev")).toBe(replacement);
  });
});
