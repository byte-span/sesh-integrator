// @slow-test (see docs/development.md, "Test tiers")
// @covers src/status.ts src/completion.ts src/follow-up-tracking.ts
// @covers src/performance.ts
// Core integrate flow: rollout classification, clean merges, validation tiers.
import { readdir, readFile, writeFile } from "node:fs/promises";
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
  it("requires and reports a technology-neutral external rollout classification", async () => {
    const fixture = await createFixture();
    await runCliOk(fixture, fixture.repo, [
      "begin",
      "--summary",
      "external state contract",
    ]);
    commitFile(fixture.repo, "rollout.txt", "rollout\n", "rollout contract");

    const missing = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "missing classification"],
      { PARALLEL_INTEGRATOR_TEST_REQUIRE_ROLLOUT: "1" },
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("integrate requires --rollout");

    const manualWithoutStep = await runCli(fixture, fixture.repo, [
      "integrate",
      "--summary",
      "missing manual step",
      "--rollout",
      "manual",
    ]);
    expect(manualWithoutStep.code).toBe(1);
    expect(manualWithoutStep.stderr).toContain(
      "manual rollout requires at least one --follow-up",
    );

    const manualIntegrate = (...followUps: string[]) =>
      runCli(fixture, fixture.repo, [
        "integrate",
        "--summary",
        "tracked follow-ups",
        "--rollout",
        "manual",
        ...followUps.flatMap((item) => ["--follow-up", item]),
      ]);
    const untracked = await manualIntegrate("Configure FIXTURE_KEY somewhere.");
    expect(untracked.code).toBe(1);
    expect(untracked.stderr).toContain(
      "must start with the ID of the open task that covers it",
    );
    const noRegister = await manualIntegrate("CWS-1: Configure FIXTURE_KEY.");
    expect(noRegister.code).toBe(1);
    expect(noRegister.stderr).toContain("has no TASKS.json");
    expect(noRegister.stderr).toContain("Ask the user where to track");
    commitFile(
      fixture.repo,
      "TASKS.json",
      JSON.stringify({
        schemaVersion: 1,
        tasks: [
          { id: "CWS-1", status: "ready" },
          { id: "CWS-2", status: "blocked" },
          { id: "DONE-1", status: "completed" },
        ],
      }),
      "task register",
    );
    const unknown = await manualIntegrate("NOPE-1: Configure FIXTURE_KEY.");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      "NOPE-1, which is not a task in TASKS.json",
    );
    const closed = await manualIntegrate("DONE-1: Configure FIXTURE_KEY.");
    expect(closed.code).toBe(1);
    expect(closed.stderr).toContain("DONE-1, which is completed");
    expect((await sessions(fixture))[0]!.status).toBe("active");

    const actions = [
      "CWS-1: On a trusted machine, add CWS_CLIENT_ID, CWS_CLIENT_SECRET, and CWS_REFRESH_TOKEN to the release repository's chrome-web-store GitHub environment.",
      "CWS-2: In the fixture repository's chrome-web-store GitHub environment, configure Actions variables FIXTURE_EXTENSION_ID and FIXTURE_CHANNEL. See docs/release.md for context.",
    ];
    const completed = await runCliOk(fixture, fixture.repo, [
      "integrate",
      "--summary",
      "classified rollout",
      "--rollout",
      "manual",
      "--follow-up",
      actions[0]!,
      "--follow-up",
      actions[1]!,
    ]);
    expect(completed.stdout).toContain(
      "External rollout: Manual action required.",
    );
    expect(completed.stdout).toContain("Required manual actions (2 recorded)");
    for (const action of actions)
      expect(completed.stdout).toContain(`Manual follow-up: ${action}`);
    expect(completed.stdout).not.toContain("No manual follow-up required.");
    const [session] = await sessions(fixture);
    expect(session.rolloutDisposition).toBe("manual");
    expect(session.rolloutFollowUps).toEqual(actions);
    const status = await runCliOk(fixture, fixture.repo, [
      "status",
      "--session",
      session.id,
    ]);
    for (const action of actions)
      expect(status.stdout).toContain(`Manual follow-up: ${action}`);
  });

  it("records begin metadata, cleanly merges the exact commit, and leaves the source untouched", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "feature-clean");
    const begin = await runCli(fixture, worktree, [
      "begin",
      "--summary",
      "clean task",
    ]);
    expect(begin.code, begin.stderr).toBe(0);
    const active = (await sessions(fixture))[0]!;
    expect(active.status).toBe("active");
    expect(active.worktreePath).toBe(worktree);
    expect(active.startCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(active.integrationCommitAtStart).toBeNull();

    await writeFile(join(worktree, "clean.txt"), "source change\n");
    git(worktree, "add", "clean.txt");
    git(worktree, "commit", "-m", "clean source commit");
    const sourceHead = git(worktree, "rev-parse", "HEAD");
    const sourceStatus = git(worktree, "status", "--porcelain=v1");
    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "clean complete",
    ]);
    expect(result.code, result.stderr).toBe(0);

    const complete = (await sessions(fixture))[0]!;
    expect(complete.status).toBe("succeeded");
    expect(complete.readyCommit).toBe(sourceHead);
    expect(complete.integratedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(complete.targetBranch).toBe("main");
    expect(complete.promotedCommit).toBe(complete.integratedCommit);
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      complete.integratedCommit,
    );
    expect(
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        sourceHead,
        "sesh-integrator/integration",
      ),
    ).toBe("");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(sourceHead);
    expect(git(worktree, "status", "--porcelain=v1")).toBe(sourceStatus);
    expect(await readFile(join(worktree, "clean.txt"), "utf8")).toBe(
      "source change\n",
    );
  });

  it("selects a targeted validation tier and directly integrates validated documentation changes", async () => {
    const fixture = await createFixture();
    const marker = join(fixture.root, "docs-validation-ran");
    await updateConfig(fixture, (config) => {
      config.repositories[0].validationTiers = [
        {
          name: "docs",
          paths: ["**/*.md"],
          sourceValidationCommands: [
            [
              process.execPath,
              "-e",
              `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok\\n")`,
            ],
          ],
          integrationValidationCommands: [],
          bypassIntegrationWorktree: true,
        },
      ];
    });
    const worktree = await addWorktree(fixture, "docs-fast-path");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "document behavior",
    ]);
    const readyCommit = commitFile(
      worktree,
      "README.md",
      "documentation\n",
      "document behavior",
    );

    const validation = await runCli(fixture, worktree, ["validate"]);
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stdout).toContain("Validation tier: docs");
    expect(await readFile(marker, "utf8")).toBe("ok\n");

    const integration = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "documented behavior",
    ]);
    expect(integration.code, integration.stderr).toBe(0);
    expect(integration.stdout).toContain("Promoted");
    expect(integration.stdout).toContain("directly");
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      readyCommit,
    );
    expect(git(fixture.repo, "rev-parse", "main")).toBe(readyCommit);
    expect(await readdir(join(fixture.runtime, "worktrees"))).toEqual([]);
    const complete = (await sessions(fixture))[0]!;
    expect(complete.validationTier).toBe("docs");
    expect(complete.changedPaths).toEqual(["README.md"]);
    expect(complete.status).toBe("succeeded");
  });

  it("reuses exact-tree validation and records phased performance", async () => {
    const fixture = await createFixture();
    const marker = join(fixture.root, "validation-count");
    const command = [
      process.execPath,
      "-e",
      `require("fs").appendFileSync(${JSON.stringify(marker)}, "run\\n")`,
    ];
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [command];
      config.repositories[0].integrationValidationCommands = [command];
    });
    const worktree = await addWorktree(fixture, "validation-cache");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "cache validation",
    ]);
    commitFile(worktree, "cached.txt", "cached\n", "cache validation");
    await runCliOk(fixture, worktree, ["validate"]);
    const integration = await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "cached validation complete",
    ]);

    expect(integration.stdout).toContain("Using cached validation:");
    expect(await readFile(marker, "utf8")).toBe("run\n");
    const session = (await sessions(fixture))[0]!;
    expect(session.sourceValidatedTree).toMatch(/^[0-9a-f]{40}$/);
    expect(session.validationCacheEntries).toHaveLength(1);
    expect(
      await readdir(join(fixture.runtime, "indexes", "worktrees")),
    ).toHaveLength(1);
    expect(
      await readdir(
        join(fixture.runtime, "indexes", "repositories", session.repositoryId),
      ),
    ).toEqual([`${session.id}.json`]);
    const performance = JSON.parse(
      await readFile(
        join(fixture.runtime, "performance", `${session.id}.json`),
        "utf8",
      ),
    );
    expect(performance.runs.map((run: any) => run.command)).toEqual([
      "begin",
      "validate",
      "integrate",
    ]);
    expect(performance.runs.every((run: any) => run.subprocessCount > 0)).toBe(
      true,
    );
    expect(
      performance.runs.find((run: any) => run.command === "integrate").metrics
        .integrationValidationCacheHits,
    ).toBe(1);
  });

  it("runs explicitly grouped validation commands in parallel", async () => {
    const fixture = await createFixture();
    const marker = join(fixture.root, "parallel-validation-events.log");
    const parallelCommand = (label: string) => [
      process.execPath,
      "-e",
      `const fs=require("fs");const p=${JSON.stringify(marker)};fs.appendFileSync(p,${JSON.stringify(`${label}-start\n`)});setTimeout(()=>fs.appendFileSync(p,${JSON.stringify(`${label}-end\n`)}),150)`,
    ];
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [
        { parallel: [parallelCommand("a"), parallelCommand("b")] },
      ];
    });
    const worktree = await addWorktree(fixture, "parallel-validation");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "parallel validation",
    ]);
    commitFile(worktree, "parallel.txt", "parallel\n", "parallel validation");
    await runCliOk(fixture, worktree, ["validate"]);

    const events = (await readFile(marker, "utf8")).trim().split("\n");
    expect(new Set(events.slice(0, 2))).toEqual(
      new Set(["a-start", "b-start"]),
    );
  });

  it("promotes to an explicit per-repository target without moving the default branch", async () => {
    const fixture = await createFixture();
    const originalMain = git(fixture.repo, "rev-parse", "main");
    git(fixture.repo, "branch", "release", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "release";
    });
    const worktree = await addWorktree(fixture, "target-override");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "release-only task",
    ]);
    commitFile(worktree, "release.txt", "release\n", "release task");

    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "release target complete",
    ]);

    const completed = (await sessions(fixture))[0]!;
    expect(completed.targetBranch).toBe("release");
    expect(git(fixture.repo, "rev-parse", "release")).toBe(
      completed.integratedCommit,
    );
    expect(git(fixture.repo, "rev-parse", "main")).toBe(originalMain);
  });

  it("supports explicitly choosing the staging branch as the final target", async () => {
    const fixture = await createFixture();
    const originalMain = git(fixture.repo, "rev-parse", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "sesh-integrator/integration";
    });
    const worktree = await addWorktree(fixture, "combined-staging-target");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "explicit combined target",
    ]);
    commitFile(worktree, "combined.txt", "combined\n", "combined source");

    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "combined target complete",
    ]);

    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(completed.targetBranch).toBe("sesh-integrator/integration");
    expect(completed.promotedCommit).toBe(completed.integratedCommit);
    expect(git(fixture.repo, "rev-parse", "main")).toBe(originalMain);
  });

  it("atomically promotes when the target is not checked out", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "unheld-target");
    git(fixture.repo, "switch", "--detach");
    await runCliOk(fixture, worktree, ["begin", "--summary", "unheld target"]);
    commitFile(worktree, "unheld.txt", "safe\n", "unheld target commit");

    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "unheld target complete",
    ]);

    const completed = (await sessions(fixture))[0]!;
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      completed.integratedCommit,
    );
    expect(git(fixture.repo, "branch", "--show-current")).toBe("");
  });

  it("uses full validation and the integration worktree for non-tiered changes", async () => {
    const fixture = await createFixture();
    const marker = join(fixture.root, "full-validation-ran");
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [
        [
          process.execPath,
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok\\n")`,
        ],
      ];
      config.repositories[0].validationTiers = [
        {
          name: "docs",
          paths: ["**/*.md"],
          sourceValidationCommands: [],
          integrationValidationCommands: [],
          bypassIntegrationWorktree: true,
        },
      ];
    });
    const worktree = await addWorktree(fixture, "full-validation");
    await runCliOk(fixture, worktree, ["begin", "--summary", "change source"]);
    commitFile(worktree, "source.ts", "export {};\n", "change source");

    const validation = await runCli(fixture, worktree, ["validate"]);
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stdout).toContain("Validation tier: full");
    expect(await readFile(marker, "utf8")).toBe("ok\n");
    const integration = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "changed source",
    ]);
    expect(integration.code, integration.stderr).toBe(0);
    expect(integration.stdout).not.toContain("directly");
    expect(await readdir(join(fixture.runtime, "worktrees"))).toHaveLength(1);
  });

  it("does not classify a source-to-documentation rename as trivial", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, "source.ts"), "export {};\n");
    git(fixture.repo, "add", "source.ts");
    git(fixture.repo, "commit", "-m", "add source");
    const marker = join(fixture.root, "rename-full-validation-ran");
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [
        [
          process.execPath,
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok\\n")`,
        ],
      ];
      config.repositories[0].validationTiers = [
        {
          name: "docs",
          paths: ["**/*.md"],
          sourceValidationCommands: [],
          integrationValidationCommands: [],
          bypassIntegrationWorktree: true,
        },
      ];
    });
    const worktree = await addWorktree(fixture, "rename-validation");
    await runCliOk(fixture, worktree, ["begin", "--summary", "rename source"]);
    git(worktree, "mv", "source.ts", "source.md");
    git(worktree, "commit", "-m", "rename source to docs");

    const validation = await runCli(fixture, worktree, ["validate"]);
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stdout).toContain("Validation tier: full");
    expect(await readFile(marker, "utf8")).toBe("ok\n");
  });

  it("removes only its clean integration worktree before a divergent direct integration", async () => {
    const fixture = await createFixture();
    const first = await addWorktree(fixture, "normal-first");
    await runCliOk(fixture, first, ["begin", "--summary", "normal first"]);
    const firstCommit = commitFile(first, "code.ts", "one\n", "normal first");
    await runCliOk(fixture, first, [
      "integrate",
      "--summary",
      "normal first complete",
    ]);
    expect(await readdir(join(fixture.runtime, "worktrees"))).toHaveLength(1);

    await updateConfig(fixture, (config) => {
      config.repositories[0].validationTiers = [
        {
          name: "docs",
          paths: ["**/*.md"],
          sourceValidationCommands: [],
          integrationValidationCommands: [],
          bypassIntegrationWorktree: true,
        },
      ];
    });
    const docs = await addWorktree(fixture, "docs-after-normal");
    await runCliOk(fixture, docs, ["begin", "--summary", "docs second"]);
    const docsCommit = commitFile(docs, "GUIDE.md", "guide\n", "docs second");
    await runCliOk(fixture, docs, ["validate"]);
    const result = await runCli(fixture, docs, [
      "integrate",
      "--summary",
      "docs second complete",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("directly");
    expect(await readdir(join(fixture.runtime, "worktrees"))).toEqual([]);
    expect(
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        firstCommit,
        "sesh-integrator/integration",
      ),
    ).toBe("");
    expect(
      git(
        fixture.repo,
        "merge-base",
        "--is-ancestor",
        docsCommit,
        "sesh-integrator/integration",
      ),
    ).toBe("");
  });
});
