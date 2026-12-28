// @slow-test (see docs/development.md, "Test tiers")
// Recovery bundles: resuming failed sessions, legacy bundles and integrity.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import {
  addWorktree,
  commitFile,
  createFixture,
  git,
  makeRecoveryBundleSnapshotless,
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
  it("recovers an older failed session from its bundle after a newer integration", async () => {
    const fixture = await createFixture();
    const older = await addWorktree(fixture, "bundle-older");
    const newer = await addWorktree(fixture, "bundle-newer");
    const allowValidation = join(fixture.root, "allow-validation");
    await runCliOk(fixture, older, [
      "begin",
      "--summary",
      "older bundled task",
    ]);
    await runCliOk(fixture, newer, ["begin", "--summary", "newer task"]);
    commitFile(older, "older.txt", "older\n", "older source");
    commitFile(newer, "newer.txt", "newer\n", "newer source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `if(!require('fs').existsSync(${JSON.stringify(allowValidation)}))process.exit(19)`,
        ],
      ];
    });

    const failed = await runCli(fixture, older, [
      "integrate",
      "--summary",
      "older attempted",
    ]);
    expect(failed.code).toBe(1);
    let olderSession = (await sessions(fixture)).find(
      (item) => item.worktreePath === older,
    )!;
    expect(olderSession.recoveryBundle.state).toBe("open");
    expect(olderSession.recoveryBundle.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      git(
        fixture.repo,
        "show-ref",
        olderSession.recoveryBundle
          ? `refs/codex-handoff/recovery/${olderSession.id}/${olderSession.recoveryBundle.attemptId}/source`
          : "missing",
      ),
    ).toContain(olderSession.readyCommit);

    await writeFile(allowValidation, "yes\n");
    await runCliOk(fixture, newer, [
      "integrate",
      "--summary",
      "newer complete",
    ]);
    const oldSharedPath = join(
      fixture.runtime,
      "worktrees",
      olderSession.repositoryId,
    );
    git(fixture.repo, "worktree", "remove", "--force", oldSharedPath);

    await runCliOk(fixture, older, ["resume"]);
    olderSession = (await sessions(fixture)).find(
      (item) => item.worktreePath === older,
    )!;
    expect(olderSession.status).toBe("succeeded");
    expect(olderSession.recoveryBundle.state).toBe("archived");
    expect(git(fixture.repo, "show", "main:older.txt")).toBe("older");
    expect(git(fixture.repo, "show", "main:newer.txt")).toBe("newer");
    expect(olderSession.integrationWorktreePath).toContain(
      "recovery-worktrees",
    );
  });

  it.each([false, true])(
    "preserves newer staging conflicts across resume (legacy path: %s)",
    async (legacyPath) => {
      const fixture = await createFixture("base\n");
      const older = await addWorktree(fixture, "recovery-conflict-older");
      const newer = await addWorktree(fixture, "recovery-conflict-newer");
      await runCliOk(fixture, older, ["begin", "--summary", "older change"]);
      await runCliOk(fixture, newer, ["begin", "--summary", "newer change"]);
      commitFile(older, "shared.txt", "older\n", "older source");
      commitFile(newer, "shared.txt", "newer\n", "newer source");
      await updateConfig(fixture, (config) => {
        config.repositories[0].integrationValidationCommands = [
          [process.execPath, "-e", "process.exit(19)"],
        ];
      });
      expect(
        (
          await runCli(fixture, older, [
            "integrate",
            "--summary",
            "older attempt",
          ])
        ).code,
      ).toBe(1);
      const oldState = (await sessions(fixture)).find(
        (item) => item.worktreePath === older,
      )!;
      await updateConfig(fixture, (config) => {
        config.repositories[0].integrationValidationCommands = [];
      });
      await runCliOk(fixture, newer, [
        "integrate",
        "--summary",
        "newer complete",
      ]);
      const first = await runCli(fixture, older, ["resume"]);
      expect(first.code).toBe(1);
      expect(first.stderr).toContain(
        "Resolve and stage all conflicts before resume",
      );
      let pending = (await sessions(fixture)).find(
        (item) => item.worktreePath === older,
      )!;
      const recoveryPath = pending.integrationWorktreePath;
      expect(recoveryPath).toContain("recovery-worktrees");
      expect(pending.awaitingConflictResolution).toBe(true);
      // Model an older coordinator's stale pointer without touching the live merge.
      if (legacyPath) {
        pending.integrationWorktreePath = oldState.integrationWorktreePath;
        pending.awaitingConflictResolution = false;
        await writeFile(
          join(fixture.runtime, "sessions", pending.id + ".json"),
          JSON.stringify(pending),
        );
      }
      await writeFile(join(recoveryPath, "shared.txt"), "partial resolution\n");
      expect((await runCli(fixture, older, ["resume"])).code).toBe(1);
      expect(await readFile(join(recoveryPath, "shared.txt"), "utf8")).toBe(
        "partial resolution\n",
      );
      await writeFile(join(recoveryPath, "shared.txt"), "newer\nolder\n");
      git(recoveryPath, "add", "shared.txt");
      await writeFile(join(recoveryPath, "keep.txt"), "untracked work\n");
      const unsafe = await runCli(fixture, older, ["resume"]);
      expect(unsafe.code).toBe(1);
      expect(unsafe.stderr).toContain("unstaged or untracked changes");
      expect(await readFile(join(recoveryPath, "keep.txt"), "utf8")).toBe(
        "untracked work\n",
      );
      git(recoveryPath, "add", "keep.txt");
      await runCliOk(fixture, older, ["resume"]);
      pending = (await sessions(fixture)).find(
        (item) => item.worktreePath === older,
      )!;
      expect(pending.status).toBe("succeeded");
      expect(pending.recoveryCoordinator).toBeDefined();
      expect(git(fixture.repo, "show", "main:shared.txt")).toBe("newer\nolder");
      expect(git(fixture.repo, "show", "main:keep.txt")).toBe("untracked work");
    },
  );

  it("reconstructs and snapshots a clean snapshotless legacy bundle from the current target", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "legacy-empty-clean");
    const allowValidation = join(fixture.root, "allow-legacy-validation");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "snapshotless clean recovery",
    ]);
    commitFile(worktree, "source.txt", "source\n", "legacy source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `if(!require('fs').existsSync(${JSON.stringify(allowValidation)}))process.exit(31)`,
        ],
      ];
    });
    expect(
      (
        await runCli(fixture, worktree, [
          "integrate",
          "--summary",
          "legacy clean failed validation",
        ])
      ).code,
    ).toBe(1);
    await makeRecoveryBundleSnapshotless(fixture, worktree);
    commitFile(fixture.repo, "target.txt", "advanced\n", "advance target");
    const advancedTarget = git(fixture.repo, "rev-parse", "main");
    await writeFile(allowValidation, "yes\n");

    await runCliOk(fixture, worktree, ["resume"]);

    const recovered = (await sessions(fixture)).find(
      (item) => item.worktreePath === worktree,
    )!;
    expect(recovered.status).toBe("succeeded");
    expect(recovered.targetCommitBeforeIntegration).toBe(advancedTarget);
    expect(git(fixture.repo, "show", "main:source.txt")).toBe("source");
    expect(git(fixture.repo, "show", "main:target.txt")).toBe("advanced");
    const manifest = JSON.parse(
      await readFile(
        join(recovered.recoveryBundle.path, "manifest.json"),
        "utf8",
      ),
    );
    expect(
      manifest.snapshots.some((item: any) => item.kind === "merged-tree"),
    ).toBe(true);
    expect(
      manifest.snapshots.some((item: any) => item.kind === "staging-commit"),
    ).toBe(true);
  });

  it("materializes snapshotless legacy conflicts and accepts staged resolution on repeated resume", async () => {
    const fixture = await createFixture("base\n");
    const worktree = await addWorktree(fixture, "legacy-empty-conflict");
    const allowValidation = join(fixture.root, "allow-conflict-validation");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "snapshotless conflict recovery",
    ]);
    commitFile(worktree, "shared.txt", "source\n", "legacy conflict source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `if(!require('fs').existsSync(${JSON.stringify(allowValidation)}))process.exit(32)`,
        ],
      ];
    });
    expect(
      (
        await runCli(fixture, worktree, [
          "integrate",
          "--summary",
          "legacy conflict failed validation",
        ])
      ).code,
    ).toBe(1);
    await makeRecoveryBundleSnapshotless(fixture, worktree);
    commitFile(
      fixture.repo,
      "shared.txt",
      "target\n",
      "concurrent target advancement",
    );

    const firstResume = await runCli(fixture, worktree, ["resume"]);
    expect(firstResume.code).toBe(1);
    expect(firstResume.stderr).toContain(
      "Resolve and stage all conflicts before resume",
    );
    expect(firstResume.stderr).not.toContain("original conflict index");
    let pending = (await sessions(fixture)).find(
      (item) => item.worktreePath === worktree,
    )!;
    let recoveryPath = pending.integrationWorktreePath;
    expect(git(recoveryPath, "diff", "--name-only", "--diff-filter=U")).toBe(
      "shared.txt",
    );
    let manifest = JSON.parse(
      await readFile(
        join(pending.recoveryBundle.path, "manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.snapshots.map((item: any) => item.kind)).toContain(
      "conflict-index",
    );

    const secondResume = await runCli(fixture, worktree, ["resume"]);
    expect(secondResume.code).toBe(1);
    expect(secondResume.stderr).not.toContain("original conflict index");
    pending = (await sessions(fixture)).find(
      (item) => item.worktreePath === worktree,
    )!;
    recoveryPath = pending.integrationWorktreePath;
    await writeFile(join(recoveryPath, "shared.txt"), "target\nsource\n");
    git(recoveryPath, "add", "shared.txt");
    await writeFile(allowValidation, "yes\n");

    await runCliOk(fixture, worktree, ["resume"]);

    const recovered = (await sessions(fixture)).find(
      (item) => item.worktreePath === worktree,
    )!;
    expect(recovered.status).toBe("succeeded");
    expect(git(fixture.repo, "show", "main:shared.txt")).toBe("target\nsource");
    manifest = JSON.parse(
      await readFile(
        join(recovered.recoveryBundle.path, "manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.snapshots.map((item: any) => item.kind)).toContain(
      "merged-tree",
    );
  });

  it("BYT-511: redoes an integration whose own run died mid-merge, leaving a dead lock and a newer manifest", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "bundle-killed");
    await runCliOk(fixture, worktree, ["begin", "--summary", "killed run"]);
    commitFile(worktree, "killed.txt", "killed\n", "killed source");
    const killed = join(fixture.root, "killed-once");
    const locks = join(fixture.runtime, "locks");
    // Validation runs after the merged-tree snapshot is written and before the
    // session is saved: stop the integrator there, as a paused VM would.
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `const fs=require('fs'),p=require('path');const m=${JSON.stringify(killed)};` +
            `if(!fs.existsSync(m)){fs.writeFileSync(m,'1');const d=${JSON.stringify(locks)};` +
            `for(const f of fs.readdirSync(d))if(f.endsWith('.lock')){` +
            `try{process.kill(JSON.parse(fs.readFileSync(p.join(d,f),'utf8')).pid,'SIGKILL')}catch{}}}`,
        ],
      ];
    });
    const died = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "killed run",
    ]);
    expect(died.code).not.toBe(0);
    const [stopped] = await sessions(fixture);
    expect(stopped.status).toBe("ready");
    const integration = stopped.integrationWorktreePath;
    expect(git(integration, "rev-parse", "MERGE_HEAD")).toBe(
      stopped.readyCommit,
    );
    const raw = await readFile(
      join(stopped.recoveryBundle.path, "manifest.json"),
    );
    // The run wrote a newer manifest than the session it never saved.
    expect(createHash("sha256").update(raw).digest("hex")).not.toBe(
      stopped.recoveryBundle.manifestHash,
    );
    expect(
      JSON.parse(raw.toString()).snapshots.map((item: any) => item.kind),
    ).toContain("merged-tree");

    const retried = await runCliOk(fixture, worktree, [
      "integrate",
      "--summary",
      "killed run",
    ]);
    expect(retried.stdout).toContain(
      "its own integration stopped mid-merge, so the merge is redone from ready commit",
    );
    expect(retried.stdout).toMatch(
      /saved as refs\/sesh-integrator\/stale-merges\//,
    );
    const [finished] = await sessions(fixture);
    expect(finished.status).toBe("succeeded");
    expect(git(fixture.repo, "show", "main:killed.txt")).toBe("killed");
  });

  it("resumes after a stop between a merged-tree snapshot and saving its manifest hash", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "bundle-unsaved-hash");
    const allowValidation = join(fixture.root, "allow-unsaved-hash");
    await runCliOk(fixture, worktree, ["begin", "--summary", "unsaved hash"]);
    commitFile(worktree, "unsaved.txt", "unsaved\n", "unsaved hash source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          `if(!require('fs').existsSync(${JSON.stringify(allowValidation)}))process.exit(33)`,
        ],
      ];
    });
    const failed = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "unsaved hash failed validation",
    ]);
    expect(failed.code).toBe(1);
    const [session] = await sessions(fixture);
    const saved = session.recoveryBundle.manifestHash;
    const root = session.recoveryBundle.path;
    // What appendSnapshot leaves when the process stops before the session records the new hash:
    // a newer manifest, retained in history and linked back to the saved one.
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    const merged = manifest.snapshots.find(
      (item: any) => item.kind === "merged-tree",
    );
    expect(merged).toBeDefined();
    manifest.previousManifestHash = saved;
    manifest.snapshots.push({ ...merged });
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    const newer = createHash("sha256").update(bytes).digest("hex");
    await writeFile(join(root, "manifests", `${newer}.json`), bytes);
    await writeFile(join(root, "manifest.json"), bytes);
    await writeFile(allowValidation, "yes\n");

    await runCliOk(fixture, worktree, [
      "resume",
      "--retry",
      "validation allowed",
    ]);

    const recovered = (await sessions(fixture)).find(
      (item) => item.worktreePath === worktree,
    )!;
    expect(recovered.status).toBe("succeeded");
    expect(recovered.recoveryBundle.manifestHash).not.toBe(saved);
    expect(recovered.localTargetRecovery).toBeFalsy();
    expect(git(fixture.repo, "show", "main:unsaved.txt")).toBe("unsaved");
  });

  it("refuses resume when failure injection corrupts a recovery manifest", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "bundle-corruption");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "bundle integrity",
    ]);
    commitFile(worktree, "integrity.txt", "integrity\n", "integrity source");
    await updateConfig(fixture, (config) => {
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, "-e", "process.exit(23)"],
      ];
    });
    const failed = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "inject failure",
    ]);
    expect(failed.code).toBe(1);
    const [session] = await sessions(fixture);
    const manifestPath = join(session.recoveryBundle.path, "manifest.json");
    await writeFile(manifestPath, `${await readFile(manifestPath, "utf8")} `);
    const resumed = await runCli(fixture, worktree, ["resume"]);
    expect(resumed.code).toBe(1);
    expect(resumed.stderr).toContain("Recovery manifest hash mismatch");
    expect((await sessions(fixture))[0].status).not.toBe("succeeded");
  });
});
