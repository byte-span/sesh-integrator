// @slow-test (see docs/development.md, "Test tiers")
// Observable Git baselines: dirty, inaccessible and deleted paths around begin.
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  commitFile,
  createFixture,
  createPermissionGit,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  runCliOkWithEnv,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(4);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("records and preserves a pre-existing accessible dirty file", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, "dirty.txt"), "dirty\n");

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "dirty task",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain("pre-existing unstaged change recorded");
    expect(git(fixture.repo, "branch", "--show-current")).toMatch(
      /^codex\/session-/,
    );
    await writeFile(join(fixture.repo, "README.md"), "task\n");
    git(fixture.repo, "add", "README.md");
    git(fixture.repo, "commit", "-m", "README task", "--", "README.md");
    const validation = await runCli(fixture, fixture.repo, ["validate"]);
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stderr).toContain("preserving and excluding it");
    const integration = await runCli(fixture, fixture.repo, [
      "integrate",
      "--summary",
      "README complete",
    ]);
    expect(integration.code, integration.stderr).toBe(0);
    expect(await readFile(join(fixture.repo, "dirty.txt"), "utf8")).toBe(
      "dirty\n",
    );
    expect(() =>
      git(fixture.repo, "show", "sesh-integrator/integration:dirty.txt"),
    ).toThrow();
  });

  it("allows a consistently inaccessible tracked file outside a README-only task", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "tracked secret\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(fixture, ".env.local", true);

    const begin = await runCli(
      fixture,
      fixture.repo,
      ["begin", "--summary", "README only"],
      fakeGit.env,
    );
    expect(begin.code, begin.stderr).toBe(0);
    expect(begin.stderr).toContain("tracked path is inaccessible and unstaged");
    const active = (await sessions(fixture))[0];
    expect(active.gitBaseline.commands.status.code).toBe(1);
    expect(active.gitBaseline.commands.status.stderr).toContain(
      "Operation not permitted",
    );
    expect(active.gitBaseline.commands.worktreeDiff.stdout).toContain(
      ".env.local",
    );

    commitFile(fixture.repo, "README.md", "README task\n", "README task");
    const validation = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stderr).toContain(
      "observably unchanged; preserving and excluding it",
    );
    expect(validation.stderr).toContain("disk contents were not verified");
    const integration = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "README complete"],
      fakeGit.env,
    );
    expect(integration.code, integration.stderr).toBe(0);
    expect(
      git(fixture.repo, "show", "sesh-integrator/integration:README.md"),
    ).toBe("README task");
    expect(
      git(fixture.repo, "show", "sesh-integrator/integration:.env.local"),
    ).toBe("tracked secret");
  });

  it("integrates when sandboxed Git omits an inaccessible tracked path from porcelain status", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "tracked secret\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(
      fixture,
      ".env.local",
      true,
      "sandbox-status-omission",
    );

    const begin = await runCli(
      fixture,
      fixture.repo,
      ["begin", "--summary", "application change"],
      fakeGit.env,
    );
    expect(begin.code, begin.stderr).toBe(0);
    const active = (await sessions(fixture))[0];
    const inaccessiblePath = active.gitBaseline.paths.find(
      (path: { path: string }) => path.path === ".env.local",
    );
    expect(active.gitBaseline.commands.status.code).toBe(0);
    expect(active.gitBaseline.commands.status.stdout).toBe("");
    expect(inaccessiblePath.status).toBeNull();
    expect(inaccessiblePath.worktreeRaw).toMatch(/ D$/);

    commitFile(
      fixture.repo,
      "app.ts",
      "export const ready = true;\n",
      "application task",
    );
    const validation = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stdout).toContain("Validation tier: full");

    const integration = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "Application change complete"],
      fakeGit.env,
    );
    expect(integration.code, integration.stderr).toBe(0);
    expect(integration.stderr).toContain(
      "remains inaccessible, tracked, unstaged, and outside the task diff",
    );
    expect(
      git(fixture.repo, "show", "sesh-integrator/integration:app.ts"),
    ).toBe("export const ready = true;");
    expect(
      git(fixture.repo, "show", "sesh-integrator/integration:.env.local"),
    ).toBe("tracked secret");
    const completed = (await sessions(fixture))[0];
    expect(completed.status).toBe("succeeded");
  });

  it("accepts a baseline-inaccessible path later omitted by Git when its index entry is unchanged", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "tracked secret\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(
      fixture,
      ".env.local",
      true,
      "sandbox-status-omission",
    );
    const begin = await runCli(
      fixture,
      fixture.repo,
      ["begin", "--summary", "application change"],
      fakeGit.env,
    );
    expect(begin.code, begin.stderr).toBe(0);
    await writeFile(fakeGit.state, "normal\n");
    commitFile(
      fixture.repo,
      "app.ts",
      "export const ready = true;\n",
      "application task",
    );

    const validation = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );

    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stderr).toContain(
      "omitted by current worktree observation",
    );
    expect(validation.stderr).toContain("disk contents were not verified");
  });

  it("blocks an initially inaccessible path when it becomes staged", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "one\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(fixture, ".env.local", true);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "README"],
      fakeGit.env,
    );
    await writeFile(join(fixture.repo, ".env.local"), "two\n");
    git(fixture.repo, "add", ".env.local");
    await writeFile(join(fixture.repo, "README.md"), "task\n");
    git(fixture.repo, "add", "README.md");
    git(fixture.repo, "commit", "-m", "README task", "--", "README.md");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("non-task path is staged");
  });

  it("blocks a task commit that explicitly targets an initially inaccessible path", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "one\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(fixture, ".env.local", true);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "environment task"],
      fakeGit.env,
    );
    await writeFile(join(fixture.repo, ".env.local"), "two\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "change environment file");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "task commit targets a path that was inaccessible at begin",
    );
  });

  it("blocks a newly appearing inaccessible path after begin", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".env.local"), "one\n");
    git(fixture.repo, "add", ".env.local");
    git(fixture.repo, "commit", "-m", "track environment file");
    const fakeGit = await createPermissionGit(fixture, ".env.local", false);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "README"],
      fakeGit.env,
    );
    await writeFile(fakeGit.state, "inaccessible\n");
    commitFile(fixture.repo, "README.md", "task\n", "README task");

    const result = await runCli(
      fixture,
      fixture.repo,
      ["validate"],
      fakeGit.env,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "new unrelated inaccessible or permission-error path",
    );
  });

  it("blocks a genuine tracked-file deletion introduced after begin", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, "kept.txt"), "keep\n");
    git(fixture.repo, "add", "kept.txt");
    git(fixture.repo, "commit", "-m", "add kept file");
    await runCliOk(fixture, fixture.repo, ["begin", "--summary", "README"]);
    await rm(join(fixture.repo, "kept.txt"));
    commitFile(fixture.repo, "README.md", "task\n", "README task");

    const result = await runCli(fixture, fixture.repo, ["validate"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("new unrelated tracked-file deletion");
  });

  it("blocks setup commands that create changes after the captured baseline", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.repositories[0].setupCommands = [
        [
          process.execPath,
          "-e",
          'require("fs").writeFileSync("setup-created.txt", "created\\n")',
        ],
      ];
    });

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "task",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Observable Git state blocked setup");
    expect(result.stderr).toContain("new unrelated modification");
    expect(await sessions(fixture)).toEqual([]);
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");
  });

  it("fails legacy active sessions with a clear baseline migration message", async () => {
    const fixture = await createFixture();
    await runCliOk(fixture, fixture.repo, ["begin", "--summary", "legacy"]);
    const sessionDirectory = join(fixture.runtime, "sessions");
    const sessionPath = join(
      sessionDirectory,
      (await readdir(sessionDirectory))[0]!,
    );
    const legacy = JSON.parse(await readFile(sessionPath, "utf8"));
    delete legacy.gitBaseline;
    await writeFile(sessionPath, `${JSON.stringify(legacy, null, 2)}\n`);
    commitFile(fixture.repo, "README.md", "task\n", "README task");

    const result = await runCli(fixture, fixture.repo, ["validate"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("predates observable Git baselines");
    expect(result.stderr).toContain("Start a new sesh-integrator session");
  });
});
