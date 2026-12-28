// @slow-test (see docs/development.md, "Test tiers")
// @covers src/doctor.ts
// Local target recovery: reconciling a moved, dirty or diverged target.
import { readFile, writeFile } from "node:fs/promises";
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

const it = testParts(3);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it.each(["clean", "conflict", "validation", "correction"])(
    "reconciles a committed dirty target through same-session resume (%s)",
    async (mode) => {
      const fixture = await createFixture();
      await writeFile(join(fixture.repo, "old.txt"), "old uncommitted work\n");
      const started = await runCliOk(fixture, fixture.repo, [
        "begin",
        "--create-worktree",
        "--summary",
        "adopt existing work",
      ]);
      expect(started.stdout).toContain("existing dirty work is preserved");
      let session = (await sessions(fixture))[0]!;
      const worktree = session.worktreePath;
      expect(await readFile(join(fixture.repo, "old.txt"), "utf8")).toBe(
        "old uncommitted work\n",
      );
      const ready = commitFile(
        worktree,
        mode === "conflict" ? "shared.txt" : "task.txt",
        "task\n",
        "task",
      );
      if (mode === "conflict")
        await writeFile(join(fixture.repo, "shared.txt"), "old target\n");
      expect(
        (await runCli(fixture, worktree, ["integrate", "--summary", "done"]))
          .code,
      ).toBe(1);
      session = (await sessions(fixture))[0]!;
      expect(session.status).toBe("promotion_pending");
      if (mode === "correction") {
        const rejected = await runCli(fixture, worktree, [
          "resume",
          "--accept-staged-resolution",
        ]);
        expect(rejected.code).toBe(1);
        expect(rejected.stderr).toContain(
          "requires a local target resolution with failed validation",
        );
      }
      const originalResult = session.integratedCommit;
      const preRecoverySession = structuredClone(session);
      const originalManifest = JSON.parse(
        await readFile(
          join(session.recoveryBundle.path, "manifest.json"),
          "utf8",
        ),
      );
      git(fixture.repo, "add", ".");
      git(fixture.repo, "commit", "-m", "settle old work");
      const oldWork = git(fixture.repo, "rev-parse", "HEAD");
      const marker = join(fixture.root, "validation-count");
      const gate = join(fixture.root, "validation-gate");
      const post = join(fixture.root, "post-count");
      await updateConfig(fixture, (c) => {
        c.repositories[0].integrationValidationCommands = [
          [
            process.execPath,
            "-e",
            `const fs=require('fs');fs.appendFileSync(${JSON.stringify(marker)},'validated\\n');if(${mode === "validation" || mode === "correction"}&&!fs.existsSync(${JSON.stringify(gate)}))process.exit(1)`,
          ],
        ];
        c.repositories[0].postIntegrationCommands = [
          [
            process.execPath,
            "-e",
            `require('fs').appendFileSync(${JSON.stringify(post)},'post\\n')`,
          ],
        ];
      });
      const resumed = await runCli(fixture, worktree, ["resume"]);
      if (mode !== "clean") {
        expect(resumed.code, resumed.stderr).toBe(1);
        session = (await sessions(fixture))[0]!;
        expect(session.status).toBe(
          mode === "conflict" ? "needs_review" : "validation_pending",
        );
        expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(oldWork);
        expect(session.recoveryBundle.state).toBe("open");
        if (mode === "conflict") {
          await writeFile(
            join(session.integrationWorktreePath, "shared.txt"),
            "old target\ntask\n",
          );
          git(session.integrationWorktreePath, "add", "shared.txt");
        } else if (mode === "correction") {
          const preserved = session.localTargetRecovery.resolvedCommit;
          const recovery = session.integrationWorktreePath;
          const correction = join(recovery, "task.txt");
          await writeFile(correction, "corrected task\n");
          const unstaged = await runCli(fixture, worktree, [
            "resume",
            "--accept-staged-resolution",
          ]);
          expect(unstaged.code).toBe(1);
          expect(
            (await sessions(fixture))[0]!.localTargetRecovery.resolvedCommit,
          ).toBe(preserved);
          git(recovery, "add", "task.txt");
          const ordinary = await runCli(fixture, worktree, ["resume"]);
          expect(ordinary.code).toBe(1);
          expect(ordinary.stderr).toContain("--accept-staged-resolution");
          await writeFile(
            correction,
            "<<<<<<< wrong\ncorrected task\n=======\ntask\n>>>>>>> wrong\n",
          );
          git(recovery, "add", "task.txt");
          const markers = await runCli(fixture, worktree, [
            "resume",
            "--accept-staged-resolution",
          ]);
          expect(markers.code).toBe(1);
          expect(markers.stderr).toContain("conflict markers");
          await writeFile(correction, "corrected task\n");
          git(recovery, "add", "task.txt");
          const mergeHead = git(
            recovery,
            "rev-parse",
            "--git-path",
            "MERGE_HEAD",
          );
          await writeFile(mergeHead, ready + "\n");
          const parents = await runCli(fixture, worktree, [
            "resume",
            "--accept-staged-resolution",
          ]);
          expect(parents.code).toBe(1);
          expect(parents.stderr).toContain(
            "original local recovery HEAD and MERGE_HEAD",
          );
          await writeFile(mergeHead, oldWork + "\n");
          expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(oldWork);
          expect(
            (await sessions(fixture))[0]!.localTargetRecovery.resolvedCommit,
          ).toBe(preserved);
          await writeFile(gate, "pass");
          await runCliOk(fixture, worktree, [
            "resume",
            "--session",
            session.id,
            "--accept-staged-resolution",
          ]);
          const corrected = (await sessions(fixture))[0]!;
          expect(corrected.localTargetRecovery.resolvedCommit).not.toBe(
            preserved,
          );
          expect(await readFile(join(fixture.repo, "task.txt"), "utf8")).toBe(
            "corrected task\n",
          );
          const evidence = JSON.parse(
            await readFile(
              join(corrected.recoveryBundle.path, "manifest.json"),
              "utf8",
            ),
          );
          expect(
            evidence.snapshots.some(
              (s: any) => s.localTarget?.resolvedCommit === preserved,
            ),
          ).toBe(true);
          expect(
            evidence.snapshots.some(
              (s: any) =>
                s.localTarget?.resolvedCommit ===
                corrected.localTargetRecovery.resolvedCommit,
            ),
          ).toBe(true);
        } else {
          await writeFile(gate, "pass");
          // Reconstruct the exact resolved tree even if the disposable worktree is gone.
          git(
            fixture.repo,
            "worktree",
            "remove",
            "--force",
            session.integrationWorktreePath,
          );
          const missing = await runCli(fixture, worktree, [
            "resume",
            "--accept-staged-resolution",
          ]);
          expect(missing.code).toBe(1);
          expect(missing.stderr).toContain(
            "without the preserved local recovery worktree",
          );
        }
        // The validation gate is outside the code, so repeating it needs --retry.
        if (mode !== "correction")
          await runCliOk(
            fixture,
            worktree,
            mode === "validation"
              ? ["resume", "--retry", "the gate opened"]
              : ["resume"],
          );
      } else expect(resumed.code, resumed.stderr).toBe(0);
      session = (await sessions(fixture))[0]!;
      expect(session.status).toBe("succeeded");
      expect(session.readyCommit).toBe(ready);
      expect(session.localTargetRecovery.baseCommit).toBe(originalResult);
      for (const commit of [originalResult, ready, oldWork])
        git(
          fixture.repo,
          "merge-base",
          "--is-ancestor",
          commit,
          session.promotedCommit,
        );
      expect(git(fixture.repo, "status", "--porcelain")).toBe("");
      expect(await readFile(join(fixture.repo, "old.txt"), "utf8")).toBe(
        "old uncommitted work\n",
      );
      expect(await readFile(marker, "utf8")).toContain("validated");
      if (mode === "correction")
        expect(await readFile(marker, "utf8")).toBe("validated\nvalidated\n");
      expect(await readFile(post, "utf8")).toContain("post");
      const manifest = JSON.parse(
        await readFile(
          join(session.recoveryBundle.path, "manifest.json"),
          "utf8",
        ),
      );
      expect(manifest.targetCommit).toBe(originalManifest.targetCommit);
      expect(
        manifest.snapshots.slice(0, originalManifest.snapshots.length),
      ).toEqual(originalManifest.snapshots);
      expect(
        manifest.snapshots.some((s: any) => s.kind === "local-target"),
      ).toBe(true);
      if (mode === "clean") {
        // Final session publication can be interrupted after target promotion.
        await writeFile(
          join(fixture.runtime, "sessions", session.id + ".json"),
          JSON.stringify(preRecoverySession),
        );
        await runCliOk(fixture, worktree, ["resume", "--session", session.id]);
        expect((await sessions(fixture))[0]!.promotedCommit).toBe(
          session.promotedCommit,
        );
      }
    },
  );

  it("bounds repeated local target movement and recovers interrupted bundle publication", async () => {
    const f = await createFixture();
    const worktree = await addWorktree(f, "moving-reconciliation");
    await runCliOk(f, worktree, [
      "begin",
      "--summary",
      "moving reconciliation",
    ]);
    commitFile(worktree, "task.txt", "task\n", "task");
    await writeFile(join(f.repo, "old.txt"), "old\n");
    expect(
      (await runCli(f, worktree, ["integrate", "--summary", "done"])).code,
    ).toBe(1);
    git(f.repo, "add", ".");
    git(f.repo, "commit", "-m", "old");
    const counter = join(f.root, "moves");
    await updateConfig(f, (c) => {
      c.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `const fs=require('fs'),cp=require('child_process');const p=${JSON.stringify(counter)},repo=${JSON.stringify(f.repo)};const n=fs.existsSync(p)?Number(fs.readFileSync(p))+1:1;fs.writeFileSync(p,String(n));fs.writeFileSync(repo+'/move'+n+'.txt',String(n));cp.execFileSync('git',['add','.'],{cwd:repo});cp.execFileSync('git',['commit','-m','move'+n],{cwd:repo});`,
        ],
      ];
    });
    // Resume reconciles once, then re-integrates automatically at most three
    // times while every validation moves the target again.
    const r = await runCli(f, worktree, ["resume"]);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toContain("Target main kept moving");
    expect(await readFile(counter, "utf8")).toBe("4");
    const moving = (await sessions(f))[0]!;
    expect(moving.status).toBe("promotion_pending");
    expect(
      moving.targetReintegrations.map((item: any) => item.attempt),
    ).toEqual([1, 2, 3]);
    await updateConfig(f, (c) => {
      c.repositories[0].integrationValidationCommands = [
        [process.execPath, "-e", "process.exit(1)"],
      ];
    });
    const previous = (await sessions(f))[0]!;
    expect((await runCli(f, worktree, ["resume"])).code).toBe(1);
    const pending = (await sessions(f))[0]!;
    expect(pending.status).toBe("validation_pending");
    expect(pending.localTargetRecoveryHistory).toHaveLength(4);
    // Simulate interruption between durable evidence and publishing session pointer.
    const sessionPath = join(f.runtime, "sessions", pending.id + ".json");
    await writeFile(sessionPath, JSON.stringify(previous));
    await updateConfig(f, (c) => {
      c.repositories[0].integrationValidationCommands = [
        [process.execPath, "--version"],
      ];
    });
    await runCliOk(f, worktree, ["resume"]);
    const done = (await sessions(f))[0]!;
    expect(done.status).toBe("succeeded");
    expect(git(f.repo, "status", "--porcelain")).toBe("");
    expect(await readFile(join(f.repo, "move2.txt"), "utf8")).toBe("2");
  });

  it("re-integrates, revalidates and promotes when the target moves between validation and promotion", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "moving-target");
    await runCliOk(fixture, worktree, ["begin", "--summary", "moving target"]);
    const readyCommit = commitFile(
      worktree,
      "movement.txt",
      "movement\n",
      "movement source",
    );
    const count = join(fixture.root, "validations");
    const moved = join(fixture.root, "moved-commit");
    // The first validation commits to the checked-out target; later ones count.
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `const fs=require('fs'),cp=require('child_process');const c=${JSON.stringify(count)},repo=${JSON.stringify(fixture.repo)};const n=fs.existsSync(c)?Number(fs.readFileSync(c,'utf8'))+1:1;fs.writeFileSync(c,String(n));if(n===1){fs.writeFileSync(repo+'/moved.txt','moved\\n');cp.execFileSync('git',['add','moved.txt'],{cwd:repo});cp.execFileSync('git',['commit','-m','target moved'],{cwd:repo});fs.writeFileSync(${JSON.stringify(moved)},cp.execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim());}`,
        ],
      ];
    });

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "movement complete",
      "--json",
    ]);

    expect(result.code, result.stderr).toBe(0);
    const movedCommit = await readFile(moved, "utf8");
    expect(result.stderr).toContain(
      `re-integrating onto ${movedCommit} and revalidating (attempt 1 of 3)`,
    );
    expect(result.stderr).toContain(
      `Target re-integrations: 1 (target moved before promotion; re-integrated onto ${movedCommit})`,
    );
    const document = JSON.parse(result.stdout);
    expect(document.session.status).toBe("succeeded");
    expect(document.session.targetReintegrations).toEqual([
      expect.objectContaining({ attempt: 1, targetCommit: movedCommit }),
    ]);
    expect(await readFile(count, "utf8")).toBe("2");
    const promoted = git(fixture.repo, "rev-parse", "main");
    expect(document.session.promotedCommit).toBe(promoted);
    for (const commit of [readyCommit, movedCommit])
      git(fixture.repo, "merge-base", "--is-ancestor", commit, promoted);
    expect(git(fixture.repo, "status", "--porcelain")).toBe("");
  });

  it("preserves validated work when the target worktree becomes inaccessible", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "inaccessible-target-task");
    git(fixture.repo, "switch", "--detach");
    const targetHolder = join(fixture.root, "target-holder");
    git(fixture.repo, "worktree", "add", targetHolder, "main");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "inaccessible target",
    ]);
    commitFile(worktree, "inaccessible.txt", "safe\n", "safe source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `require("fs").rmSync(${JSON.stringify(targetHolder)},{recursive:true,force:true})`,
        ],
      ];
    });

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "inaccessible target complete",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("inaccessible worktree");
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("promotion_pending");
    // The unpromoted integration stays off staging (BYT-314).
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      pending.targetCommitBeforeIntegration,
    );
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      pending.targetCommitBeforeIntegration,
    );
  });

  it("audits and explicitly reconciles historical succeeded integrations missing from the target", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "historical-promotion");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "historical integration",
    ]);
    commitFile(worktree, "historical.txt", "historical\n", "historical source");
    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "historical complete",
    ]);
    const completed = (await sessions(fixture))[0]!;
    const historicalTarget = completed.targetCommitBeforeIntegration;
    git(fixture.repo, "switch", "--detach");
    git(
      fixture.repo,
      "update-ref",
      "refs/heads/main",
      historicalTarget,
      completed.integratedCommit,
    );
    const historicalTargetWorktree = join(
      fixture.root,
      "historical-target-worktree",
    );
    git(fixture.repo, "worktree", "add", historicalTargetWorktree, "main");

    const audit = await runCli(fixture, fixture.repo, ["reconcile"]);
    expect(audit.code, audit.stderr).toBe(0);
    expect(audit.stdout).toContain("PENDING");
    expect(audit.stdout).toContain("safe fast-forward candidate");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(historicalTarget);
    const doctor = await runCli(fixture, fixture.repo, ["doctor"]);
    expect(doctor.stdout).toContain(
      "staging sesh-integrator/integration is ahead",
    );
    expect(doctor.stdout).toContain("seshx reconcile");

    const applied = await runCli(fixture, fixture.repo, [
      "reconcile",
      "--apply",
    ]);
    expect(applied.code, applied.stderr).toBe(0);
    expect(applied.stdout).toContain("PROMOTED");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      completed.integratedCommit,
    );
    expect(
      await readFile(join(historicalTargetWorktree, "historical.txt"), "utf8"),
    ).toBe("historical\n");
    expect(git(historicalTargetWorktree, "status", "--porcelain=v1")).toBe("");
  });

  it("refuses historical reconciliation when target and staging histories diverge", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "divergent-history");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "divergent history",
    ]);
    commitFile(worktree, "staged.txt", "staged\n", "staged source");
    await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "staged complete",
    ]);
    const completed = (await sessions(fixture))[0]!;
    const base = completed.targetCommitBeforeIntegration;
    git(fixture.repo, "switch", "--detach");
    const tree = git(fixture.repo, "rev-parse", `${base}^{tree}`);
    const external = git(
      fixture.repo,
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      "external target change",
    );
    git(fixture.repo, "update-ref", "refs/heads/main", external);

    const result = await runCli(fixture, fixture.repo, [
      "reconcile",
      "--apply",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("diverged");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(external);
    expect(git(fixture.repo, "rev-parse", "sesh-integrator/integration")).toBe(
      completed.integratedCommit,
    );
  });
});
