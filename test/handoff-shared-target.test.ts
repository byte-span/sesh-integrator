// @slow-test (see docs/development.md, "Test tiers")
// @covers src/pull-request.ts
// Shared-target promotion: recovery when the remote target moves or diverges.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  advanceRemote,
  commitFile,
  configureSharedTargetPromotion,
  createFakeGh,
  createConcurrentFetchGit,
  createFixture,
  createMovingGit,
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

const it = testParts(4);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("fetches a fast-forwarded shared target before choosing the integration baseline", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    const validationLog = join(fixture.root, "remote-recovery-validation.log");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `require("fs").appendFileSync(${JSON.stringify(validationLog)}, "validated\\n")`,
        ],
      ];
    });
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "recover"],
      fake.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local change");
    advanceRemote(fixture, remote, "remote.txt", "remote\n");

    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "recovered"],
      fake.env,
    );

    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(completed.remoteRecoveryAttempts).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/dev")).toBe(
      completed.promotedCommit,
    );
    expect(await readFile(validationLog, "utf8")).toBe("validated\n");
  });

  // BYT-218: an isolated integration once started from the stale staging tip
  // instead of the freshly fetched target, so promotion refused it.
  it.each(["clean", "conflict", "validation"])(
    "builds isolated staging on the freshly fetched shared target (%s)",
    async (mode) => {
      const fixture = await createFixture();
      const remote = await configureSharedTargetPromotion(fixture);
      const fake = await createFakeGh(fixture);
      await runCliOkWithEnv(
        fixture,
        fixture.repo,
        ["begin", "--summary", "isolated staging recovery"],
        fake.env,
      );
      const ready = commitFile(
        fixture.repo,
        mode === "conflict" ? "shared.txt" : "local.txt",
        "local\n",
        "local change",
      );
      const session = (await sessions(fixture))[0]!;
      // Another session owns dirty canonical staging. Integration must isolate
      // itself and retain that checkout exactly, including across recovery.
      const canonical = join(
        fixture.runtime,
        "worktrees",
        session.repositoryId,
      );
      await mkdir(join(fixture.runtime, "worktrees"), { recursive: true });
      git(
        fixture.repo,
        "worktree",
        "add",
        "-b",
        "sesh-integrator/integration",
        canonical,
        "main",
      );
      await writeFile(join(canonical, "shared.txt"), "other session work\n");
      advanceRemote(
        fixture,
        remote,
        mode === "conflict" ? "shared.txt" : "remote.txt",
        "remote\n",
      );
      const target = git(remote, "rev-parse", "dev");
      const validationLog = join(fixture.root, "integration-validation");
      const gate = join(fixture.root, "validation-gate");
      await updateConfig(fixture, (config) => {
        config.repositories[0].integrationValidationCommands = [
          [
            process.execPath,
            "-e",
            `const fs=require('fs');fs.appendFileSync(${JSON.stringify(validationLog)},'validated\\n');if(${mode === "validation"}&&!fs.existsSync(${JSON.stringify(gate)}))process.exit(1)`,
          ],
        ];
      });
      const integrated = await runCli(
        fixture,
        fixture.repo,
        ["integrate", "--summary", "isolated staging recovery"],
        fake.env,
      );
      if (mode !== "clean") {
        expect(integrated.code, integrated.stderr).toBe(1);
        const recovering = (await sessions(fixture))[0]!;
        expect(recovering.status).toBe(
          mode === "conflict" ? "needs_review" : "validation_pending",
        );
        expect(recovering.integrationWorktreeDetached).toBe(true);
        expect(recovering.conflictIntegrationHead).toBe(target);
        expect(git(fixture.repo, "rev-parse", "dev")).toBe(target);
        expect(git(remote, "rev-parse", "dev")).toBe(target);
        if (mode === "conflict") {
          await writeFile(
            join(recovering.integrationWorktreePath, "shared.txt"),
            "local\nremote\n",
          );
          git(recovering.integrationWorktreePath, "add", "shared.txt");
        } else await writeFile(gate, "pass");
        // Resume rebuilds the recovery worktree on the same fetched target. The
        // gate is outside the code, so repeating its validation needs --retry.
        await runCliOkWithEnv(
          fixture,
          fixture.repo,
          mode === "conflict"
            ? ["resume"]
            : ["resume", "--retry", "the gate opened"],
          fake.env,
        );
      } else expect(integrated.code, integrated.stderr).toBe(0);
      const completed = (await sessions(fixture))[0]!;
      expect(completed.status).toBe("succeeded");
      expect(completed.readyCommit).toBe(ready);
      expect(completed.targetReintegrations).toBeUndefined();
      expect(completed.localTargetRecovery).toBeUndefined();
      expect(
        git(fixture.repo, "rev-parse", `${completed.integratedCommit}^1`),
      ).toBe(target);
      for (const commit of [ready, target])
        git(
          fixture.repo,
          "merge-base",
          "--is-ancestor",
          commit,
          completed.promotedCommit,
        );
      expect(completed.pullRequestUrl).toBe("https://github.example/pull/17");
      expect(git(remote, "rev-parse", "dev")).toBe(completed.promotedCommit);
      expect(await readFile(validationLog, "utf8")).toContain("validated");
      expect(await readFile(join(canonical, "shared.txt"), "utf8")).toBe(
        "other session work\n",
      );
    },
  );

  it("replays a moved remote target in the session's own worktree while another session's merge holds the shared one", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "remote replay"],
      fake.env,
    );
    const ready = commitFile(fixture.repo, "local.txt", "local\n", "local");
    const session = (await sessions(fixture))[0]!;
    // Another session's unfinished merge occupies the shared worktree.
    const canonical = join(fixture.runtime, "worktrees", session.repositoryId);
    await mkdir(join(fixture.runtime, "worktrees"), { recursive: true });
    git(
      fixture.repo,
      "worktree",
      "add",
      "-b",
      "sesh-integrator/integration",
      canonical,
      "main",
    );
    git(canonical, "switch", "-c", "other-session");
    commitFile(canonical, "other.txt", "other\n", "other session");
    git(canonical, "switch", "sesh-integrator/integration");
    git(canonical, "merge", "--no-ff", "--no-commit", "other-session");
    const otherMergeHead = git(canonical, "rev-parse", "MERGE_HEAD");
    const otherIndex = git(canonical, "ls-files", "-s");
    advanceRemote(fixture, remote, "remote.txt", "remote\n");
    // The remote moves again while the isolated integration validates, so the
    // push is rejected and remote recovery must replay on the newer target.
    const writer = join(fixture.root, "remote-mover");
    git(fixture.root, "clone", "--branch", "dev", remote, writer);
    git(writer, "config", "user.name", "Remote User");
    git(writer, "config", "user.email", "remote@example.com");
    const marker = join(fixture.root, "remote-moved");
    const mover = join(fixture.root, "move-remote.cjs");
    await writeFile(
      mover,
      `const fs = require("fs");
const { execFileSync } = require("child_process");
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, "moved");
  const cwd = ${JSON.stringify(writer)};
  fs.writeFileSync(cwd + "/later.txt", "later\\n");
  execFileSync("git", ["add", "later.txt"], { cwd });
  execFileSync("git", ["commit", "-m", "later remote movement"], { cwd });
  execFileSync("git", ["push", "origin", "dev"], { cwd });
}
`,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, mover],
      ];
    });

    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "remote replay"],
      fake.env,
    );

    const completed = (await sessions(fixture))[0]!;
    expect(completed.status, completed.latestError).toBe("succeeded");
    expect(completed.remoteRecoveryAttempts).toBe(1);
    expect(completed.remoteRecoveryWorktree).toBeTruthy();
    expect(completed.remoteRecoveryWorktree).not.toBe(canonical);
    const later = git(writer, "rev-parse", "HEAD");
    for (const commit of [ready, later])
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        commit,
        completed.promotedCommit,
      );
    expect(git(remote, "rev-parse", "dev")).toBe(completed.promotedCommit);
    expect(git(canonical, "rev-parse", "MERGE_HEAD")).toBe(otherMergeHead);
    expect(git(canonical, "ls-files", "-s")).toBe(otherIndex);
    expect(await readFile(join(canonical, "other.txt"), "utf8")).toBe(
      "other\n",
    );
  });

  it("reclaims its own dead lock mid remote replay, refusing a mismatched merge and leaving another session's shared merge alone", async () => {
    // BYT-198: the state BYT-167 left on win-w-dly-480.
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "remote replay"],
      fake.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local");
    const session = (await sessions(fixture))[0]!;
    const canonical = join(fixture.runtime, "worktrees", session.repositoryId);
    await mkdir(join(fixture.runtime, "worktrees"), { recursive: true });
    git(
      fixture.repo,
      "worktree",
      "add",
      "-b",
      "sesh-integrator/integration",
      canonical,
      "main",
    );
    git(canonical, "switch", "-c", "other-session");
    commitFile(canonical, "other.txt", "other\n", "other session");
    git(canonical, "switch", "sesh-integrator/integration");
    git(canonical, "merge", "--no-ff", "--no-commit", "other-session");
    const otherMergeHead = git(canonical, "rev-parse", "MERGE_HEAD");
    const otherIndex = git(canonical, "ls-files", "-s");
    advanceRemote(fixture, remote, "remote.txt", "remote\n");
    // The remote moves during integration validation with a conflicting file,
    // so the remote replay stops for a staged resolution.
    const writer = join(fixture.root, "remote-mover");
    git(fixture.root, "clone", "--branch", "dev", remote, writer);
    git(writer, "config", "user.name", "Remote User");
    git(writer, "config", "user.email", "remote@example.com");
    const marker = join(fixture.root, "remote-moved");
    const mover = join(fixture.root, "move-remote.cjs");
    await writeFile(
      mover,
      `const fs = require("fs");
const { execFileSync } = require("child_process");
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, "moved");
  const cwd = ${JSON.stringify(writer)};
  fs.writeFileSync(cwd + "/local.txt", "later\\n");
  execFileSync("git", ["add", "local.txt"], { cwd });
  execFileSync("git", ["commit", "-m", "later remote movement"], { cwd });
  execFileSync("git", ["push", "origin", "dev"], { cwd });
}
`,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, mover],
      ];
    });
    const conflicted = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "remote replay"],
      fake.env,
    );
    expect(conflicted.code).toBe(1);
    const recovering = (await sessions(fixture))[0]!;
    expect(recovering.recoveryPhase).toBe("remote_promotion");
    expect(recovering.promotedCommit).toBeTruthy();
    const recovery = recovering.remoteRecoveryWorktree;
    expect(recovery).toBeTruthy();
    await writeFile(join(recovery, "local.txt"), "local\nlater\n");
    git(recovery, "add", "local.txt");
    const recoveryMergeHead = git(recovery, "rev-parse", "MERGE_HEAD");
    // The resuming run was killed: its lock names a dead PID.
    const lockPath = join(
      fixture.runtime,
      "locks",
      `${recovering.repositoryId}.lock`,
    );
    const deadLock = JSON.stringify({
      pid: 99_999_999,
      hostname: hostname(),
      sessionId: recovering.id,
      acquiredAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
      token: "stopped-run",
    });
    await writeFile(lockPath, deadLock);
    const recordPath = join(
      fixture.runtime,
      "sessions",
      `${recovering.id}.json`,
    );
    const patchRecord = async (mutate: (record: any) => void) => {
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      mutate(record);
      await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    };

    // Another session's begin names the owner and how to recover.
    const other = join(fixture.root, "other-begin");
    git(fixture.repo, "worktree", "add", "-b", "other-begin", other, "main");
    const waiting = await runCli(
      fixture,
      other,
      ["begin", "--summary", "other", "--sync-target"],
      fake.env,
    );
    expect(waiting.code).toBe(1);
    expect(waiting.stderr).toContain(
      `Run seshx resume --session ${recovering.id} so the owning session reclaims its own lock`,
    );

    // A merge that differs from the recorded remote recovery is refused.
    await patchRecord((record) => {
      record.remoteRecoveryCommit = otherMergeHead;
    });
    const refused = await runCli(fixture, fixture.repo, ["resume"], fake.env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `MERGE_HEAD is ${recoveryMergeHead}, expected ${otherMergeHead}`,
    );
    expect(await readFile(lockPath, "utf8")).toBe(deadLock);
    await patchRecord((record) => {
      record.remoteRecoveryCommit = recoveryMergeHead;
    });

    const resumed = await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["resume"],
      fake.env,
    );

    expect(resumed.stdout).toContain(
      `Removed stale lock ${lockPath} of ${recovering.id} (dead pid 99999999`,
    );
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status, completed.latestError).toBe("succeeded");
    expect(git(remote, "rev-parse", "dev")).toBe(completed.promotedCommit);
    expect(
      git(fixture.repo, "show", `${completed.promotedCommit}:local.txt`),
    ).toBe("local\nlater");
    expect(await exists(lockPath)).toBe(false);
    expect(git(canonical, "rev-parse", "MERGE_HEAD")).toBe(otherMergeHead);
    expect(git(canonical, "ls-files", "-s")).toBe(otherIndex);
    await runCliOkWithEnv(
      fixture,
      other,
      ["begin", "--summary", "other", "--sync-target"],
      fake.env,
    );
    expect(git(canonical, "rev-parse", "MERGE_HEAD")).toBe(otherMergeHead);
  });

  it("preserves a resumable conflict against the freshly fetched shared target", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "conflict"],
      fake.env,
    );
    commitFile(fixture.repo, "shared.txt", "local\n", "local change");
    advanceRemote(fixture, remote, "shared.txt", "remote\n");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "conflict"],
      fake.env,
    );

    expect(result.code).toBe(1);
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("needs_review");
    expect(pending.latestError).toContain("Merge conflict requires resolution");
    const integrationWorktree = join(
      fixture.runtime,
      "worktrees",
      pending.repositoryId,
    );
    await writeFile(join(integrationWorktree, "shared.txt"), "local\nremote\n");
    git(integrationWorktree, "add", "shared.txt");
    await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);
    expect((await sessions(fixture))[0].status).toBe("succeeded");
  });

  it("stops shared-target recovery when full validation fails", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          "process.exit(require('fs').existsSync('remote.txt') ? 9 : 0)",
        ],
      ];
    });
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "validation"],
      fake.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local change");
    advanceRemote(fixture, remote, "remote.txt", "remote\n");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "validation"],
      fake.env,
    );

    expect(result.code).toBe(1);
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("validation_pending");
    expect(pending.latestError).toContain("Validation failed (9)");
    expect(git(remote, "rev-parse", "refs/heads/dev")).not.toBe(
      pending.promotedCommit,
    );
  });

  it("stops after bounded retries when the shared remote keeps moving, then catches up and lands on resume", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    const moving = await createMovingGit(fixture, remote, fake.env);
    // Logs each validated tree's remote movements and the turn held meanwhile.
    const validationLog = join(fixture.root, "moving-validation.log");
    const validator = join(fixture.root, "moving-validator.cjs");
    const turnRef = "refs/sesh-integrator/turns/dev";
    await writeFile(
      validator,
      `const fs = require("fs");
const { spawnSync } = require("child_process");
const turn = spawnSync("git", ["log", "-1", "--format=%b", ${JSON.stringify(turnRef)}], { cwd: ${JSON.stringify(remote)}, encoding: "utf8" });
fs.appendFileSync(${JSON.stringify(validationLog)}, JSON.stringify({
  movements: fs.readdirSync(".").filter((name) => name.startsWith("movement-")).length,
  turn: turn.status === 0 ? JSON.parse(turn.stdout) : null,
}) + "\\n");
`,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, validator],
      ];
    });
    const validations = async () =>
      (await readFile(validationLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "moving"],
      moving.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local change");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "moving"],
      moving.env,
    );

    expect(result.code).toBe(1);
    const pending = (await sessions(fixture))[0]!;
    expect(pending.remoteRecoveryAttempts, pending.latestError).toBe(3);
    expect(await readFile(fake.log, "utf8")).toContain("auth status");
    expect(pending.latestError).toContain(
      "kept moving after 3 validated recovery attempts",
    );
    const held = { version: 1, session: pending.id, held: true };
    const released = { ...held, held: false };
    expect(await validations()).toEqual([
      { movements: 0, turn: null },
      { movements: 1, turn: held },
      { movements: 2, turn: held },
      { movements: 3, turn: held },
    ]);
    const turn = () =>
      JSON.parse(git(remote, "log", "-1", "--format=%b", turnRef));
    expect(turn()).toEqual(released);

    // BYT-552: the remote moves once more during the resume, then settles.
    const resumed = await runCli(fixture, fixture.repo, ["resume"], {
      ...moving.env,
      FAKE_MOVING_LIMIT: "5",
    });

    expect(resumed.code, resumed.stderr).toBe(0);
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect((await validations()).slice(4)).toEqual([
      { movements: 5, turn: held },
    ]);
    expect(turn()).toEqual(released);
    const landed = git(remote, "rev-parse", "refs/heads/dev");
    expect(landed).toBe(completed.promotedCommit);
    // Every competing commit is still there: nothing was forced.
    const files = git(remote, "ls-tree", "--name-only", landed).split("\n");
    expect(files).toEqual(
      expect.arrayContaining([
        "local.txt",
        ...[1, 2, 3, 4, 5].map((count) => `movement-${count}.txt`),
      ]),
    );
  });

  // BYT-380: another tool's fetch of main between the target fetch and its
  // read rewrote FETCH_HEAD, so main's tip was taken for dev's and refused.
  it("reads the shared target's real tip when another fetch runs in between", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "concurrent fetch"],
      fake.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local change");
    advanceRemote(fixture, remote, "remote.txt", "remote\n");
    const remoteDev = git(remote, "rev-parse", "refs/heads/dev");
    const mainWriter = join(fixture.root, "main-writer");
    git(fixture.root, "clone", remote, mainWriter);
    git(mainWriter, "config", "user.name", "Remote User");
    git(mainWriter, "config", "user.email", "remote@example.com");
    git(mainWriter, "switch", "-C", "main", "origin/main");
    commitFile(mainWriter, "hotfix.txt", "hotfix\n", "main moved apart");
    git(mainWriter, "push", "origin", "HEAD:refs/heads/main");
    const concurrent = await createConcurrentFetchGit(fixture, fake.env);

    const result = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "concurrent fetch"],
      concurrent.env,
    );

    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(concurrent.log, "utf8")).toContain("-> 0");
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(completed.remoteRecoveryBaseline).toBe(remoteDev);
    expect(git(remote, "rev-parse", "refs/heads/dev")).toBe(
      completed.promotedCommit,
    );
    git(
      fixture.repo,
      "merge-base",
      "--is-ancestor",
      remoteDev,
      completed.promotedCommit,
    );
  });

  it("stops explicitly when shared-target history was rewritten", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "rewritten"],
      fake.env,
    );
    commitFile(fixture.repo, "local.txt", "local\n", "local change");
    replaceRemoteHistory(fixture, remote);

    const result = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "rewritten"],
      fake.env,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("history was replaced or diverged");
    expect(result.stderr).toContain(
      "Refusing to establish an integration baseline",
    );
    expect(result.stderr).toContain(
      "through a private fetch ref, not FETCH_HEAD",
    );
    const pending = (await sessions(fixture))[0]!;
    expect(pending.promotedCommit).toBeUndefined();
  });
});
