// @slow-test (see docs/development.md, "Test tiers")
// @covers src/agent.ts src/incident.ts
// Concurrent integrations, dependencies, validation failures and stale locks.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { posixMode } from "./fake-program.js";
import {
  addWorktree,
  commitFile,
  createFixture,
  exists,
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
  it("serializes simultaneous integrations and the final branch contains both exact snapshots", async () => {
    const fixture = await createFixture();
    const worktreeA = await addWorktree(fixture, "parallel-a");
    const worktreeB = await addWorktree(fixture, "parallel-b");
    await runCliOk(fixture, worktreeA, ["begin", "--summary", "parallel A"]);
    await runCliOk(fixture, worktreeB, ["begin", "--summary", "parallel B"]);
    const commitA = commitFile(worktreeA, "a.txt", "A\n", "commit A");
    const commitB = commitFile(worktreeB, "b.txt", "B\n", "commit B");
    await updateConfig(fixture, (config) => {
      config.lockWaitSeconds = 5;
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, "-e", "setTimeout(() => process.exit(0), 250)"],
      ];
    });

    const [resultA, resultB] = await Promise.all([
      runCli(fixture, worktreeA, ["integrate", "--summary", "A complete"]),
      runCli(fixture, worktreeB, ["integrate", "--summary", "B complete"]),
    ]);
    expect(resultA.code, resultA.stderr).toBe(0);
    expect(resultB.code, resultB.stderr).toBe(0);
    const finalHead = git(
      fixture.repo,
      "rev-parse",
      "sesh-integrator/integration",
    );
    expect(
      git(fixture.repo, "merge-base", "--is-ancestor", commitA, finalHead),
    ).toBe("");
    expect(
      git(fixture.repo, "merge-base", "--is-ancestor", commitB, finalHead),
    ).toBe("");
    expect(
      (await sessions(fixture)).every(
        (session) => session.status === "succeeded",
      ),
    ).toBe(true);
    expect(
      await readFile(
        join(
          fixture.runtime,
          "worktrees",
          (await sessions(fixture))[0]!.repositoryId,
          "a.txt",
        ),
        "utf8",
      ),
    ).toBe("A\n");
    expect(
      await readFile(
        join(
          fixture.runtime,
          "worktrees",
          (await sessions(fixture))[0]!.repositoryId,
          "b.txt",
        ),
        "utf8",
      ),
    ).toBe("B\n");
  });

  it("gives the conflict resolver timing and later-integration context without granting start-time precedence", async () => {
    const fixture = await createFixture("base\n");
    const earlier = await addWorktree(fixture, "earlier");
    const later = await addWorktree(fixture, "later");
    await runCliOk(fixture, earlier, ["begin", "--summary", "earlier task"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await runCliOk(fixture, later, ["begin", "--summary", "later task"]);
    commitFile(earlier, "shared.txt", "earlier result\n", "earlier change");
    commitFile(later, "shared.txt", "later result\n", "later change");
    await runCliOk(fixture, later, [
      "integrate",
      "--summary",
      "later integrated first",
    ]);

    const promptCapture = join(fixture.root, "prompt.txt");
    const invocationCapture = join(fixture.root, "resolver-invocation.json");
    const fakeCodex = join(fixture.root, "fake-codex.cjs");
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node\nconst fs=require('node:fs');const cp=require('node:child_process');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(
        promptCapture,
      )},input);fs.writeFileSync(${JSON.stringify(
        invocationCapture,
      )},JSON.stringify({args:process.argv.slice(2),codexHome:process.env.CODEX_HOME}));fs.writeFileSync('shared.txt','later result\\nearlier compatible addition\\n');cp.execFileSync('git',['add','shared.txt']);});\n`,
    );
    await chmod(fakeCodex, 0o755);
    await updateConfig(fixture, (config) => {
      config.codexCommand = fakeCodex;
      config.conflictResolutionMode = "nested-codex";
      config.repositories[0].conflictInstructions = "Keep compatible behavior.";
    });

    await runCliOk(fixture, earlier, [
      "integrate",
      "--summary",
      "earlier completed after later",
    ]);
    const prompt = await readFile(promptCapture, "utf8");
    const invocation = JSON.parse(await readFile(invocationCapture, "utf8"));
    expect(invocation.args).toEqual([
      "exec",
      "--sandbox",
      "workspace-write",
      "-",
    ]);
    expect(invocation.codexHome).toBe(join(fixture.runtime, "codex-home"));
    expect(
      await readFile(join(invocation.codexHome, "auth.json"), "utf8"),
    ).toBe('{"test":true}\n');
    expect(
      await readFile(join(invocation.codexHome, "config.toml"), "utf8"),
    ).toBe('model = "test-model"\n');
    expect(await posixMode(invocation.codexHome, 0o700)).toBe(0o700);
    expect(
      await posixMode(join(invocation.codexHome, "auth.json"), 0o600),
    ).toBe(0o600);
    expect(prompt).toContain("Started at:");
    expect(prompt).toContain("Ready at:");
    expect(prompt).toContain("later integrated first");
    expect(prompt).toContain(
      "Timing does not determine which implementation wins",
    );
    expect(prompt).toContain("Start time is context only");
    const integrationPath = join(
      fixture.runtime,
      "worktrees",
      (await sessions(fixture))[0]!.repositoryId,
    );
    expect(await readFile(join(integrationPath, "shared.txt"), "utf8")).toBe(
      "later result\nearlier compatible addition\n",
    );
  });

  it("honors explicit dependencies before taking the integration lock", async () => {
    const fixture = await createFixture();
    const dependencyWorktree = await addWorktree(fixture, "dependency");
    const dependentWorktree = await addWorktree(fixture, "dependent");
    await runCliOk(fixture, dependencyWorktree, [
      "begin",
      "--summary",
      "dependency",
    ]);
    const dependencyId = (await sessions(fixture)).find(
      (session) => session.worktreePath === dependencyWorktree,
    )!.id;
    await runCliOk(fixture, dependentWorktree, [
      "begin",
      "--summary",
      "dependent",
      "--depends-on",
      dependencyId,
    ]);
    commitFile(
      dependencyWorktree,
      "dependency.txt",
      "dependency\n",
      "dependency commit",
    );
    commitFile(
      dependentWorktree,
      "dependent.txt",
      "dependent\n",
      "dependent commit",
    );

    const blocked = await runCli(fixture, dependentWorktree, [
      "integrate",
      "--summary",
      "dependent complete",
    ]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("has not been promoted successfully");
    const dependentReady = (await sessions(fixture)).find(
      (session) => session.worktreePath === dependentWorktree,
    )!;
    expect(dependentReady.status).toBe("ready");
    expect(
      await exists(
        join(fixture.runtime, "locks", `${dependentReady.repositoryId}.lock`),
      ),
    ).toBe(false);

    await runCliOk(fixture, dependencyWorktree, [
      "integrate",
      "--summary",
      "dependency complete",
    ]);
    const recovered = await runCliOk(fixture, dependentWorktree, [
      "integrate",
      "--summary",
      "dependent complete",
    ]);
    expect(recovered.stdout).toContain("No manual follow-up required.");
    const status = await runCliOk(fixture, dependentWorktree, [
      "status",
      "--session",
      dependentReady.id,
    ]);
    expect(status.stdout).not.toContain("has not been promoted successfully");
    expect(status.stdout).not.toContain(
      "Outstanding integration prerequisite:",
    );
    expect(
      (await sessions(fixture)).every(
        (session) => session.status === "succeeded",
      ),
    ).toBe(true);
  });

  it("does not commit a merge when integration validation fails", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "validation-failure");
    const later = await addWorktree(fixture, "validation-failure-later");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "validation failure",
    ]);
    await runCliOk(fixture, later, ["begin", "--summary", "later valid task"]);
    commitFile(worktree, "invalid.txt", "invalid\n", "invalid source commit");
    commitFile(later, "valid.txt", "valid\n", "valid source commit");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, "-e", "process.exit(7)"],
      ];
    });
    const before = git(fixture.repo, "rev-parse", "main");
    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "should fail validation",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Validation failed");
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      before,
    );
    const pending = (await sessions(fixture)).find(
      (session) => session.worktreePath === worktree,
    )!;
    expect(pending.status).toBe("validation_pending");
    expect(pending.validationFailure?.classification).toBe("unclassified");
    expect(git(worktree, "status", "--porcelain=v1")).toBe("");

    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [];
    });
    const completed = await runCli(fixture, later, [
      "integrate",
      "--summary",
      "later valid task complete",
    ]);
    expect(completed.code, completed.stderr).toBe(0);
    expect(completed.stdout).toContain("using isolated worktree");
    expect(git(fixture.repo, "show", "main:valid.txt")).toBe("valid");
  });

  it("preserves exhausted transient validation for resume", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "transient-validation");
    const attempts = join(fixture.root, "transient-attempts.log");
    const recovery = join(fixture.root, "transient-recovered");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "transient validation",
    ]);
    commitFile(worktree, "transient.txt", "transient\n", "transient source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        {
          command: [
            process.execPath,
            "-e",
            `const fs=require('fs');fs.appendFileSync(${JSON.stringify(attempts)},'attempt\\n');if(!fs.existsSync(${JSON.stringify(recovery)}))process.exit(75)`,
          ],
          resources: { exclusive: ["generic:integration-fixture"] },
          failure: {
            classification: "transient",
            maxAttempts: 2,
            initialBackoffMs: 10,
            maxBackoffMs: 10,
          },
        },
      ];
    });

    const failed = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "transient validation complete",
    ]);
    expect(failed.code).toBe(1);
    let [pending] = await sessions(fixture);
    expect(pending.status).toBe("validation_pending");
    expect(pending.validationFailure).toMatchObject({
      classification: "transient",
      attempts: 2,
      exhausted: true,
      exclusiveResources: ["generic:integration-fixture"],
    });
    expect((await readFile(attempts, "utf8")).trim().split("\n")).toHaveLength(
      2,
    );

    await writeFile(recovery, "ready\n");
    await runCliOk(fixture, worktree, ["resume", "--retry", "service is back"]);
    [pending] = await sessions(fixture);
    expect(pending.status).toBe("succeeded");
    expect(pending.validationFailure).toBeUndefined();
  });

  it("BYT-511: integrate redoes its own ready commit's merge that an earlier run left uncommitted", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "own-leftover-merge");
    await runCliOk(fixture, worktree, ["begin", "--summary", "own leftover"]);
    commitFile(worktree, "own.txt", "own\n", "own leftover source");
    const ready = git(worktree, "rev-parse", "HEAD");
    const session = (await sessions(fixture))[0]!;
    // The session's own isolated integration worktree, as a run stopped
    // mid-merge leaves it: the ready commit merged, not committed. The shared
    // worktree holds review state, so integration picks this one again.
    const shared = join(fixture.runtime, "worktrees", session.repositoryId);
    git(
      fixture.repo,
      "worktree",
      "add",
      "-b",
      "sesh-integrator/integration",
      shared,
      "main",
    );
    await writeFile(join(shared, "review.txt"), "kept\n");
    const own = join(
      fixture.runtime,
      "worktrees",
      `${session.repositoryId}-${session.id}`,
    );
    git(fixture.repo, "worktree", "add", "--detach", own, "main");
    git(own, "merge", "--no-ff", "--no-commit", ready);

    const result = await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "after a stopped run",
    ]);

    expect(result.stdout).toContain(
      `Aborted the unfinished merge of ${ready} into`,
    );
    expect((await sessions(fixture))[0]!.status).toBe("succeeded");
    expect(git(fixture.repo, "show", "main:own.txt")).toBe("own");
  });

  it("refuses to remove a dead-owner lock over a dirty integration worktree", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "stale-lock");
    await runCliOk(fixture, worktree, ["begin", "--summary", "stale lock"]);
    commitFile(worktree, "stale.txt", "stale\n", "stale source commit");
    const session = (await sessions(fixture))[0]!;
    const integrationPath = join(
      fixture.runtime,
      "worktrees",
      session.repositoryId,
    );
    git(
      fixture.repo,
      "worktree",
      "add",
      "-b",
      "sesh-integrator/integration",
      integrationPath,
      "main",
    );
    await writeFile(join(integrationPath, "dirty.txt"), "do not discard\n");
    const lockPath = join(
      fixture.runtime,
      "locks",
      `${session.repositoryId}.lock`,
    );
    await mkdir(lockPath, { recursive: true });
    await writeFile(
      join(lockPath, "owner.json"),
      JSON.stringify({
        pid: 99_999_999,
        hostname: (await import("node:os")).hostname(),
        sessionId: "interrupted-session",
        acquiredAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
      }),
    );
    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "stale attempt",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("was not removed");
    expect(result.stderr).toContain("integration worktree is dirty");
    expect(await exists(lockPath)).toBe(true);
    expect(await readFile(join(integrationPath, "dirty.txt"), "utf8")).toBe(
      "do not discard\n",
    );
    expect(git(worktree, "status", "--porcelain=v1")).toBe("");
  });
});
