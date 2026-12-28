// @slow-test (see docs/development.md, "Test tiers")
// @covers src/completion.ts src/status.ts
// Target promotion: checked-out and dirty targets, and post-integration checks.
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  addWorktree,
  commitFile,
  createFixture,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("waits for a clean target checkout before running post-integration commands", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "unheld-post-target");
    git(fixture.repo, "switch", "--detach");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "unheld post target",
    ]);
    commitFile(worktree, "unheld-post.txt", "safe\n", "unheld post commit");
    commitFile(
      worktree,
      "TASKS.json",
      JSON.stringify({
        schemaVersion: 1,
        tasks: [{ id: "CWS-1", status: "ready" }],
      }),
      "task register",
    );
    const marker = join(fixture.root, "unheld-post-ran.txt");
    await updateConfig(fixture, (config) => {
      config.repositories[0].postIntegrationCommands = [
        [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)},process.cwd())`,
        ],
      ];
    });

    const blocked = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "unheld post target complete",
      "--rollout",
      "manual",
      "--follow-up",
      "CWS-1: On a trusted machine, add CWS_CLIENT_ID and CWS_CLIENT_SECRET to the chrome-web-store GitHub environment.",
      "--follow-up",
      "CWS-1: On a trusted machine, add CWS_REFRESH_TOKEN to the chrome-web-store GitHub environment.",
    ]);

    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain(
      "must be checked out in one clean worktree",
    );
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("promotion_pending");
    await expect(readFile(marker, "utf8")).rejects.toThrow();

    for (const action of pending.rolloutFollowUps)
      expect(blocked.stdout).toContain(`Manual follow-up: ${action}`);
    expect(blocked.stdout).toContain("Outstanding integration prerequisite:");
    expect(blocked.stdout).not.toContain("No manual follow-up required.");
    const pendingStatus = await runCliOk(fixture, worktree, [
      "status",
      "--session",
      pending.id,
    ]);
    expect(pendingStatus.stdout).toContain(
      "Outstanding integration prerequisite:",
    );
    expect(pendingStatus.stdout).not.toContain("No manual follow-up required.");

    const targetHolder = join(fixture.root, "target-holder");
    git(fixture.repo, "worktree", "add", targetHolder, "main");
    const resumed = await runCliOk(fixture, worktree, ["resume"]);
    const recoveredStatus = await runCliOk(fixture, worktree, [
      "status",
      "--session",
      pending.id,
    ]);
    for (const output of [resumed.stdout, recoveredStatus.stdout]) {
      for (const action of pending.rolloutFollowUps)
        expect(output).toContain(`Manual follow-up: ${action}`);
      expect(output).not.toContain("Outstanding integration prerequisite:");
      expect(output).not.toContain("must be checked out in one clean worktree");
      expect(output).not.toContain("No manual follow-up required.");
    }
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(completed.latestError).toBeUndefined();
    expect(completed.rolloutFollowUps).toEqual(pending.rolloutFollowUps);
    expect(await readFile(marker, "utf8")).toBe(await realpath(targetHolder));
    expect(git(targetHolder, "branch", "--show-current")).toBe("main");
    expect(git(targetHolder, "rev-parse", "HEAD")).toBe(
      completed.integratedCommit,
    );
  });

  it("never pushes target promotion", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    await mkdir(remote);
    git(remote, "init", "--bare");
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "push", "origin", "main");
    const remoteBefore = git(remote, "rev-parse", "refs/heads/main");
    const worktree = await addWorktree(fixture, "no-push");
    await runCliOk(fixture, worktree, ["begin", "--summary", "no push"]);
    commitFile(worktree, "local-only.txt", "local\n", "local-only source");

    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "local promotion only",
    ]);

    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(remoteBefore);
    expect(git(fixture.repo, "rev-parse", "main")).not.toBe(remoteBefore);
  });

  it("preserves a validated integration when the checked-out target is dirty and resumes safely", async () => {
    const fixture = await createFixture();
    const originalMain = git(fixture.repo, "rev-parse", "main");
    const worktree = await addWorktree(fixture, "dirty-target");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "dirty target handling",
    ]);
    commitFile(worktree, "target-safe.txt", "safe\n", "target-safe commit");
    await writeFile(join(fixture.repo, "shared.txt"), "user change\n");

    const blocked = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "dirty target complete",
    ]);

    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("Target worktree");
    expect(blocked.stderr).toContain("dirty");
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("promotion_pending");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(originalMain);
    // The unpromoted integration stays off staging (BYT-314).
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      originalMain,
    );
    expect(await readFile(join(fixture.repo, "shared.txt"), "utf8")).toBe(
      "user change\n",
    );

    await writeFile(join(fixture.repo, "shared.txt"), "base\n");
    await runCliOk(fixture, worktree, ["resume"]);
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      completed.integratedCommit,
    );
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      completed.integratedCommit,
    );
  });

  it("promotes past untracked Claude desktop worktrees but not other untracked .claude paths", async () => {
    const fixture = await createFixture();
    const desktop = join(fixture.repo, ".claude", "worktrees", "desktop");
    git(fixture.repo, "worktree", "add", "-b", "claude-desktop", desktop);
    await writeFile(join(fixture.repo, ".claude", "user-note.txt"), "keep\n");
    const worktree = await addWorktree(fixture, "claude-desktop-target");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "claude desktop target",
    ]);
    commitFile(worktree, "claude-safe.txt", "safe\n", "claude-safe commit");

    const blocked = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "claude desktop target complete",
    ]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("dirty");
    expect((await sessions(fixture))[0]!.status).toBe("promotion_pending");

    await rm(join(fixture.repo, ".claude", "user-note.txt"));
    await runCliOk(fixture, worktree, ["resume"]);
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      completed.integratedCommit,
    );
    expect(git(desktop, "symbolic-ref", "--short", "HEAD")).toBe(
      "claude-desktop",
    );
  });

  it("runs post-integration commands on the promoted target worktree", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "post-integration");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "post-integration command",
    ]);
    commitFile(worktree, "post.txt", "post\n", "post source commit");
    const originalHead = git(fixture.repo, "rev-parse", "main");
    const marker = join(fixture.root, "post-integration-ran.txt");
    await updateConfig(fixture, (config) => {
      config.repositories[0].postIntegrationCommands = [
        [
          process.execPath,
          "-e",
          `const {execFileSync}=require("node:child_process");const fs=require("node:fs");const current=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();const staging=execFileSync("git",["rev-parse","sesh-integrator/integration"],{encoding:"utf8"}).trim();const target=execFileSync("git",["rev-parse","main"],{encoding:"utf8"}).trim();const branch=execFileSync("git",["branch","--show-current"],{encoding:"utf8"}).trim();if(current!==staging||current!==target||branch!=="main"||current===${JSON.stringify(
            originalHead,
          )})process.exit(9);fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({branch,current,cwd:process.cwd()}));`,
        ],
      ];
    });

    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "post-integration complete",
    ]);

    const complete = (await sessions(fixture))[0]!;
    expect(complete.status).toBe("succeeded");
    expect(complete.postIntegrationResults).toHaveLength(1);
    expect(complete.postIntegrationResults[0].exitCode).toBe(0);
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
      branch: "main",
      current: complete.integratedCommit,
      cwd: await realpath(fixture.repo),
    });

    const alreadyPresentPath = join(fixture.root, "already-present");
    git(
      fixture.repo,
      "worktree",
      "add",
      "-b",
      "already-present",
      alreadyPresentPath,
      complete.readyCommit,
    );
    const alreadyPresent = await realpath(alreadyPresentPath);
    await runCliOk(fixture, alreadyPresent, [
      "begin",
      "--summary",
      "already integrated",
    ]);
    await runCliOk(fixture, alreadyPresent, [
      "integrate",
      "--summary",
      "no branch advance",
    ]);
    const skipped = (await sessions(fixture)).find(
      (session) => session.worktreePath === alreadyPresent,
    )!;
    expect(skipped.status).toBe("succeeded");
    expect(skipped.postIntegrationResults).toEqual([]);
  });

  it("preserves an advanced integration commit when a post-integration command fails", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "post-integration-failure");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "post-integration failure",
    ]);
    const readyCommit = commitFile(
      worktree,
      "post-failure.txt",
      "failure\n",
      "post failure source commit",
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].postIntegrationCommands = [
        [process.execPath, "-e", "process.exit(8)"],
        [process.execPath, "-e", "process.exit(0)"],
      ];
    });

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "post-integration should fail",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "Post-integration check failed after target promotion",
    );
    const failed = (await sessions(fixture))[0]!;
    expect(failed.status).toBe("needs_review");
    expect(failed.integratedCommit).toBe(
      git(fixture.repo, "rev-parse", "sesh-integrator/integration"),
    );
    expect(failed.integratedAt).toBeTruthy();
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      failed.integratedCommit,
    );
    expect(failed.promotedCommit).toBe(failed.integratedCommit);
    expect(failed.postIntegrationResults).toHaveLength(1);
    expect(failed.postIntegrationResults[0].exitCode).toBe(8);
    expect(
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        readyCommit,
        "sesh-integrator/integration",
      ),
    ).toBe("");
    expect(git(worktree, "status", "--porcelain=v1")).toBe("");

    await updateConfig(fixture, (config) => {
      config.repositories[0].postIntegrationCommands = [
        [process.execPath, "-e", "process.exit(0)"],
      ];
    });
    await runCliOk(fixture, worktree, ["resume"]);
    const recovered = (await sessions(fixture))[0]!;
    expect(recovered.status).toBe("succeeded");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      recovered.integratedCommit,
    );
  });
});
