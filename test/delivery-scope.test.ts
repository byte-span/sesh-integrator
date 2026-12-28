// @slow-test (see docs/development.md, "Test tiers")
// @covers src/delivery-scope.ts src/handoff.ts src/pull-request.ts
// BYT-314: one session's unvalidated or unpromoted integration never rides
// along in another session's delivery (the BYT-311 / BYT-313 sequence).
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { assertDeliversOnlyOwnWork } from "../src/delivery-scope.js";
import type { Session } from "../src/types.js";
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

/**
 * Integration validation that, on its first run only, commits a change to
 * shared.txt on the checked-out target `main`: the target moves before the
 * first integration is promoted, and its re-integration conflicts.
 */
function conflictingMoveOnce(fixture: Fixture): string[] {
  const marker = join(fixture.root, "moved-once");
  return [
    process.execPath,
    "-e",
    `const fs=require('fs'),cp=require('child_process');const m=${JSON.stringify(marker)},repo=${JSON.stringify(fixture.repo)};if(!fs.existsSync(m)){fs.writeFileSync(m,'1');fs.writeFileSync(repo+'/shared.txt','target change\\n');cp.execFileSync('git',['commit','-am','target moved'],{cwd:repo});}`,
  ];
}

function contains(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

/** Session A validates, then its promotion and local target recovery fail. */
async function failFirstDelivery(fixture: Fixture) {
  const first = await addWorktree(fixture, "first-ticket");
  const second = await addWorktree(fixture, "second-ticket");
  await runCliOk(fixture, first, ["begin", "--summary", "first ticket"]);
  await runCliOk(fixture, second, ["begin", "--summary", "second ticket"]);
  const firstReady = commitFile(first, "shared.txt", "first\n", "first work");
  const secondReady = commitFile(second, "second.txt", "second\n", "second");
  const originalMain = git(fixture.repo, "rev-parse", "main");
  await updateConfig(fixture, (config) => {
    config.repositories[0].integrationValidationCommands = [
      conflictingMoveOnce(fixture),
    ];
  });

  const failed = await runCli(fixture, first, [
    "integrate",
    "--summary",
    "first ticket",
  ]);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("Resolve and stage local target conflicts");
  const a = (await sessions(fixture)).find(
    (item: Session) => item.readyCommit === firstReady,
  )!;
  expect(a.status).toBe("needs_review");
  expect(a.integratedCommit).toBeDefined();
  return { a, firstReady, second, secondReady, originalMain };
}

/** Another session's preserved state holds the shared integration worktree. */
async function holdSharedWorktree(fixture: Fixture, a: Session) {
  const canonical = join(fixture.runtime, "worktrees", a.repositoryId);
  await mkdir(canonical, { recursive: true });
  await writeFile(join(canonical, "preserved-review.txt"), "review\n");
}

describe.sequential("delivery scope (BYT-314)", () => {
  it("keeps a failed promotion off staging, and the next session delivers only its own work", async () => {
    const fixture = await createFixture();
    const { a, firstReady, second, secondReady, originalMain } =
      await failFirstDelivery(fixture);
    // The validated but unpromoted integration never reached staging.
    const staging = git(
      fixture.repo,
      "rev-parse",
      "sesh-integrator/integration",
    );
    expect(staging).toBe(originalMain);
    expect(contains(fixture.repo, a.integratedCommit!, staging)).toBe(false);

    // As for BYT-313: the next session integrates in its own detached worktree.
    await holdSharedWorktree(fixture, a);
    const delivered = await runCli(fixture, second, [
      "integrate",
      "--summary",
      "second ticket",
    ]);

    expect(delivered.code, delivered.stderr).toBe(0);
    const b = (await sessions(fixture)).find(
      (item: Session) => item.readyCommit === secondReady,
    )!;
    expect(b.status).toBe("succeeded");
    expect(b.integrationWorktreeDetached).toBe(true);
    const main = git(fixture.repo, "rev-parse", "main");
    expect(main).toBe(b.promotedCommit);
    expect(contains(fixture.repo, secondReady, main)).toBe(true);
    expect(contains(fixture.repo, firstReady, main)).toBe(false);
    expect(contains(fixture.repo, a.integratedCommit!, main)).toBe(false);
    // Staging, held by the preserved worktree, stays behind on promoted work.
    expect(
      contains(
        fixture.repo,
        git(fixture.repo, "rev-parse", "sesh-integrator/integration"),
        main,
      ),
    ).toBe(true);
  });

  it("refuses to integrate onto a leftover staging tip that is not on the target", async () => {
    const fixture = await createFixture();
    const { a, second } = await failFirstDelivery(fixture);
    // An older coordinator left the unpromoted integration on staging.
    git(
      fixture.repo,
      "update-ref",
      "refs/heads/sesh-integrator/integration",
      a.integratedCommit!,
    );
    await holdSharedWorktree(fixture, a);
    const mainBefore = git(fixture.repo, "rev-parse", "main");

    const refused = await runCli(fixture, second, [
      "integrate",
      "--summary",
      "second ticket",
    ]);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(
      /Staging branch sesh-integrator\/integration at [0-9a-f]+ is divergent from target main/,
    );
    expect(git(fixture.repo, "rev-parse", "main")).toBe(mainBefore);
  });

  it("resumes a resolved integration conflict whose run died holding its lock", async () => {
    const fixture = await createFixture();
    const first = await addWorktree(fixture, "first-conflict");
    const second = await addWorktree(fixture, "second-conflict");
    await runCliOk(fixture, first, ["begin", "--summary", "first conflict"]);
    await runCliOk(fixture, second, ["begin", "--summary", "second conflict"]);
    commitFile(first, "shared.txt", "first\n", "first side");
    const secondReady = commitFile(second, "shared.txt", "second\n", "second");
    await runCliOk(fixture, first, ["integrate", "--summary", "first"]);
    const conflicted = await runCli(fixture, second, [
      "integrate",
      "--summary",
      "second",
    ]);
    expect(conflicted.code).toBe(1);
    const pending = (await sessions(fixture)).find(
      (item: Session) => item.readyCommit === secondReady,
    )!;
    expect(pending.awaitingConflictResolution).toBe(true);
    const worktree = pending.integrationWorktreePath!;
    await writeFile(join(worktree, "shared.txt"), "first\nsecond\n");
    git(worktree, "add", "shared.txt");
    // The run stopped mid-conflict: its lock names a PID that is gone.
    const lockPath = join(
      fixture.runtime,
      "locks",
      `${pending.repositoryId}.lock`,
    );
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: 99_999_999,
        hostname: (await import("node:os")).hostname(),
        sessionId: pending.id,
        acquiredAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
        token: "stopped-run",
      }),
    );

    const resumed = await runCliOk(fixture, second, ["resume"]);

    expect(resumed.stdout).toContain(
      `Removed stale lock ${lockPath} of ${pending.id} (dead pid 99999999`,
    );
    const done = (await sessions(fixture)).find(
      (item: Session) => item.id === pending.id,
    )!;
    expect(done.status).toBe("succeeded");
    expect(git(fixture.repo, "show", "main:shared.txt")).toBe("first\nsecond");
  });

  it("blocks a delivery that carries another session's integration commit", async () => {
    const fixture = await createFixture();
    const repo = fixture.repo;
    const target = git(repo, "rev-parse", "main");
    git(repo, "switch", "-c", "other-source");
    const otherReady = commitFile(repo, "other.txt", "other\n", "other work");
    git(repo, "switch", "--detach", target);
    git(
      repo,
      "merge",
      "--no-ff",
      "-m",
      "Integrate session_other_1: other ticket",
      otherReady,
    );
    const foreign = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "-c", "own-source", target);
    const ownReady = commitFile(repo, "own.txt", "own\n", "own work");
    git(repo, "switch", "--detach", foreign);
    git(
      repo,
      "merge",
      "--no-ff",
      "-m",
      "Integrate session_own_1: own",
      ownReady,
    );
    const leaked = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "--detach", target);
    git(
      repo,
      "merge",
      "--no-ff",
      "-m",
      "Integrate session_own_1: own",
      ownReady,
    );
    const clean = git(repo, "rev-parse", "HEAD");
    const session = { id: "session_own_1", readyCommit: ownReady } as Session;

    await expect(
      assertDeliversOnlyOwnWork({
        cwd: repo,
        session,
        tip: leaked,
        onTarget: [target],
        action: "push to origin/dev",
      }),
    ).rejects.toThrow(
      /Refusing push to origin\/dev .* carries 2 commits .* from session_other_1/,
    );
    await expect(
      assertDeliversOnlyOwnWork({
        cwd: repo,
        session,
        tip: clean,
        onTarget: [target],
        action: "push to origin/dev",
      }),
    ).resolves.toBeUndefined();
  });
});
