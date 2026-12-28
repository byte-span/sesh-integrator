// @slow-test (see docs/development.md, "Test tiers")
// @covers src/signing.ts scripts/codex-gpg
// Signed source and integration commits, and the controlled commit command.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { withGpgProgram } from "../src/handoff.js";
import { writeExitProgram } from "./fake-program.js";
import {
  addWorktree,
  commitFile,
  createFakeSigningProgram,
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
  it("scopes the configured GPG program to integration commit commands", async () => {
    const fixture = await createFixture();
    const scopedProgram = join(fixture.root, "codex-gpg");
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = scopedProgram;
    });
    const worktree = await addWorktree(fixture, "scoped-gpg-program");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "scoped signing task",
    ]);
    commitFile(worktree, "signed.txt", "change\n", "source commit");

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "scoped signing complete",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(withGpgProgram(scopedProgram, ["commit", "-m", "message"])).toEqual([
      "-c",
      `gpg.program=${scopedProgram}`,
      "commit",
      "-m",
      "message",
    ]);
    const repositoryConfig = await readFile(
      join(fixture.repo, ".git", "config"),
      "utf8",
    );
    expect(repositoryConfig).not.toContain(scopedProgram);
  });

  it("creates a signed source commit through the controlled commit command", async () => {
    const fixture = await createFixture();
    const signingProgram = await createFakeSigningProgram(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = signingProgram;
    });
    const worktree = await addWorktree(fixture, "signed-source");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "controlled signed source",
    ]);
    await writeFile(join(worktree, "signed-source.txt"), "signed\n");
    git(worktree, "add", "signed-source.txt");
    git(worktree, "config", "commit.gpgSign", "true");
    git(worktree, "config", "user.signingkey", "TEST-SIGNING-KEY");

    const result = await runCli(fixture, worktree, [
      "commit",
      "--message",
      "signed source commit",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Signing preflight passed for source commit",
    );
    expect(git(worktree, "cat-file", "commit", "HEAD")).toContain(
      "gpgsig -----BEGIN PGP SIGNATURE-----",
    );
  });

  it.each([false, true])(
    "commits a staged rename and still blocks an unrelated deletion (content changed: %s)",
    async (changeContent) => {
      const fixture = await createFixture();
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i}\n`);
      await writeFile(join(fixture.repo, "old-name.txt"), lines.join(""));
      await writeFile(join(fixture.repo, "kept.txt"), "keep\n");
      git(fixture.repo, "add", "old-name.txt", "kept.txt");
      git(fixture.repo, "commit", "-m", "add rename fixtures");
      const worktree = await addWorktree(fixture, "rename-source");
      await runCliOk(fixture, worktree, ["begin", "--summary", "rename"]);
      git(worktree, "mv", "old-name.txt", "new-name.txt");
      if (changeContent) {
        lines[3] = "changed line 3\n";
        await writeFile(join(worktree, "new-name.txt"), lines.join(""));
        git(worktree, "add", "new-name.txt");
      }
      // Git must see the staged change as a rename for this to cover the bug.
      expect(git(worktree, "diff", "--cached", "--name-status")).toMatch(
        /^R\d+\told-name\.txt\tnew-name\.txt$/,
      );
      await rm(join(worktree, "kept.txt"));

      const blocked = await runCli(fixture, worktree, [
        "commit",
        "--message",
        "rename with unrelated deletion",
      ]);
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain(
        "kept.txt: blocked because a new unrelated tracked-file deletion",
      );
      expect(blocked.stderr).not.toContain("old-name.txt");

      git(worktree, "checkout", "--", "kept.txt");
      await runCliOk(fixture, worktree, ["commit", "--message", "rename"]);
      expect(git(worktree, "ls-tree", "-r", "--name-only", "HEAD")).toBe(
        ["kept.txt", "new-name.txt", "shared.txt"].join("\n"),
      );
      expect(git(worktree, "status", "--porcelain")).toBe("");
    },
  );

  it("does not attempt a source commit when the signing preflight fails", async () => {
    const fixture = await createFixture();
    // Fails like /usr/bin/false, on every platform.
    const failingGpg = await writeExitProgram(
      join(fixture.root, "failing-gpg"),
      1,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = failingGpg;
    });
    const worktree = await addWorktree(fixture, "failed-source-preflight");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "failed signed source",
    ]);
    const head = git(worktree, "rev-parse", "HEAD");
    await writeFile(join(worktree, "staged.txt"), "staged\n");
    git(worktree, "add", "staged.txt");
    git(worktree, "config", "commit.gpgSign", "true");

    const result = await runCli(fixture, worktree, [
      "commit",
      "--message",
      "must not be created",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("OpenPGP signing preflight failed");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(git(worktree, "diff", "--cached", "--name-only")).toBe("staged.txt");
  });

  it("creates a signed integration commit with the command-scoped GPG program", async () => {
    const fixture = await createFixture();
    const signingProgram = await createFakeSigningProgram(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = signingProgram;
    });
    const worktree = await addWorktree(fixture, "signed-integration");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "signed integration task",
    ]);
    commitFile(worktree, "signed.txt", "change\n", "source commit");
    git(fixture.repo, "config", "commit.gpgSign", "true");
    git(fixture.repo, "config", "user.signingkey", "TEST-SIGNING-KEY");

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "signed integration complete",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(
      git(fixture.repo, "cat-file", "commit", "sesh-integrator/integration"),
    ).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
    expect(git(fixture.repo, "rev-parse", "main")).toBe(
      git(fixture.repo, "rev-parse", "sesh-integrator/integration"),
    );
  });

  it("resumes an unchanged clean merge after a signing failure", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "retry-signing");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "retry signing task",
    ]);
    commitFile(worktree, "retry.txt", "change\n", "source commit");
    git(fixture.repo, "config", "commit.gpgSign", "true");
    git(fixture.repo, "config", "user.signingkey", "TEST-SIGNING-KEY");
    // Fails like /usr/bin/false, on every platform.
    const failingGpg = await writeExitProgram(
      join(fixture.root, "failing-gpg"),
      1,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = failingGpg;
    });

    const targetBefore = git(fixture.repo, "rev-parse", "main");
    const failed = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "retry signing complete",
    ]);
    expect(failed.code).toBe(1);
    const preserved = (await sessions(fixture))[0]!;
    expect(preserved.status).toBe("needs_review");
    expect(preserved.awaitingConflictResolution).not.toBe(true);
    expect(git(fixture.repo, "rev-parse", "main")).toBe(targetBefore);

    const signingProgram = await createFakeSigningProgram(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = signingProgram;
    });
    const resumed = await runCli(fixture, worktree, ["resume"]);

    expect(resumed.code, resumed.stderr).toBe(0);
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    expect(
      git(fixture.repo, "cat-file", "commit", completed.integratedCommit!),
    ).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
  });

  it("resumes a preserved signing failure after the source branch advances", async () => {
    const fixture = await createFixture();
    const worktree = await addWorktree(fixture, "retry-after-advance");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "retry before later source work",
    ]);
    const readyCommit = commitFile(
      worktree,
      "ready.txt",
      "ready\n",
      "ready source commit",
    );
    git(fixture.repo, "config", "commit.gpgSign", "true");
    git(fixture.repo, "config", "user.signingkey", "TEST-SIGNING-KEY");
    // Fails like /usr/bin/false, on every platform.
    const failingGpg = await writeExitProgram(
      join(fixture.root, "failing-gpg"),
      1,
    );
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = failingGpg;
    });

    const failed = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "preserve ready commit",
    ]);
    expect(failed.code).toBe(1);
    git(fixture.repo, "config", "commit.gpgSign", "false");
    commitFile(worktree, "later.txt", "later\n", "later source commit");
    git(fixture.repo, "config", "commit.gpgSign", "true");

    const signingProgram = await createFakeSigningProgram(fixture);
    await updateConfig(fixture, (config) => {
      config.repositories[0].gpgProgram = signingProgram;
    });
    const resumed = await runCli(fixture, worktree, ["resume"]);

    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stderr).toContain("source branch advanced");
    const completed = (await sessions(fixture))[0]!;
    expect(completed.status).toBe("succeeded");
    // The preserved merge still holds the shared staging checkout, so the
    // promoted target is what carries the ready commit (BYT-314).
    expect(
      git(fixture.repo, "merge-base", "--is-ancestor", readyCommit, "main"),
    ).toBe("");
    expect(() =>
      git(fixture.repo, "cat-file", "-e", "main:later.txt"),
    ).toThrow();
  });
});
