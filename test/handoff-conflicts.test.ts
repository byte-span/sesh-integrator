// @slow-test (see docs/development.md, "Test tiers")
// @covers src/agent.ts src/incident.ts
// Preserved merge conflicts: resolution per harness, resume and later sessions.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { harnesses } from "../src/harness.js";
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

const it = testParts(4);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it.each(harnesses)(
    "lets %s resolve a preserved conflict and resume",
    async (harness) => {
      const fixture = await createFixture("base\n");
      if (harness !== "codex") {
        await updateConfig(fixture, (config) => {
          config.conflictResolutionMode = "current-session";
          config.codexCommand = join(fixture.root, "must-not-launch-codex");
          config.harnessCommands = {
            [harness]: join(fixture.root, "missing-agent"),
          };
        });
      }
      const instructionFile =
        harness === "claude"
          ? "CLAUDE.md"
          : harness === "antigravity"
            ? "GEMINI.md"
            : "AGENTS.md";
      commitFile(
        fixture.repo,
        instructionFile,
        "Keep compatible behavior.\n",
        "project instructions",
      );
      const first = await addWorktree(fixture, "conflict-first");
      const second = await addWorktree(fixture, "conflict-unresolved");
      await runCliOk(fixture, first, [
        "begin",
        "--harness",
        harness,
        "--summary",
        "first",
      ]);
      await runCliOk(fixture, second, [
        "begin",
        "--harness",
        harness,
        "--summary",
        "second",
      ]);
      commitFile(first, "shared.txt", "first\n", "first");
      commitFile(second, "shared.txt", "second\n", "second");
      await runCliOk(fixture, first, ["integrate", "--summary", "first done"]);
      const result = await runCli(
        fixture,
        second,
        ["integrate", "--summary", "second unresolved"],
        {
          PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK:
            harness === "codex" ? "1" : "0",
        },
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        "Merge conflict requires resolution by the current agent session",
      );
      expect(result.stderr).toContain("seshx resume");
      const failed = (await sessions(fixture)).find(
        (session) => session.worktreePath === second,
      )!;
      expect(failed.harness).toBe(harness);
      expect(await readFile(failed.conflictPromptPath, "utf8")).toContain(
        "Keep compatible behavior.",
      );
      if (harness !== "codex") {
        const incident = JSON.parse(
          await readFile(
            join(
              fixture.runtime,
              "incidents",
              `${failed.latestIncidentId}.json`,
            ),
            "utf8",
          ),
        );
        expect(incident.investigationError).toContain(
          harness === "antigravity"
            ? "does not enforce read-only"
            : "missing-agent",
        );
        expect(
          await exists(join(fixture.runtime, "codex-home", "auth.json")),
        ).toBe(false);
      }
      expect(failed.status).toBe("needs_review");
      expect(failed.awaitingConflictResolution).toBe(true);
      expect(failed.conflictPromptPath).toBeTruthy();
      const integrationPath = join(
        fixture.runtime,
        "worktrees",
        failed.repositoryId,
      );
      expect(
        git(integrationPath, "diff", "--name-only", "--diff-filter=U"),
      ).toBe("shared.txt");
      expect(git(second, "status", "--porcelain=v1")).toBe("");

      const prematureResume = await runCli(fixture, second, ["resume"]);
      expect(prematureResume.code).toBe(1);
      expect(prematureResume.stderr).toContain(
        "Resolve and stage all conflicts before resume",
      );

      const reconstructedPath = (await sessions(fixture)).find(
        (session) => session.worktreePath === second,
      )!.integrationWorktreePath;
      await writeFile(join(reconstructedPath, "shared.txt"), "first\nsecond\n");
      git(reconstructedPath, "add", "shared.txt");
      const resumed = await runCli(fixture, second, ["resume"]);
      expect(resumed.code, resumed.stderr).toBe(0);
      const completed = (await sessions(fixture)).find(
        (session) => session.worktreePath === second,
      )!;
      expect(completed.status).toBe("succeeded");
      expect(completed.awaitingConflictResolution).toBe(false);
      expect(
        await readFile(
          join(completed.integrationWorktreePath, "shared.txt"),
          "utf8",
        ),
      ).toBe("first\nsecond\n");
    },
  );

  it("lets a later session integrate while another session preserves conflicts", async () => {
    const fixture = await createFixture("base\n");
    const first = await addWorktree(fixture, "blocking-first");
    const conflicted = await addWorktree(fixture, "blocking-conflict");
    const later = await addWorktree(fixture, "blocking-later");
    await runCliOk(fixture, first, ["begin", "--summary", "first"]);
    await runCliOk(fixture, conflicted, ["begin", "--summary", "conflict"]);
    await runCliOk(fixture, later, ["begin", "--summary", "later"]);
    commitFile(first, "shared.txt", "first\n", "first");
    commitFile(conflicted, "shared.txt", "conflicted\n", "conflicted");
    commitFile(later, "later.txt", "later\n", "later");
    await runCliOk(fixture, first, ["integrate", "--summary", "first done"]);
    const blocked = await runCli(fixture, conflicted, [
      "integrate",
      "--summary",
      "conflict pending",
    ]);
    expect(blocked.code).toBe(1);

    const completed = await runCli(fixture, later, [
      "integrate",
      "--summary",
      "later done",
    ]);

    expect(completed.code, completed.stderr).toBe(0);
    expect(completed.stdout).toContain("using isolated worktree");
    expect(git(fixture.repo, "show", "main:later.txt")).toBe("later");
    const pending = (await sessions(fixture)).find(
      (session) => session.worktreePath === conflicted,
    )!;
    expect(pending.status).toBe("needs_review");
    expect(pending.awaitingConflictResolution).toBe(true);
  });

  it("reconstructs resumable state from an orphaned preserved merge", async () => {
    const fixture = await createFixture("base\n");
    const first = await addWorktree(fixture, "orphan-first");
    const second = await addWorktree(fixture, "orphan-second");
    await runCliOk(fixture, first, ["begin", "--summary", "first"]);
    await runCliOk(fixture, second, ["begin", "--summary", "second"]);
    commitFile(first, "shared.txt", "first\n", "first");
    commitFile(second, "shared.txt", "second\n", "second");
    await runCliOk(fixture, first, ["integrate", "--summary", "first done"]);
    await runCli(fixture, second, ["integrate", "--summary", "second done"]);

    const sessionDirectory = join(fixture.runtime, "sessions");
    const sessionFiles = await readdir(sessionDirectory);
    const records = await Promise.all(
      sessionFiles.map(async (name) => ({
        name,
        value: JSON.parse(await readFile(join(sessionDirectory, name), "utf8")),
      })),
    );
    const record = records.find(({ value }) => value.worktreePath === second)!;
    record.value.status = "ready";
    delete record.value.awaitingConflictResolution;
    delete record.value.conflictIntegrationHead;
    await writeFile(
      join(sessionDirectory, record.name),
      `${JSON.stringify(record.value, null, 2)}\n`,
    );
    const integrationPath = join(
      fixture.runtime,
      "worktrees",
      record.value.repositoryId,
    );
    await writeFile(join(integrationPath, "shared.txt"), "first\nsecond\n");
    git(integrationPath, "add", "shared.txt");

    const resumed = await runCli(fixture, second, ["resume"]);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stderr).toContain("Recovered resumable merge state");
    expect(
      (await sessions(fixture)).find(
        ({ worktreePath }) => worktreePath === second,
      )?.status,
    ).toBe("succeeded");
  });

  it("resumes a resolved conflict whose merge deletes files present on staging", async () => {
    const fixture = await createFixture("base\n");
    await mkdir(join(fixture.repo, "src", "sink"), { recursive: true });
    await writeFile(join(fixture.repo, "src", "sink", "sink.ts"), "sink\n");
    await writeFile(join(fixture.repo, "doomed.txt"), "doomed\n");
    git(fixture.repo, "add", "src/sink/sink.ts", "doomed.txt");
    git(fixture.repo, "commit", "-m", "add files the task deletes");
    const first = await addWorktree(fixture, "delete-first");
    const second = await addWorktree(fixture, "delete-second");
    await runCliOk(fixture, first, ["begin", "--summary", "first"]);
    await runCliOk(fixture, second, ["begin", "--summary", "delete"]);
    commitFile(first, "shared.txt", "first\n", "first");
    git(second, "rm", "-q", "src/sink/sink.ts", "doomed.txt");
    commitFile(second, "shared.txt", "second\n", "delete and change");
    await runCliOk(fixture, first, ["integrate", "--summary", "first done"]);
    const conflicted = await runCli(fixture, second, [
      "integrate",
      "--summary",
      "delete done",
    ]);
    expect(conflicted.code).toBe(1);
    const pending = (await sessions(fixture)).find(
      (session) => session.worktreePath === second,
    )!;
    expect(pending.awaitingConflictResolution).toBe(true);
    const integration = pending.integrationWorktreePath;
    expect(git(integration, "diff", "--name-only", "--diff-filter=U")).toBe(
      "shared.txt",
    );
    await writeFile(join(integration, "shared.txt"), "first\nsecond\n");
    git(integration, "add", "shared.txt");

    const resumed = await runCli(fixture, second, ["resume"]);

    expect(resumed.code, resumed.stderr).toBe(0);
    const record = (await sessions(fixture)).find(
      (session) => session.worktreePath === second,
    )!;
    expect(record.status).toBe("succeeded");
    expect(git(fixture.repo, "show", "main:shared.txt")).toBe("first\nsecond");
    expect(git(fixture.repo, "ls-tree", "-r", "--name-only", "main")).toBe(
      "shared.txt",
    );
    expect(await exists(join(fixture.repo, "doomed.txt"))).toBe(false);
    expect(await exists(join(fixture.repo, "src", "sink", "sink.ts"))).toBe(
      false,
    );
  });
});
