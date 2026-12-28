// @slow-test (see docs/development.md, "Test tiers")
// @covers src/promotion.ts src/recovery.ts
// BYT-222: integrate builds on the freshly synced target and re-integrates,
// within a bound, when the target moves before promotion.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { prependPath, realGitPath, writeNodeProgram } from "./fake-program.js";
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
  type Fixture,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

/** Validation that commits to the checked-out target `main` on every run. */
function movingValidation(fixture: Fixture, counter: string): string[] {
  return [
    process.execPath,
    "-e",
    `const fs=require('fs'),cp=require('child_process');const c=${JSON.stringify(counter)},repo=${JSON.stringify(fixture.repo)};const n=fs.existsSync(c)?Number(fs.readFileSync(c,'utf8'))+1:1;fs.writeFileSync(c,String(n));fs.writeFileSync(repo+'/move'+n+'.txt',String(n));cp.execFileSync('git',['add','.'],{cwd:repo});cp.execFileSync('git',['commit','-m','move'+n],{cwd:repo});`,
  ];
}

describe.sequential("target re-integration", () => {
  it("builds the integration on a target that advanced right after sync", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "race");
    await runCliOk(fixture, worktree, ["begin", "--summary", "race"]);
    const ready = commitFile(worktree, "task.txt", "task\n", "task");
    const original = git(fixture.repo, "rev-parse", "main");
    // Another session's preserved state holds the shared integration worktree,
    // so this integration uses its own detached worktree (as in BYT-218).
    const session = (await sessions(fixture))[0]!;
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
    await writeFile(join(canonical, "shared.txt"), "other session work\n");
    // The target advances after the baseline was captured, while the
    // integration worktree is being created.
    const bin = join(fixture.root, "racing-git");
    await mkdir(bin, { recursive: true });
    const marker = join(fixture.root, "raced");
    await writeNodeProgram(
      join(bin, "git"),
      `const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const real = ${JSON.stringify(realGitPath())};
const args = process.argv.slice(2);
if (args[0] === "worktree" && args[1] === "add" && !fs.existsSync(${JSON.stringify(marker)})) {
  const repo = ${JSON.stringify(fixture.repo)};
  fs.writeFileSync(repo + "/synced.txt", "synced\\n");
  execFileSync(real, ["add", "synced.txt"], { cwd: repo });
  execFileSync(real, ["commit", "-m", "synced from origin"], { cwd: repo });
  fs.writeFileSync(${JSON.stringify(marker)}, execFileSync(real, ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());
}
const result = spawnSync(real, args, { stdio: "inherit", windowsHide: true });
process.exit(result.status == null ? 1 : result.status);
`,
    );

    const result = await runCli(
      fixture,
      worktree,
      ["integrate", "--summary", "race"],
      { PATH: prependPath(bin) },
    );

    expect(result.code, result.stderr).toBe(0);
    const synced = await readFile(marker, "utf8");
    expect(result.stdout).toContain(
      `Target main advanced from ${original} to ${synced} before integration started; integrating onto ${synced}.`,
    );
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(completed.integrationWorktreeDetached).toBe(true);
    // Built on the new tip: no re-integration was needed.
    expect(completed.targetReintegrations).toBeUndefined();
    expect(
      git(fixture.repo, "rev-parse", `${completed.integratedCommit}^1`),
    ).toBe(synced);
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      completed.promotedCommit,
    );
    git(fixture.repo, "merge-base", "--is-ancestor", ready, "main");
    expect(await readFile(join(canonical, "shared.txt"), "utf8")).toBe(
      "other session work\n",
    );
  });

  it.each(["settled", "rewritten-target", "rewritten-staging"])(
    "stops clearly when the target keeps moving past the bound, then resumes (%s)",
    async (mode) => {
      const fixture = await createFixture();
      const worktree = await addWorktree(fixture, "kept-moving");
      await runCliOk(fixture, worktree, ["begin", "--summary", "kept moving"]);
      const ready = commitFile(worktree, "task.txt", "task\n", "task");
      const counter = join(fixture.root, "moves");
      await updateConfig(fixture, (config) => {
        config.repositories[0].integrationValidationCommands = [
          movingValidation(fixture, counter),
        ];
      });

      const moving = await runCli(fixture, worktree, [
        "integrate",
        "--summary",
        "kept moving",
      ]);

      expect(moving.code).toBe(1);
      expect(moving.stderr).toContain(
        "Target main kept moving: " +
          `${(await sessions(fixture))[0]!.id} was re-integrated and revalidated 3 times`,
      );
      // One validation for the integration and one per re-integration.
      expect(await readFile(counter, "utf8")).toBe("4");
      const pending = (await sessions(fixture))[0]!;
      expect(pending.status).toBe("promotion_pending");
      expect(
        pending.targetReintegrations.map((item: any) => item.attempt),
      ).toEqual([1, 2, 3]);
      const moved4 = git(fixture.repo, "rev-parse", "main");
      expect(pending.integratedCommit).not.toBe(moved4);

      const validationLog = join(fixture.root, "settled-validation");
      await updateConfig(fixture, (config) => {
        config.repositories[0].integrationValidationCommands = [
          [
            process.execPath,
            "-e",
            `require('fs').appendFileSync(${JSON.stringify(validationLog)},'validated\\n')`,
          ],
        ];
      });
      if (mode !== "settled") {
        // History rewritten while pending is never re-integrated.
        const branch =
          mode === "rewritten-target" ? "main" : "sesh-integrator/integration";
        git(fixture.repo, "switch", "--detach");
        const replacement = git(
          fixture.repo,
          "commit-tree",
          `${moved4}^{tree}`,
          "-m",
          "replacement history",
        );
        git(fixture.repo, "update-ref", `refs/heads/${branch}`, replacement);
        if (mode === "rewritten-target") {
          const refused = await runCli(fixture, worktree, ["resume"]);
          expect(refused.code).toBe(1);
          expect(refused.stderr).toContain("history was rewritten");
          expect(git(fixture.repo, "rev-parse", branch)).toBe(replacement);
          expect(await exists(validationLog)).toBe(false);
          return;
        }
        // Rewritten staging is never merged in (BYT-314): the session is
        // re-integrated onto the target alone and delivers only its work.
        await runCliOk(fixture, worktree, ["resume"]);
        const completed = (await sessions(fixture))[0]!;
        expect(completed.status).toBe("succeeded");
        expect(git(fixture.repo, "rev-parse", "main")).toBe(
          completed.promotedCommit,
        );
        for (const commit of [ready, moved4])
          git(
            fixture.repo,
            "merge-base",
            "--is-ancestor",
            commit,
            completed.promotedCommit,
          );
        expect(() =>
          git(
            fixture.repo,
            "merge-base",
            "--is-ancestor",
            replacement,
            completed.promotedCommit,
          ),
        ).toThrow();
        return;
      }
      const resumed = await runCliOk(fixture, worktree, ["resume"]);
      expect(resumed.stdout).toContain(
        "Target re-integrations: 3 (target moved before promotion;",
      );
      const completed = (await sessions(fixture))[0]!;
      expect(completed.status).toBe("succeeded");
      for (const commit of [ready, moved4])
        git(
          fixture.repo,
          "merge-base",
          "--is-ancestor",
          commit,
          completed.promotedCommit,
        );
      expect(git(fixture.repo, "rev-parse", "main")).toBe(
        completed.promotedCommit,
      );
    },
  );

  it("stops for review when the re-integration conflicts with the session's changes", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "moving-conflict");
    await runCliOk(fixture, worktree, ["begin", "--summary", "conflict"]);
    commitFile(worktree, "shared.txt", "task\n", "task");
    const marker = join(fixture.root, "moved");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `const fs=require('fs'),cp=require('child_process');const m=${JSON.stringify(marker)},repo=${JSON.stringify(fixture.repo)};if(!fs.existsSync(m)){fs.writeFileSync(m,'moved');fs.writeFileSync(repo+'/shared.txt','target\\n');cp.execFileSync('git',['commit','-am','conflicting target change'],{cwd:repo});}`,
        ],
      ];
    });

    const stopped = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "conflict",
    ]);

    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain(
      "Resolve and stage local target conflicts",
    );
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("needs_review");
    expect(pending.targetReintegrations).toHaveLength(1);
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      pending.targetReintegrations[0].targetCommit,
    );
    await writeFile(
      join(pending.integrationWorktreePath, "shared.txt"),
      "target\ntask\n",
    );
    git(pending.integrationWorktreePath, "add", "shared.txt");
    await runCliOk(fixture, worktree, ["resume"]);
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(await readFile(join(fixture.repo, "shared.txt"), "utf8")).toBe(
      "target\ntask\n",
    );
  });
});
