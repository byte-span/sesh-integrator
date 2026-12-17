import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureRuntime, runtimePaths } from "../src/runtime.js";
import {
  acquireRepoLock,
  readLockMetadata,
  releaseRepoLock,
} from "../src/lock.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function commit(cwd: string, name: string, contents: string) {
  await fs.writeFile(join(cwd, name), contents);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * A recovery worktree stopped mid local-target merge, as BYT-167 left it:
 * HEAD at the validated result, MERGE_HEAD at the target, lock of a dead PID.
 */
async function interruptedRecovery(conflict = false) {
  const root = await fs.mkdtemp(join(tmpdir(), "sesh-stale-lock-"));
  roots.push(root);
  vi.stubEnv("SESH_INTEGRATOR_HOME", join(root, "runtime"));
  await ensureRuntime();
  const repo = join(root, "repo");
  await fs.mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  await commit(repo, "shared.txt", "base\n");
  git(repo, "branch", "staging");
  const target = await commit(repo, "shared.txt", "target\n");
  git(repo, "checkout", "-q", "staging");
  const head = await commit(
    repo,
    conflict ? "shared.txt" : "result.txt",
    "validated result\n",
  );
  git(repo, "checkout", "-q", "main");
  const worktree = join(root, "recovery-worktrees", "session-a", "local-1-1");
  git(repo, "worktree", "add", "-q", "--detach", worktree, head);
  try {
    git(worktree, "merge", "--no-ff", "--no-commit", target);
  } catch {
    // A conflicted merge exits non-zero and stays in progress.
  }
  const lockPath = join(runtimePaths().locks, "repo.lock");
  await fs.writeFile(
    lockPath,
    JSON.stringify({
      pid: 99_999_999,
      hostname: hostname(),
      sessionId: "session-a",
      acquiredAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
      token: "stopped-run",
    }),
  );
  return { repo, worktree, head, target, lockPath };
}

it("reclaims its own dead lock over a clean matching merge and keeps the merge", async () => {
  const fixture = await interruptedRecovery();
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const lock = await acquireRepoLock(
    "repo",
    "session-a",
    0,
    fixture.worktree,
    false,
    undefined,
    {
      staleMerge: {
        worktree: fixture.worktree,
        head: fixture.head,
        mergeHead: fixture.target,
      },
    },
  );
  const removed = output.mock.calls
    .map(([text]) => String(text))
    .filter((text) => text.startsWith("Removed stale lock"));
  expect(removed).toHaveLength(1);
  expect(removed[0]).toContain("dead pid 99999999");
  expect(removed[0]).toContain(fixture.target);
  expect((await readLockMetadata(fixture.lockPath))?.pid).toBe(process.pid);
  expect(git(fixture.worktree, "rev-parse", "HEAD")).toBe(fixture.head);
  expect(git(fixture.worktree, "rev-parse", "MERGE_HEAD")).toBe(fixture.target);
  await releaseRepoLock(lock);
});

it("keeps refusing a dead lock over a conflicted, mismatched or dirty merge, naming what differs", async () => {
  const conflicted = await interruptedRecovery(true);
  const expectation = {
    worktree: conflicted.worktree,
    head: conflicted.head,
    mergeHead: conflicted.target,
  };
  await expect(
    acquireRepoLock(
      "repo",
      "session-a",
      0,
      conflicted.worktree,
      false,
      undefined,
      {
        staleMerge: expectation,
      },
    ),
  ).rejects.toThrow("unresolved files: shared.txt");
  expect((await readLockMetadata(conflicted.lockPath))?.pid).toBe(99_999_999);

  const mismatched = await interruptedRecovery();
  await fs.writeFile(join(mismatched.worktree, "stray.txt"), "unexpected\n");
  await expect(
    acquireRepoLock(
      "repo",
      "session-a",
      0,
      mismatched.worktree,
      false,
      undefined,
      {
        staleMerge: {
          worktree: mismatched.worktree,
          head: mismatched.head,
          mergeHead: mismatched.head,
        },
      },
    ),
  ).rejects.toThrow(
    new RegExp(
      `MERGE_HEAD is ${mismatched.target}, expected ${mismatched.head}; unstaged or untracked changes: stray\\.txt`,
    ),
  );
  await expect(
    acquireRepoLock(
      "repo",
      "session-b",
      0,
      mismatched.worktree,
      false,
      undefined,
      {
        staleMerge: {
          worktree: mismatched.worktree,
          head: mismatched.head,
          mergeHead: mismatched.target,
        },
      },
    ),
  ).rejects.toThrow(
    "the lock belongs to session-a, not the resuming session session-b",
  );
  expect((await readLockMetadata(mismatched.lockPath))?.pid).toBe(99_999_999);
  expect(git(mismatched.worktree, "rev-parse", "MERGE_HEAD")).toBe(
    mismatched.target,
  );
});

it("never touches a lock whose owner is alive", async () => {
  const fixture = await interruptedRecovery();
  const record = JSON.parse(await fs.readFile(fixture.lockPath, "utf8"));
  await fs.writeFile(
    fixture.lockPath,
    JSON.stringify({ ...record, pid: process.ppid }),
  );
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await expect(
    acquireRepoLock(
      "repo",
      "session-a",
      0,
      fixture.worktree,
      false,
      undefined,
      {
        staleMerge: {
          worktree: fixture.worktree,
          head: fixture.head,
          mergeHead: fixture.target,
        },
      },
    ),
  ).rejects.toThrow("Timed out waiting for repository lock");
  expect((await readLockMetadata(fixture.lockPath))?.pid).toBe(process.ppid);
});

/** BYT-240: the owning session's record, as a ticket worker's begin stored it. */
async function ownerRecord(status: string, id = "session-a") {
  await fs.writeFile(
    join(runtimePaths().sessions, `${id}.json`),
    JSON.stringify({
      id,
      status,
      taskSummary: "BYT-218: Cancelled work",
      branch: "codex/session-a",
    }),
  );
}

const printed = (output: { mock: { calls: unknown[][] } }) =>
  output.mock.calls.map(([text]) => String(text)).join("");

it("BYT-240: names the owning ticket and the exact recovery for an unfinished owner, without waiting", async () => {
  const fixture = await interruptedRecovery();
  await ownerRecord("active");
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const started = Date.now();
  const error = await acquireRepoLock(
    "repo",
    "session-b",
    900,
    fixture.worktree,
  ).catch((caught: unknown) => caught as Error);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain(
    "Stale lock for session-a (ticket BYT-218, session active) has a dead PID 99999999",
  );
  expect(error.message).toContain(
    "\nFix: Run seshx resume --session session-a so the owning session reclaims its own lock, then retry. If ticket BYT-218 was cancelled, run seshx abandon --session session-a",
  );
  expect(Date.now() - started).toBeLessThan(30_000);
  expect(printed(output)).toContain(
    "session-a (ticket BYT-218, session active) (pid 99999999",
  );
  expect(printed(output)).toContain("whose process is no longer running");
  expect((await readLockMetadata(fixture.lockPath))?.pid).toBe(99_999_999);
});

it("BYT-240: an abandoned owner's merge is named with its one fix; once it is aborted, the lock is reclaimed", async () => {
  const fixture = await interruptedRecovery();
  await ownerRecord("abandoned");
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const error = await acquireRepoLock(
    "repo",
    "session-b",
    0,
    fixture.worktree,
  ).catch((caught: unknown) => caught as Error);
  expect(error.message).toContain(
    "(ticket BYT-218, session abandoned) has a dead PID",
  );
  expect(error.message).toContain(
    "Its session is abandoned, so resume cannot reclaim the lock; its branch codex/session-a and commits are untouched.",
  );
  expect(error.message).toContain(
    `\nFix: Run git -C "${fixture.worktree}" merge --abort`,
  );
  expect((await readLockMetadata(fixture.lockPath))?.pid).toBe(99_999_999);
  git(fixture.worktree, "merge", "--abort");
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const lock = await acquireRepoLock("repo", "session-b", 0, fixture.worktree);
  expect(printed(output)).toContain("Removed stale lock");
  expect(printed(output)).toContain("ticket BYT-218, session abandoned");
  expect((await readLockMetadata(fixture.lockPath))?.sessionId).toBe(
    "session-b",
  );
  await releaseRepoLock(lock);
});
