// @slow-test (see docs/development.md, "Test tiers")
// @covers src/pull-request.ts
// Shared-target promotion: recovery when the remote target moves or diverges.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceRemote,
  commitFile,
  configureSharedTargetPromotion,
  createFakeGh,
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

  it.each([
    "clean",
    "conflict",
    "validation",
    "rewritten-target",
    "rewritten-staging",
  ])(
    "recovers isolated staging that omitted the already-recorded shared target (%s)",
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
      const blocked = await runCli(
        fixture,
        fixture.repo,
        ["integrate", "--summary", "isolated staging recovery"],
        fake.env,
      );
      expect(blocked.code, blocked.stderr).toBe(1);
      const pending = (await sessions(fixture))[0]!;
      expect(pending.status).toBe("promotion_pending");
      expect(pending.targetCommitBeforeIntegration).toBe(target);
      expect(pending.recoveryPhase).toBe("promotion");
      const originalResult = pending.integratedCommit;
      const manifestBefore = JSON.parse(
        await readFile(
          join(pending.recoveryBundle.path, "manifest.json"),
          "utf8",
        ),
      );
      const validationLog = join(fixture.root, "recovery-validation");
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
      if (mode.startsWith("rewritten-")) {
        const branch =
          mode === "rewritten-target" ? "dev" : "sesh-integrator/integration";
        const replacement = git(
          fixture.repo,
          "commit-tree",
          `${target}^{tree}`,
          "-m",
          "replacement history",
        );
        git(fixture.repo, "update-ref", `refs/heads/${branch}`, replacement);
        const refused = await runCli(
          fixture,
          fixture.repo,
          ["resume"],
          fake.env,
        );
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(
          mode === "rewritten-target"
            ? "history was rewritten"
            : "staging diverged",
        );
        expect(git(fixture.repo, "rev-parse", branch)).toBe(replacement);
        expect(git(remote, "rev-parse", "dev")).toBe(target);
        expect(await exists(validationLog)).toBe(false);
        expect(await readFile(join(canonical, "shared.txt"), "utf8")).toBe(
          "other session work\n",
        );
        return;
      }
      const resumed = await runCli(fixture, fixture.repo, ["resume"], fake.env);
      if (mode !== "clean") {
        expect(resumed.code, resumed.stderr).toBe(1);
        const recovering = (await sessions(fixture))[0]!;
        expect(recovering.status).toBe(
          mode === "conflict" ? "needs_review" : "validation_pending",
        );
        expect(git(fixture.repo, "rev-parse", "dev")).toBe(target);
        expect(git(remote, "rev-parse", "dev")).toBe(target);
        if (mode === "conflict") {
          await writeFile(
            join(recovering.integrationWorktreePath, "shared.txt"),
            "local\nremote\n",
          );
          git(recovering.integrationWorktreePath, "add", "shared.txt");
        } else await writeFile(gate, "pass");
        await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);
      } else expect(resumed.code, resumed.stderr).toBe(0);
      const completed = (await sessions(fixture))[0]!;
      expect(completed.status).toBe("succeeded");
      expect(completed.readyCommit).toBe(ready);
      expect(completed.localTargetRecovery.baseCommit).toBe(originalResult);
      for (const commit of [ready, originalResult, target])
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
      const manifestAfter = JSON.parse(
        await readFile(
          join(completed.recoveryBundle.path, "manifest.json"),
          "utf8",
        ),
      );
      expect(manifestAfter.targetCommit).toBe(manifestBefore.targetCommit);
      expect(
        manifestAfter.snapshots.slice(0, manifestBefore.snapshots.length),
      ).toEqual(manifestBefore.snapshots);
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
    const blocked = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "remote replay"],
      fake.env,
    );
    expect(blocked.code, blocked.stderr).toBe(1);
    expect((await sessions(fixture))[0]!.status).toBe("promotion_pending");
    // The remote moves again while local recovery validates, so the push is
    // rejected and remote recovery must replay on the newer remote target.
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

    await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);

    const completed = (await sessions(fixture))[0]!;
    expect(completed.status, completed.latestError).toBe("succeeded");
    expect(completed.remoteRecoveryAttempts).toBe(1);
    expect(completed.remoteRecoveryWorktree).toBe(
      completed.localTargetRecovery.worktree,
    );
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

  it("stops after bounded retries when the shared remote keeps moving", async () => {
    const fixture = await createFixture();
    const remote = await configureSharedTargetPromotion(fixture);
    const fake = await createFakeGh(fixture);
    const moving = await createMovingGit(fixture, remote, fake.env);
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
    const pending = (await sessions(fixture))[0]!;
    expect(pending.promotedCommit).toBeUndefined();
  });
});
