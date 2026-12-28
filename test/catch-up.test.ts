// @slow-test (see docs/development.md, "Test tiers")
// @covers src/catch-up.ts src/session-base.ts
// BYT-277: a running session catches up with a moved target: it learns which
// new commits arrived and where they meet its own changes, merges them (now on
// overlap, else before final validation), and final validation still runs in
// full on the merged code.
import { readFile, rm, writeFile } from "node:fs/promises";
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
  type Fixture,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";

/** Source validation that counts its runs and records the tree it saw. */
async function countingValidation(fixture: Fixture): Promise<string> {
  const counter = join(fixture.root, "validations");
  await updateConfig(fixture, (config) => {
    config.repositories[0].sourceValidationCommands = [
      [
        process.execPath,
        "-e",
        `const fs=require('fs');const c=${JSON.stringify(counter)};fs.appendFileSync(c,require('child_process').execFileSync('git',['rev-parse','HEAD^{tree}'],{encoding:'utf8'}));`,
      ],
    ];
  });
  return counter;
}

async function catchUp(fixture: Fixture, worktree: string, ...args: string[]) {
  const result = await runCli(fixture, worktree, [
    "catch-up",
    ...args,
    "--json",
  ]);
  return { ...result, doc: JSON.parse(result.stdout) };
}

async function begin(fixture: Fixture, name: string): Promise<string> {
  const worktree = await addWorktree(fixture, name);
  await runCliOk(fixture, worktree, ["begin", "--summary", name]);
  return worktree;
}

describe.sequential("seshx catch-up", () => {
  it("reports an unmoved target and does nothing", async () => {
    const fixture = await createFixture();
    const worktree = await begin(fixture, "still");
    commitFile(worktree, "task.txt", "task\n", "task");

    const checked = await catchUp(fixture, worktree, "--check");
    expect(checked.code, checked.stderr).toBe(0);
    expect(checked.doc).toMatchObject({
      schema: "sesh-integrator/catch-up@1",
      result: "checked",
      moved: false,
      recommendation: "none",
      sessionFiles: ["task.txt"],
    });
    const merged = await catchUp(fixture, worktree);
    expect(merged.doc.result).toBe("up-to-date");
    expect((await sessions(fixture))[0]!.targetCatchUps).toBeUndefined();
  });

  it("without overlap: merges before final validation, which runs in full on the merged code", async () => {
    const fixture = await createFixture();
    const counter = await countingValidation(fixture);
    const worktree = await begin(fixture, "apart");
    const start = git(worktree, "rev-parse", "HEAD");
    commitFile(worktree, "task.txt", "task\n", "task");
    await runCliOk(fixture, worktree, ["validate"]);
    commitFile(fixture.repo, "other.txt", "other\n", "another ticket landed");
    const moved = git(fixture.repo, "rev-parse", "main");
    // Uncommitted work counts as the session's too.
    await writeFile(join(worktree, "draft.txt"), "draft\n");

    const checked = await catchUp(fixture, worktree, "--check");
    expect(checked.doc).toMatchObject({
      moved: true,
      base: start,
      targetBranch: "main",
      targetCommit: moved,
      commitCount: 1,
      commits: [{ sha: moved, subject: "another ticket landed" }],
      targetFiles: ["other.txt"],
      sessionFiles: ["draft.txt", "task.txt"],
      overlap: [],
      recommendation: "merge-before-validation",
    });
    // Uncommitted tracked work must be committed first; untracked is fine.
    await writeFile(join(worktree, "task.txt"), "task edited\n");
    const dirty = await catchUp(fixture, worktree);
    expect(dirty.code).toBe(1);
    expect(dirty.stderr).toContain("has uncommitted changes");
    git(worktree, "checkout", "--", "task.txt");

    const merged = await catchUp(fixture, worktree);
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.doc).toMatchObject({
      result: "merged",
      overlap: [],
      commitCount: 1,
    });
    const head = git(worktree, "rev-parse", "HEAD");
    expect(merged.doc.mergeCommit).toBe(head);
    expect(git(worktree, "rev-parse", "HEAD^2")).toBe(moved);
    const session = (await sessions(fixture))[0]!;
    expect(session.targetCatchUps).toMatchObject([
      {
        targetBranch: "main",
        targetCommit: moved,
        previousBase: start,
        overlap: [],
        conflictedFiles: [],
        mergeCommit: head,
      },
    ]);
    const status = JSON.parse(
      (
        await runCliOk(fixture, worktree, [
          "status",
          "--session",
          session.id,
          "--json",
        ])
      ).stdout,
    );
    expect(status.session.baseCommit).toBe(moved);
    expect(status.session.startCommit).toBe(start);

    // Validation runs again in full on the merged tree, and counts only the
    // session's own changes.
    await rm(join(worktree, "draft.txt"));
    await runCliOk(fixture, worktree, ["validate"]);
    const runs = (await readFile(counter, "utf8")).trim().split("\n");
    expect(runs).toHaveLength(2);
    expect(runs[1]).toBe(git(worktree, "rev-parse", "HEAD^{tree}"));
    expect((await sessions(fixture))[0]!.changedPaths).toEqual(["task.txt"]);

    await runCliOk(fixture, worktree, ["integrate", "--summary", "apart"]);
    const done = (await sessions(fixture))[0]!;
    expect(done.status).toBe("succeeded");
    git(fixture.repo, "merge-base", "--is-ancestor", head, "main");
  });

  it("with overlap: recommends merging now, and a clean merge needs no agent", async () => {
    const fixture = await createFixture(LINES);
    const worktree = await begin(fixture, "near");
    commitFile(worktree, "shared.txt", LINES.replace("one", "ONE"), "task");
    commitFile(
      fixture.repo,
      "shared.txt",
      LINES.replace("six", "SIX"),
      "landed",
    );

    const checked = await catchUp(fixture, worktree, "--check");
    expect(checked.doc).toMatchObject({
      moved: true,
      overlap: ["shared.txt"],
      recommendation: "merge-now",
    });
    const merged = await catchUp(fixture, worktree);
    expect(merged.doc).toMatchObject({
      result: "merged",
      overlap: ["shared.txt"],
      conflictedFiles: [],
    });
    expect(await readFile(join(worktree, "shared.txt"), "utf8")).toBe(
      LINES.replace("one", "ONE").replace("six", "SIX"),
    );
    expect((await sessions(fixture))[0]!.targetCatchUps[0].overlap).toEqual([
      "shared.txt",
    ]);
  });

  it("stops a conflicting merge for the agent, blocks the lifecycle until it is continued, then validates and integrates", async () => {
    const fixture = await createFixture(LINES);
    const counter = await countingValidation(fixture);
    const worktree = await begin(fixture, "clash");
    commitFile(worktree, "shared.txt", LINES.replace("three", "mine"), "task");
    commitFile(
      fixture.repo,
      "shared.txt",
      LINES.replace("three", "theirs"),
      "landed",
    );
    const moved = git(fixture.repo, "rev-parse", "main");

    const conflicted = await catchUp(fixture, worktree);
    expect(conflicted.code, conflicted.stderr).toBe(0);
    expect(conflicted.doc).toMatchObject({
      result: "conflicted",
      conflictedFiles: ["shared.txt"],
      overlap: ["shared.txt"],
      pending: { targetCommit: moved, conflictedFiles: ["shared.txt"] },
    });
    expect(await readFile(join(worktree, "shared.txt"), "utf8")).toContain(
      "<<<<<<<",
    );

    // Nothing else proceeds while the merge is unfinished.
    for (const args of [
      ["validate"],
      ["commit", "--message", "x"],
      ["integrate", "--summary", "x"],
    ]) {
      const refused = await runCli(fixture, worktree, args);
      expect(refused.code, args.join(" ")).toBe(1);
      expect(refused.stderr).toContain("unfinished catch-up merge");
    }
    const again = await catchUp(fixture, worktree);
    expect(again.code).toBe(1);

    // Staged with markers left in: refused.
    git(worktree, "add", "shared.txt");
    const marked = await catchUp(fixture, worktree, "--continue");
    expect(marked.code).toBe(1);
    expect(marked.stderr).toContain("Conflict markers remain in shared.txt");

    await writeFile(
      join(worktree, "shared.txt"),
      LINES.replace("three", "mine and theirs"),
    );
    git(worktree, "add", "shared.txt");
    const continued = await catchUp(fixture, worktree, "--continue");
    expect(continued.code, continued.stderr).toBe(0);
    expect(continued.doc).toMatchObject({
      result: "continued",
      conflictedFiles: ["shared.txt"],
      pending: null,
      moved: false,
    });
    expect(git(worktree, "rev-parse", "HEAD^2")).toBe(moved);
    const session = (await sessions(fixture))[0]!;
    expect(session.pendingTargetCatchUp).toBeUndefined();
    expect(session.targetCatchUps[0]).toMatchObject({
      targetCommit: moved,
      conflictedFiles: ["shared.txt"],
    });

    await runCliOk(fixture, worktree, ["validate"]);
    expect((await readFile(counter, "utf8")).trim().split("\n")).toEqual([
      git(worktree, "rev-parse", "HEAD^{tree}"),
    ]);
    await runCliOk(fixture, worktree, ["integrate", "--summary", "clash"]);
    expect((await sessions(fixture))[0]!.status).toBe("succeeded");
    expect(await readFile(join(fixture.repo, "shared.txt"), "utf8")).toBe(
      LINES.replace("three", "mine and theirs"),
    );
  });

  it("drops a conflicting merge with --abort, restoring the session's own commit", async () => {
    const fixture = await createFixture(LINES);
    const worktree = await begin(fixture, "drop");
    const ready = commitFile(
      worktree,
      "shared.txt",
      LINES.replace("two", "mine"),
      "task",
    );
    commitFile(
      fixture.repo,
      "shared.txt",
      LINES.replace("two", "theirs"),
      "landed",
    );

    expect((await catchUp(fixture, worktree)).doc.result).toBe("conflicted");
    const aborted = await catchUp(fixture, worktree, "--abort");
    expect(aborted.code, aborted.stderr).toBe(0);
    expect(aborted.doc).toMatchObject({
      result: "aborted",
      pending: null,
      recommendation: "merge-now",
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(ready);
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect((await sessions(fixture))[0]!.pendingTargetCatchUp).toBeUndefined();
  });
});
