// @slow-test
// @covers src/reopen.ts src/handoff.ts src/recovery.ts
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

afterEach(removeTemporaryRoots);

/** An integration check that passes once task.txt says "fixed". */
const check = [
  process.execPath,
  "-e",
  'process.exit(require("fs").readFileSync("task.txt","utf8").includes("fixed")?0:7)',
];

describe("reopen", () => {
  it("lets a session whose integration failed take a fix through commit, validate and integrate", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "reopen");
    await runCliOk(fixture, worktree, ["begin", "--summary", "reopen"]);
    commitFile(worktree, "task.txt", "broken\n", "task");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [check];
    });
    const integrate = ["integrate", "--summary", "done"];
    expect((await runCli(fixture, worktree, integrate)).code).toBe(1);
    const failed = (await sessions(fixture))[0]!;
    expect(failed.status).toBe("validation_pending");
    const id = failed.id as string;
    const reopen = (session: string, reason: string, cwd = worktree) =>
      runCli(fixture, cwd, [
        "reopen",
        "--session",
        session,
        "--reason",
        reason,
        "--json",
      ]);

    // A session whose integration did not fail is refused, unchanged.
    const other = await addWorktree(fixture, "other");
    await runCliOk(fixture, other, ["begin", "--summary", "other"]);
    const otherId = (await sessions(fixture)).find((item) => item.id !== id)!
      .id as string;
    const refused = await reopen(otherId, "nothing failed", other);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Nothing was changed");

    const reopened = await reopen(id, "the coding agent fixes the check");
    expect(reopened.code).toBe(0);
    const document = JSON.parse(reopened.stdout);
    expect(document.session).toMatchObject({
      status: "active",
      readyCommit: null,
      validationFailure: null,
      reopenings: [
        {
          previousStatus: "validation_pending",
          readyCommit: failed.readyCommit,
        },
      ],
    });
    const integration = failed.integrationWorktreePath as string;
    if (existsSync(integration))
      expect(() =>
        git(integration, "rev-parse", "-q", "--verify", "MERGE_HEAD"),
      ).toThrow();

    // The fix goes through the normal steps and lands.
    await writeFile(join(worktree, "task.txt"), "fixed\n");
    git(worktree, "add", "task.txt");
    await runCliOk(fixture, worktree, ["commit", "--message", "fix"]);
    await runCliOk(fixture, worktree, ["validate"]);
    await runCliOk(fixture, worktree, integrate);
    const done = (await sessions(fixture)).find((item) => item.id === id)!;
    expect(done.status).toBe("succeeded");
    expect(git(fixture.repo, "show", `${done.promotedCommit}:task.txt`)).toBe(
      "fixed",
    );
    expect(done.reopenings).toHaveLength(1);

    // A finished session is not reopened.
    expect((await reopen(id, "again")).code).toBe(1);
  }, 120_000);
});
