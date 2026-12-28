// @slow-test (see docs/development.md, "Test tiers")
// @covers src/target-withdrawal.ts
// @covers src/restore-target.ts
// @covers src/branch-move.ts
// BYT-413: a remote replay that fails validation must not leave the local
// target holding unpushed work, and a target already left diverged that way
// is restored for the next session, while real remote rewrites stay refused.
// BYT-417: seshx restore-target restores such a target only when nothing
// would be lost.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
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
import { testParts } from "./test-parts.js";

const it = testParts(3);

afterEach(removeTemporaryRoots);

/**
 * The first session's push is rejected because the remote moved with
 * `bad.txt`, and its replay on that remote fails validation.
 */
async function failedReplay(
  beforeIntegrate?: (
    fixture: Awaited<ReturnType<typeof createFixture>>,
  ) => void,
) {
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
  beforeIntegrate?.(fixture);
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

/**
 * The 2026-12-23 shape (BYT-417): what older coordinators left after a failed
 * replay. Local dev holds an unpushed "Replay … on remote dev" merge of the
 * session's promoted commit, nothing but the session branch keeps that work,
 * and the remote has moved on.
 */
function leaveUnpushedReplay(
  context: Awaited<ReturnType<typeof failedReplay>>,
) {
  const { fixture, remote, writer, first } = context;
  git(
    fixture.repo,
    "update-ref",
    "-d",
    first.withdrawnLocalPromotions[0].preservedRef,
  );
  git(fixture.repo, "fetch", "origin");
  const onto = git(fixture.repo, "rev-parse", "refs/remotes/origin/dev");
  const tree = git(
    fixture.repo,
    "merge-tree",
    "--write-tree",
    onto,
    first.promotedCommit,
  );
  const replay = git(
    fixture.repo,
    "commit-tree",
    tree,
    "-p",
    onto,
    "-p",
    first.promotedCommit,
    "-m",
    `Replay ${first.id} on remote dev`,
  );
  git(fixture.repo, "update-ref", "refs/heads/dev", replay);
  commitFile(writer, "fixed.txt", "fixed\n", "fix");
  git(writer, "push", "origin", "dev");
  return { replay, tip: git(remote, "rev-parse", "dev") };
}

async function restoreTarget(
  context: Awaited<ReturnType<typeof failedReplay>>,
) {
  const result = await runCli(context.fixture, context.fixture.repo, [
    "restore-target",
    "--json",
  ]);
  return { ...result, document: JSON.parse(result.stdout) };
}

function backupBranches(context: Awaited<ReturnType<typeof failedReplay>>) {
  return git(context.fixture.repo, "for-each-ref", "refs/heads/backup/");
}

describe.sequential("restore-target (BYT-417)", () => {
  it("restores a target left holding an unpushed replay, guarded by the lock and a clean checkout", async () => {
    const context = await failedReplay();
    const { fixture, first } = context;
    const { replay, tip } = leaveUnpushedReplay(context);
    const checkout = join(fixture.root, "dev-checkout");
    git(fixture.repo, "worktree", "add", checkout, "dev");

    // A session holds the repository lock.
    const locks = join(fixture.runtime, "locks");
    const lock = join(locks, `${first.repositoryId}.lock`);
    await mkdir(locks, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        sessionId: "session_holder",
        acquiredAt: now,
        startedAt: now,
      }),
    );
    const locked = await restoreTarget(context);
    expect(locked.code).toBe(1);
    expect(locked.document.error.code).toBe("lock_held");
    expect(locked.document.error.message).toContain("session_holder");
    await rm(lock);

    // The checkout holding dev is dirty.
    await writeFile(join(checkout, "user-note.txt"), "keep me\n");
    const dirty = await restoreTarget(context);
    expect(dirty.code).toBe(1);
    expect(dirty.document.outcome).toBe("refused");
    expect(dirty.document.error.code).toBe("target_dirty");
    expect(await readFile(join(checkout, "user-note.txt"), "utf8")).toBe(
      "keep me\n",
    );
    await rm(join(checkout, "user-note.txt"));
    expect(git(fixture.repo, "rev-parse", "refs/heads/dev")).toBe(replay);
    expect(backupBranches(context)).toBe("");

    const restored = await restoreTarget(context);

    expect(restored.code, restored.stderr).toBe(0);
    const document = restored.document;
    expect(document).toMatchObject({
      schema: "sesh-integrator/restore-target@1",
      outcome: "restored",
      branch: "dev",
      remote: "origin",
      before: replay,
      after: tip,
      backupRef: `refs/heads/backup/dev-${replay.slice(0, 12)}`,
    });
    expect(git(fixture.repo, "rev-parse", document.backupRef)).toBe(replay);
    expect(git(fixture.repo, "rev-parse", "refs/heads/dev")).toBe(tip);
    // The clean checkout follows the branch: on dev, at the tip, clean.
    expect(document.checkout).toBeTruthy();
    expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("dev");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(tip);
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(await readFile(join(checkout, "fixed.txt"), "utf8")).toBe("fixed\n");
    // Every local-only commit is kept somewhere, the replay as a clean merge.
    expect(document.localOnly.length).toBeGreaterThan(0);
    for (const item of document.localOnly)
      expect(item.keptBy, item.subject).not.toBeNull();
    expect(document.localOnly.at(-1)).toMatchObject({
      commit: replay,
      keptBy: "merge-of-kept",
    });
    expect(document.localOnly).toContainEqual(
      expect.objectContaining({ keptBy: "session-branch", session: first.id }),
    );
    expect(document.affectedSessions).toContainEqual(
      expect.objectContaining({
        id: first.id,
        promotedCommit: first.promotedCommit,
      }),
    );

    const again = await restoreTarget(context);
    expect(again.code, again.stderr).toBe(0);
    expect(again.document.outcome).toBe("up-to-date");
  });

  it("refuses when a local-only commit is kept nowhere", async () => {
    const context = await failedReplay();
    const { fixture } = context;
    const { replay } = leaveUnpushedReplay(context);
    const checkout = join(fixture.root, "dev-checkout");
    git(fixture.repo, "worktree", "add", checkout, "dev");
    commitFile(checkout, "stray.txt", "stray\n", "stray local work");
    const stray = git(checkout, "rev-parse", "HEAD");

    const refused = await restoreTarget(context);

    expect(refused.code).toBe(1);
    expect(refused.document.error.code).toBe("commits_not_kept");
    expect(refused.document.error.message).toContain("stray local work");
    expect(refused.document.localOnly).toContainEqual(
      expect.objectContaining({ commit: stray, keptBy: null }),
    );
    expect(refused.document.localOnly).toContainEqual(
      expect.objectContaining({ commit: replay, keptBy: "merge-of-kept" }),
    );
    expect(git(fixture.repo, "rev-parse", "refs/heads/dev")).toBe(stray);
    expect(backupBranches(context)).toBe("");
  });

  it("withdraws a failed replay's promotion even when a clean checkout holds the target", async () => {
    let checkout = "";
    const { fixture, first } = await failedReplay((fixture) => {
      git(fixture.repo, "fetch", "origin", "dev:dev");
      checkout = join(fixture.root, "dev-checkout");
      git(fixture.repo, "worktree", "add", checkout, "dev");
    });

    const dev = git(fixture.repo, "rev-parse", "refs/heads/dev");
    expect(dev).toBe(first.targetCommitBeforeIntegration);
    expect(first.withdrawnLocalPromotions).toHaveLength(1);
    expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("dev");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(dev);
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });
});
