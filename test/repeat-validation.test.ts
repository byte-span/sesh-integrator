// @slow-test
// @covers src/repeat-validation.ts src/handoff.ts src/process.ts src/queued-process.ts
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addWorktree,
  commitFile,
  createFixture,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  sessions,
  updateConfig,
  type Fixture,
} from "./handoff-fixture.js";

afterEach(removeTemporaryRoots);

/** A check that logs each run and passes once `fixed` exists. */
async function failingCheck(fixture: Fixture) {
  const log = join(fixture.root, "runs.log");
  const fixed = join(fixture.root, "fixed");
  const command = [
    process.execPath,
    "-e",
    `const fs=require("fs");fs.appendFileSync(${JSON.stringify(log)},"run\\n");process.exit(fs.existsSync(${JSON.stringify(fixed)})?0:7)`,
  ];
  const runs = async () =>
    existsSync(log)
      ? (await readFile(log, "utf8")).trim().split("\n").length
      : 0;
  return { command, fixed, runs };
}

const REFUSED = "Validation already failed on this exact code; nothing changed";

describe("repeating a failed validation", () => {
  it("replays BYT-379: 13 validations of the same code run the checks once", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "same-code");
    await runCliOk(fixture, worktree, ["begin", "--summary", "same code"]);
    commitFile(worktree, "task.txt", "one\n", "task");
    const check = await failingCheck(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [check.command];
      config.repositories[0].integrationValidationCommands = [check.command];
    });

    const first = await runCli(fixture, worktree, ["validate"]);
    expect(first.code).toBe(1);
    expect(first.stderr).not.toContain(REFUSED);
    for (let attempt = 2; attempt <= 13; attempt += 1) {
      const again = await runCli(fixture, worktree, ["validate"]);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain(REFUSED);
      expect(again.stderr).toContain("Change the code and commit it first");
    }
    expect(await check.runs()).toBe(1);

    // Integrating the same tree is the same validation; the session stays editable.
    const integrate = ["integrate", "--summary", "same code"];
    expect((await runCli(fixture, worktree, integrate)).stderr).toContain(
      REFUSED,
    );
    expect((await sessions(fixture))[0]!.status).toBe("active");
    expect(await check.runs()).toBe(1);

    // A new commit is new code.
    commitFile(worktree, "task.txt", "two\n", "change");
    expect(
      (await runCli(fixture, worktree, ["validate"])).stderr,
    ).not.toContain(REFUSED);
    expect(await check.runs()).toBe(2);

    // --retry runs it once more, and only once.
    const retry = ["validate", "--retry", "the owner asked for a retry"];
    expect((await runCli(fixture, worktree, retry)).code).toBe(1);
    expect(await check.runs()).toBe(3);
    expect((await runCli(fixture, worktree, ["validate"])).stderr).toContain(
      REFUSED,
    );
    expect(await check.runs()).toBe(3);

    await writeFile(check.fixed, "");
    await runCliOk(fixture, worktree, retry);
    // The pass cleared this code's failure, so validating it needs no --retry.
    await runCliOk(fixture, worktree, ["validate"]);
  }, 120_000);

  it("keeps a failed integration resumable without running it again", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "same-merge");
    await runCliOk(fixture, worktree, ["begin", "--summary", "same merge"]);
    commitFile(worktree, "task.txt", "one\n", "task");
    const check = await failingCheck(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [check.command];
    });
    expect(
      (await runCli(fixture, worktree, ["integrate", "--summary", "done"]))
        .code,
    ).toBe(1);

    const refused = await runCli(fixture, worktree, ["resume"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(REFUSED);
    expect((await sessions(fixture))[0]!.status).toBe("validation_pending");
    expect(await check.runs()).toBe(1);

    await writeFile(check.fixed, "");
    await runCliOk(fixture, worktree, ["resume", "--retry", "service fixed"]);
    expect((await sessions(fixture))[0]!.status).toBe("succeeded");
  }, 60_000);

  it("does not count a killed command as a failure of the code", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "killed");
    await runCliOk(fixture, worktree, ["begin", "--summary", "killed"]);
    commitFile(worktree, "task.txt", "one\n", "task");
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [
        // 143 is what a shell reports for a child stopped by SIGTERM.
        [process.execPath, "-e", "process.exit(143)"],
      ];
    });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await runCli(fixture, worktree, ["validate"]);
      expect(result.code).toBe(1);
      expect(result.stderr).not.toContain(REFUSED);
    }
  }, 60_000);
});
