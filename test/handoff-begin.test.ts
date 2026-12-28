// @slow-test (see docs/development.md, "Test tiers")
// @covers src/worktree-location.ts src/status.ts
// Begin: automatic task branches and managed source worktrees.
import { realpath, writeFile } from "node:fs/promises";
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
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("automatically creates a task branch from a clean detached worktree", async () => {
    const fixture = await createFixture();
    const detachedPath = join(fixture.root, "detached");
    git(fixture.repo, "worktree", "add", "--detach", detachedPath, "main");
    const worktree = await realpath(detachedPath);
    const startCommit = git(worktree, "rev-parse", "HEAD");

    const result = await runCli(fixture, worktree, [
      "begin",
      "--summary",
      "detached task",
    ]);

    expect(result.code, result.stderr).toBe(0);
    const branch = git(worktree, "branch", "--show-current");
    expect(branch).toMatch(/^codex\/session-[a-z0-9-]+$/);
    expect(result.stdout).toContain(`Created task branch ${branch}`);
    const active = (await sessions(fixture))[0]!;
    expect(active.branch).toBe(branch);
    expect(active.startCommit).toBe(startCommit);
  });

  it("automatically leaves the default branch for a clean task", async () => {
    const fixture = await createFixture();
    const startCommit = git(fixture.repo, "rev-parse", "HEAD");

    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "default branch task",
    ]);

    const branch = git(fixture.repo, "branch", "--show-current");
    expect(branch).toMatch(/^codex\/session-[a-z0-9-]+$/);
    const active = (await sessions(fixture))[0]!;
    expect(active.branch).toBe(branch);
    expect(active.startCommit).toBe(startCommit);
  });

  it("automatically leaves an explicitly configured target branch", async () => {
    const fixture = await createFixture();
    git(fixture.repo, "switch", "-c", "develop");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "develop";
    });

    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "target branch task",
    ]);

    expect(git(fixture.repo, "branch", "--show-current")).toMatch(
      /^codex\/session-/,
    );
  });

  it("supports opting out of automatic branch creation", async () => {
    const fixture = await createFixture();

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "strict task",
      "--no-auto-branch",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Cannot begin on target branch main");
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");
  });

  it("creates a separate source worktree for a CLI checkout when requested", async () => {
    const fixture = await createFixture();

    const begin = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "isolated CLI task",
      "--create-worktree",
    ]);

    expect(begin.code, begin.stderr).toBe(0);
    const active = (await sessions(fixture))[0]!;
    expect(active.status).toBe("active");
    expect(active.launchWorktreePath).toBe(await realpath(fixture.repo));
    expect(active.managedSourceWorktree).toBe(true);
    expect(active.worktreePath).not.toBe(await realpath(fixture.repo));
    expect(active.worktreePath).toContain(
      join(fixture.runtime, "source-worktrees"),
    );
    expect(active.branch).toMatch(/^codex\/session-[a-z0-9-]+$/);
    expect(begin.stdout).toContain(`Continue task in: ${active.worktreePath}`);
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");

    commitFile(
      active.worktreePath,
      "isolated.txt",
      "isolated\n",
      "isolated source",
    );
    const integration = await runCli(fixture, active.worktreePath, [
      "integrate",
      "--summary",
      "isolated CLI task complete",
    ]);
    expect(integration.code, integration.stderr).toBe(0);
    expect(git(fixture.repo, "show", "main:isolated.txt")).toBe("isolated");
  });

  it("allows concurrent managed sessions from one launch checkout and selects ambiguous sessions explicitly", async () => {
    const fixture = await createFixture();

    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "first isolated task",
      "--create-worktree",
    ]);
    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "second isolated task",
      "--create-worktree",
    ]);

    const active = await sessions(fixture);
    expect(active).toHaveLength(2);
    expect(new Set(active.map((session) => session.worktreePath)).size).toBe(2);
    expect(active.every((session) => session.status === "active")).toBe(true);
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");

    commitFile(active[0].worktreePath, "first.txt", "first\n", "first task");
    commitFile(active[1].worktreePath, "second.txt", "second\n", "second task");

    const ambiguous = await runCli(fixture, fixture.repo, ["validate"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("Multiple matching sessions");
    expect(ambiguous.stderr).toContain("--session <session-id>");

    await runCliOk(fixture, fixture.repo, [
      "validate",
      "--session",
      active[0].id,
    ]);
    const integrated = await runCliOk(fixture, fixture.repo, [
      "integrate",
      "--summary",
      "first complete",
      "--session",
      active[0].id,
    ]);
    expect(integrated.stdout).toContain(`Promoted ${active[0].id}`);

    const filteredStatus = await runCliOk(fixture, fixture.repo, [
      "status",
      "--session",
      active[1].id,
    ]);
    expect(filteredStatus.stdout).toContain(active[1].id);
    expect(filteredStatus.stdout).not.toContain(active[0].id);
  });

  it("bases a managed source worktree on the effective target instead of a stale launch checkout", async () => {
    const fixture = await createFixture();
    git(fixture.repo, "branch", "dev", "main");
    git(fixture.repo, "switch", "dev");
    commitFile(fixture.repo, "target-only.txt", "target\n", "advance target");
    const targetHead = git(fixture.repo, "rev-parse", "HEAD");
    git(fixture.repo, "switch", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
    });

    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "target based task",
      "--create-worktree",
    ]);

    const active = (await sessions(fixture))[0]!;
    expect(active.startCommit).toBe(targetHead);
    expect(git(active.worktreePath, "show", "HEAD:target-only.txt")).toBe(
      "target",
    );
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");
  });

  it("preserves dirty launch-checkout state when creating a source worktree", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, "user-state.txt"), "do not move\n");
    git(fixture.repo, "add", "user-state.txt");
    const before = git(fixture.repo, "status", "--porcelain=v1");

    const begin = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "preserve launch state",
      "--create-worktree",
    ]);

    expect(begin.code, begin.stderr).toBe(0);
    const active = (await sessions(fixture))[0]!;
    expect(git(fixture.repo, "status", "--porcelain=v1")).toBe(before);
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");
    expect(() =>
      git(active.worktreePath, "rev-parse", "--verify", "HEAD:user-state.txt"),
    ).toThrow();
  });
});
