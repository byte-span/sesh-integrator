// @slow-test (see docs/development.md, "Test tiers")
import { registerFixtureCheck } from "./fixture-validation.js";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import {
  AbandonRefusal,
  abandonSession,
  validateAbandonReason,
} from "../src/abandon.js";
import {
  preflightRuntimeCompatibility,
  unfinished,
} from "../src/coordinator.js";
import {
  actionReason,
  defaultDashboardView,
  detailLines,
  filterDashboard,
  loadDashboard,
  needsAttention,
  type DashboardRow,
} from "../src/dashboard.js";
import { webRow } from "../src/dashboard-web.js";
import { webScript } from "../src/dashboard-web-assets.js";
import {
  readSession,
  recordSessionActivity,
  updateSessionTasks,
  writeSession,
} from "../src/runtime.js";
import { classifySession, type SessionAudit } from "../src/session-audit.js";
import { currentTask, editTasks } from "../src/tasks.js";
import type { Session } from "../src/types.js";
import { testParts } from "./test-parts.js";

const it = testParts(4);
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const currentCli = join(process.cwd(), "dist", "cli.js");
/**
 * Optional previously installed coordinator (see docs/development.md). When
 * set, an extra test checks that it neither crashes on nor reopens an
 * abandoned record and can continue a restored one.
 */
const olderCli = process.env.SESH_COMPAT_CLI;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sesh-abandon-"));
  roots.push(root);
  const runtime = join(root, "runtime");
  const repo = join(root, "repo");
  await mkdir(repo);
  const env = {
    ...process.env,
    SESH_INTEGRATOR_HOME: runtime,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK: "1",
  };
  const git = (args: string[], cwd = repo) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const exec = (args: string[], cwd = repo, cli = currentCli) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    return {
      code: result.status,
      stdout: result.stdout,
      output: result.stdout + result.stderr,
    };
  };
  const run = (args: string[], cwd = repo, code = 0, cli = currentCli) => {
    const result = exec(args, cwd, cli);
    expect(result.code, `${args.join(" ")}\n${result.output}`).toBe(code);
    return result.output;
  };
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.test"]);
  await writeFile(join(repo, "base.txt"), "base\n");
  git(["add", "base.txt"]);
  git(["commit", "-m", "base"]);
  run(["register"]);
  await registerFixtureCheck(runtime);
  const recordPath = (id: string) => join(runtime, "sessions", `${id}.json`);
  const raw = (id: string) => readFile(recordPath(id), "utf8");
  const record = async (id: string) => JSON.parse(await raw(id)) as Session;
  const save = (session: Session) =>
    writeFile(recordPath(session.id), `${JSON.stringify(session, null, 2)}\n`);
  const begin = async (summary: string, cli = currentCli) => {
    const output = run(
      ["begin", "--create-worktree", "--summary", summary],
      repo,
      0,
      cli,
    );
    const id = /Started (session_\S+)/.exec(output)?.[1];
    expect(id, output).toBeTruthy();
    return record(id!);
  };
  const clone = async (
    session: Session,
    suffix: string,
    changes: Partial<Session>,
  ) => {
    const copy = { ...session, ...changes, id: `${session.id}_${suffix}` };
    await save(copy);
    return copy;
  };
  const abandon = (id: string, extra: string[] = [], code = 0) =>
    run(
      ["abandon", "--session", id, "--reason", "Stale test", ...extra],
      repo,
      code,
    );
  /** Git refs and worktrees, which abandon and restore must never change. */
  const gitState = () => [
    git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    git(["worktree", "list", "--porcelain"]),
  ];
  return {
    root,
    runtime,
    repo,
    env,
    git,
    exec,
    run,
    raw,
    record,
    save,
    begin,
    clone,
    abandon,
    gitState,
  };
}

/** Every path, type, size, mtime and content hash under the given roots. */
async function snapshot(paths: string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      result[path] = `link ${await readlink(path)}`;
    } else if (entry.isDirectory()) {
      result[path] = `dir ${entry.mtimeMs}`;
      for (const name of (await readdir(path)).sort())
        await walk(join(path, name));
    } else {
      const hash = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      result[path] = `file ${entry.size} ${entry.mtimeMs} ${hash}`;
    }
  };
  for (const path of paths) await walk(path);
  return result;
}

it("shows the audit, abandons only the record and lists the session separately", async () => {
  const f = await fixture();
  const stale = await f.begin("Stale task");
  const other = await f.begin("Other task");
  const gitBefore = f.gitState();
  const filesBefore = await snapshot([stale.worktreePath, f.repo]);
  const before = await f.record(stale.id);

  const output = f.run([
    "abandon",
    "--session",
    stale.id,
    "--reason",
    "Superseded by the other task",
  ]);
  expect(output).toContain("Session audit before abandoning");
  expect(output).toMatch(new RegExp(`${stale.id}  \\[empty\\]`));
  expect(output).toContain("    - worktree clean");
  expect(output).toContain(`Abandoned ${stale.id} at `);
  expect(output).toContain("(was active, bucket empty)");
  expect(output).toContain(`restore: seshx restore --session ${stale.id}`);
  expect(output.indexOf("[empty]")).toBeLessThan(output.indexOf("Abandoned "));

  const saved = await f.record(stale.id);
  expect(saved.status).toBe("abandoned");
  expect(saved.abandonment).toMatchObject({
    reason: "Superseded by the other task",
    previousStatus: "active",
    bucket: "empty",
  });
  expect(saved.abandonment!.evidence).toContain("worktree clean");
  expect(saved.abandonment!.includedUnsaved).toBeUndefined();
  expect(Date.parse(saved.abandonment!.abandonedAt)).toBeGreaterThanOrEqual(
    Date.parse(before.lastActivityAt!),
  );
  // The heartbeat keeps the pre-abandon idle evidence.
  expect(saved.lastActivityAt).toBe(before.lastActivityAt);
  expect(unfinished(saved)).toBe(false);
  // Branch, worktree, commits and files are untouched.
  expect(f.gitState()).toEqual(gitBefore);
  expect(await snapshot([stale.worktreePath, f.repo])).toEqual(filesBefore);

  const status = f.run(["status"]);
  const [open, closed] = status.split("\nAbandoned sessions: ");
  expect(open).toContain("Sessions: 1\n");
  expect(open).toContain(other.id);
  expect(open).not.toContain(stale.id);
  expect(closed).toMatch(/^1 \(terminal;/);
  expect(closed).toContain(`${stale.id}  abandoned`);
  expect(closed).toContain("abandon reason: Superseded by the other task");
  expect(closed).toContain(`restore: seshx restore --session ${stale.id}`);
  const detail = f.run(["status", "--session", stale.id]);
  expect(detail).toContain("abandoned: ");
  expect(detail).toContain("abandon evidence: worktree clean");
  expect(detail).not.toContain("Abandoned sessions:");

  const audit = JSON.parse(f.run(["sessions", "audit", "--json"]));
  expect(audit.sessions.map((row: SessionAudit) => row.sessionId)).toEqual([
    other.id,
  ]);

  // Lifecycle and checklist commands refuse it and never reopen it.
  const recorded = await f.raw(stale.id);
  await writeFile(join(stale.worktreePath, "late.txt"), "late\n");
  f.git(["add", "late.txt"], stale.worktreePath);
  for (const args of [
    ["commit", "--message", "late"],
    ["validate"],
    ["integrate", "--summary", "late", "--rollout", "none"],
    ["finish", "--no-changes", "--summary", "late"],
    ["tasks", "add", "--title", "late"],
    ["resume", "--session", stale.id],
    ["validate", "--session", stale.id],
  ]) {
    const output = f.run(args, stale.worktreePath, 1);
    expect(output, args.join(" ")).toMatch(
      /abandoned|not resumable \(abandoned\)/,
    );
  }
  expect(f.run(["tasks", "list"], stale.worktreePath)).toContain(
    "Current: Abandoned",
  );
  expect(await f.raw(stale.id)).toBe(recorded);
  expect(f.git(["rev-parse", stale.branch])).toBe(stale.startCommit);
  // Repeating is refused.
  expect(f.abandon(stale.id, [], 1)).toContain("already abandoned");
  expect(await f.raw(stale.id)).toBe(recorded);
});

it("refuses sessions in lifecycle or recovery state, holding a lock, or finished", async () => {
  const f = await fixture();
  const base = await f.begin("Base");
  const locks = join(f.runtime, "locks");
  const lockOwner = (sessionId: string) => ({
    pid: process.pid,
    hostname: hostname(),
    sessionId,
    acquiredAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
  });
  // A readable manifest lets the compatibility preflight pass, so the
  // archived bundle itself is what abandon refuses.
  const bundle = join(f.runtime, "recovery-bundles", "attempt");
  await mkdir(bundle, { recursive: true });
  await writeFile(join(bundle, "manifest.json"), '{"version":1}\n');
  const cases: [Session, RegExp][] = [
    [
      await f.clone(base, "ready", {
        status: "ready",
        readyCommit: base.startCommit,
      }),
      /status is ready/,
    ],
    [await f.clone(base, "review", { status: "needs_review" }), /needs_review/],
    [
      await f.clone(base, "validation", { status: "validation_pending" }),
      /validation_pending/,
    ],
    [
      await f.clone(base, "promotion", { status: "promotion_pending" }),
      /promotion_pending/,
    ],
    [
      await f.clone(base, "waiting", { waitingForLock: true }),
      /waiting for the repository lock/,
    ],
    [
      await f.clone(base, "merge", { recoveryPhase: "merge" }),
      /recovery phase merge/,
    ],
    [
      await f.clone(base, "bundle", {
        recoveryBundle: {
          version: 1,
          attemptId: "attempt",
          path: bundle,
          manifestHash: "hash",
          state: "archived",
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      }),
      /archived recovery bundle/,
    ],
    [
      await f.clone(base, "succeeded", { status: "succeeded" }),
      /already finished \(succeeded\)/,
    ],
    [
      await f.clone(base, "nochange", { status: "no_changes" }),
      /already finished \(no_changes\)/,
    ],
  ];
  // A session holding the repository lock, and one whose record is locked.
  const repoLocked = await f.clone(base, "repolock", {});
  const repoLock = join(locks, `${base.repositoryId}.lock`);
  await writeFile(repoLock, JSON.stringify(lockOwner(repoLocked.id)));
  cases.push([repoLocked, /holds repository lock/]);
  const recordLocked = await f.clone(base, "recordlock", {});
  const recordLock = join(locks, `session-record-${recordLocked.id}`);
  await writeFile(recordLock, JSON.stringify(lockOwner(recordLocked.id)));
  cases.push([recordLocked, /session record lock present/]);

  const gitBefore = f.gitState();
  for (const [session, reason] of cases) {
    const before = await f.raw(session.id);
    const output = f.abandon(session.id, ["--include-unsaved"], 1);
    expect(output, session.id).toMatch(reason);
    expect(output, session.id).toMatch(/Refusing to abandon|already finished/);
    expect(await f.raw(session.id), session.id).toBe(before);
  }
  // Locks are left exactly as found.
  expect(JSON.parse(await readFile(repoLock, "utf8")).sessionId).toBe(
    repoLocked.id,
  );
  expect(JSON.parse(await readFile(recordLock, "utf8")).sessionId).toBe(
    recordLocked.id,
  );
  expect(f.gitState()).toEqual(gitBefore);

  // Argument and reason validation never touch the record.
  const before = await f.raw(base.id);
  for (const args of [
    ["abandon", "--session", base.id],
    ["abandon", "--reason", "x"],
    ["abandon", "--session", base.id, "--reason", "   "],
    ["abandon", "--session", base.id, "--reason", "two\nlines"],
    ["abandon", "--session", base.id, "--reason", "x".repeat(501)],
    ["abandon", "--session", base.id, "--reason", "x", "--force"],
    ["abandon", "--session", "session_unknown", "--reason", "x"],
    ["abandon", "--session", "../escape", "--reason", "x"],
    ["restore"],
    ["restore", "--session", base.id],
  ])
    expect(f.exec(args).code, args.join(" ")).toBe(1);
  expect(await f.raw(base.id)).toBe(before);
  expect(() => validateAbandonReason(" ok ")).not.toThrow();
});

it("BYT-249: --cancelled closes a cancelled ticket's session and releases the lock and queue entry its dead process left", async () => {
  const f = await fixture();
  const base = await f.begin("BYT-218: Cancelled work");
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const owner = (sessionId: string, pid: number) =>
    JSON.stringify({
      pid,
      hostname: hostname(),
      sessionId,
      acquiredAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
    });
  const repoLock = join(f.runtime, "locks", `${base.repositoryId}.lock`);
  const queue = process.env.SESH_BUILD_QUEUE_HOME!;
  await mkdir(join(queue, "entries"), { recursive: true });
  const entry = "00000000-0000-4000-8000-000000000249";
  const entryPath = join(queue, "entries", `${entry}.json`);

  // A live lock owner is never touched, needs_review or not.
  const live = await f.clone(base, "live", { status: "needs_review" });
  await writeFile(repoLock, owner(live.id, process.pid));
  const before = await f.raw(live.id);
  expect(
    f.run(
      [
        "abandon",
        "--session",
        live.id,
        "--cancelled",
        "--reason",
        "BYT-218 was cancelled",
      ],
      f.repo,
      1,
    ),
  ).toMatch(/holds the repository lock and its process \d+ .* may still run/);
  expect(await f.raw(live.id)).toBe(before);
  expect(JSON.parse(await readFile(repoLock, "utf8")).pid).toBe(process.pid);

  // Its dead process left the lock and a running build-queue entry.
  const review = await f.clone(base, "review", {
    status: "needs_review",
    readyCommit: base.startCommit,
  });
  await writeFile(repoLock, owner(review.id, dead));
  await writeFile(
    entryPath,
    JSON.stringify({
      version: 1,
      id: entry,
      pid: dead,
      hostname: hostname(),
      sessionId: review.id,
      cwd: review.worktreePath,
      label: "validate",
      state: "running",
      queuedAt: new Date(0).toISOString(),
    }),
  );
  await writeFile(join(review.worktreePath, "draft.txt"), "kept\n");
  const output = f.run([
    "abandon",
    "--session",
    review.id,
    "--cancelled",
    "--reason",
    "BYT-218 was cancelled",
  ]);
  expect(output).toContain(`Abandoned ${review.id} at `);
  expect(output).toContain("(was needs_review,");
  expect(output).toContain(
    `cleanup: Removed stale lock ${repoLock} of ${review.id} (ticket BYT-218, session abandoned; dead pid ${dead}`,
  );
  expect(output).toContain(
    `cleanup: Released build queue entry ${entry} (validate; session ${review.id}, ticket BYT-218, session abandoned; dead pid ${dead})`,
  );
  const saved = await f.record(review.id);
  expect(saved.status).toBe("abandoned");
  expect(saved.abandonment).toMatchObject({
    reason: "BYT-218 was cancelled",
    previousStatus: "needs_review",
    includedUnsaved: true,
  });
  await expect(lstat(repoLock)).rejects.toThrow();
  await expect(lstat(entryPath)).rejects.toThrow();
  // Its branch, worktree and unsaved file stay.
  expect(await readFile(join(review.worktreePath, "draft.txt"), "utf8")).toBe(
    "kept\n",
  );
});

/**
 * BYT-260: a cancelled ticket's session as BYT-218's was left: a validated
 * staging commit on the staging branch, the target moved on, and a local
 * target recovery stopped mid-merge in its own recovery worktree.
 */
async function stagedCancellation(f: Awaited<ReturnType<typeof fixture>>) {
  const base = await f.begin("BYT-218: Cancelled work");
  await writeFile(join(base.worktreePath, "feature.txt"), "feature\n");
  f.git(["add", "feature.txt"], base.worktreePath);
  f.git(["commit", "-m", "feature"], base.worktreePath);
  const ready = f.git(["rev-parse", "HEAD"], base.worktreePath);
  const staging = "sesh-integrator/integration";
  const staged = f.git([
    "commit-tree",
    `${ready}^{tree}`,
    "-p",
    base.startCommit,
    "-p",
    ready,
    "-m",
    `Integrate ${base.id}`,
  ]);
  f.git(["branch", "-f", staging, staged]);
  // The target moved on after the staging commit was made.
  await writeFile(join(f.repo, "later.txt"), "later\n");
  f.git(["add", "later.txt"]);
  f.git(["commit", "-m", "later"]);
  const target = f.git(["rev-parse", "main"]);
  const recovery = join(f.root, "recovery", base.id, "local-1");
  f.git(["worktree", "add", "--detach", recovery, staged]);
  f.git(["merge", "--no-ff", "--no-commit", "main"], recovery);
  const bundle = join(f.runtime, "recovery-bundles", base.id, "attempt");
  await mkdir(bundle, { recursive: true });
  await writeFile(join(bundle, "manifest.json"), '{"version":1}\n');
  const session = await f.clone(base, "staged", {
    status: "needs_review",
    readyCommit: ready,
    integratedCommit: staged,
    targetBranch: "main",
    targetCommitBeforeIntegration: base.startCommit,
    recoveryPhase: "local_target",
    localTargetRecovery: {
      baseCommit: staged,
      targetCommit: target,
      stagingBefore: staged,
      worktree: recovery,
    },
    integrationWorktreePath: recovery,
    integrationWorktreeDetached: true,
    recoveryBundle: {
      version: 1,
      attemptId: "attempt",
      path: bundle,
      manifestHash: "hash",
      state: "open",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  });
  const repoLock = join(f.runtime, "locks", `${base.repositoryId}.lock`);
  const shared = join(f.runtime, "worktrees", base.repositoryId);
  const owner = (sessionId: string, pid: number) =>
    JSON.stringify({
      pid,
      hostname: hostname(),
      sessionId,
      acquiredAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
    });
  const cancel = (code = 0) =>
    f.run(
      [
        "abandon",
        "--session",
        session.id,
        "--cancelled",
        "--reason",
        "BYT-218 was cancelled",
      ],
      f.repo,
      code,
    );
  return {
    session,
    staging,
    staged,
    target,
    recovery,
    bundle,
    repoLock,
    shared,
    owner,
    cancel,
  };
}

it("BYT-260: --cancelled closes a dead session stopped mid-merge with a staging commit, keeps its recovery data and takes its work off staging", async () => {
  const f = await fixture();
  const c = await stagedCancellation(f);
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
  await writeFile(c.repoLock, c.owner(c.session.id, dead));
  // The shared integration worktree has staging checked out, clean.
  f.git(["worktree", "add", c.shared, c.staging]);

  const output = c.cancel();
  const ref = `refs/sesh-integrator/abandoned/${c.session.id}/staging-${c.staged}`;
  expect(output).toContain(`Abandoned ${c.session.id} at `);
  expect(output).toContain(`kept: recovery bundle ${c.bundle} (open)`);
  expect(output).toContain(
    `kept: recovery worktree ${c.recovery} with its unfinished merge`,
  );
  expect(output).toContain(`kept: staging commit ${c.staged} as ${ref}`);
  expect(output).toContain(
    `cleanup: Moved staging branch ${c.staging} from ${c.staged} back to main at ${c.target}`,
  );
  expect(output).toContain(
    `cleanup: Removed stale lock ${c.repoLock} of ${c.session.id} (ticket BYT-218, session abandoned; dead pid ${dead}`,
  );
  const saved = await f.record(c.session.id);
  expect(saved.status).toBe("abandoned");
  expect(saved.abandonment).toMatchObject({ previousStatus: "needs_review" });
  // The lock is released, and staging no longer carries the cancelled work.
  await expect(lstat(c.repoLock)).rejects.toThrow();
  expect(f.git(["rev-parse", c.staging])).toBe(c.target);
  expect(f.git(["rev-parse", "HEAD"], c.shared)).toBe(c.target);
  expect(f.git(["status", "--porcelain"], c.shared)).toBe("");
  // Recovery data stays: the commit as a ref, the bundle, the merge.
  expect(f.git(["rev-parse", ref])).toBe(c.staged);
  expect(await readFile(join(c.bundle, "manifest.json"), "utf8")).toContain(
    "version",
  );
  expect(f.git(["rev-parse", "MERGE_HEAD"], c.recovery)).toBe(c.target);
  expect(f.git(["rev-parse", "main"])).toBe(c.target);
});

it("BYT-260: --cancelled takes a staging commit off staging under its own lock when no lock was left", async () => {
  const f = await fixture();
  const c = await stagedCancellation(f);
  await f.save({
    ...(await f.record(c.session.id)),
    status: "promotion_pending",
    recoveryPhase: "promotion",
  });
  const output = c.cancel();
  expect(output).toContain("(was promotion_pending,");
  expect(output).toContain(
    `cleanup: Moved staging branch ${c.staging} from ${c.staged} back to main`,
  );
  expect(f.git(["rev-parse", c.staging])).toBe(c.target);
  await expect(lstat(c.repoLock)).rejects.toThrow();
});

it("BYT-260: --cancelled refuses, with a Fix line, when the staging commit shares staging with other work or another session holds the lock", async () => {
  const f = await fixture();
  const c = await stagedCancellation(f);
  const before = await f.raw(c.session.id);

  // Another session's live integration holds the lock: untouched.
  await writeFile(c.repoLock, c.owner("session_other", process.pid));
  const busy = c.cancel(1);
  expect(busy).toContain(
    `Refusing to abandon ${c.session.id}: its staging commit ${c.staged} must be taken off staging branch ${c.staging}, but session_other holds the repository lock`,
  );
  expect(busy).toContain(
    "Nothing was changed.\nFix: Wait for session_other to finish integrating, then rerun this command.",
  );
  expect(JSON.parse(await readFile(c.repoLock, "utf8")).sessionId).toBe(
    "session_other",
  );
  await rm(c.repoLock);

  // Later staging work built on its commit.
  const later = f.git([
    "commit-tree",
    `${c.staged}^{tree}`,
    "-p",
    c.staged,
    "-m",
    "Integrate later",
  ]);
  f.git(["branch", "-f", c.staging, later]);
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
  await writeFile(c.repoLock, c.owner(c.session.id, dead));
  const refused = c.cancel(1);
  expect(refused).toContain(
    `has later work built on its staging commit ${c.staged}`,
  );
  expect(refused).toMatch(
    /Nothing was changed\.\nFix: Run seshx status, finish the sessions integrated after it/,
  );
  expect(await f.raw(c.session.id)).toBe(before);
  expect(f.git(["rev-parse", c.staging])).toBe(later);
  expect(JSON.parse(await readFile(c.repoLock, "utf8")).pid).toBe(dead);
  expect(f.git(["rev-parse", "MERGE_HEAD"], c.recovery)).toBe(c.target);
  expect(f.git(["for-each-ref", "refs/sesh-integrator/abandoned"])).toBe("");

  // Another unfinished session's merge in the shared integration worktree.
  f.git(["branch", "-f", c.staging, c.staged]);
  f.git(["worktree", "add", c.shared, c.staging]);
  await writeFile(join(c.shared, "other.txt"), "other\n");
  f.git(["add", "other.txt"], c.shared);
  f.git(["commit", "-m", "other"], c.shared);
  const otherReady = f.git(["rev-parse", "HEAD"], c.shared);
  f.git(["reset", "--hard", c.staged], c.shared);
  f.git(["merge", "--no-ff", "--no-commit", otherReady], c.shared);
  const other = await f.clone(c.session, "other", {
    status: "needs_review",
    readyCommit: otherReady,
    integratedCommit: undefined,
    integrationWorktreePath: c.shared,
  });
  const merging = c.cancel(1);
  expect(merging).toContain(
    `MERGE_HEAD ${otherReady} is the ready commit of unfinished session ${other.id}`,
  );
  expect(merging).toContain(
    "Nothing was changed.\nFix: Finish or resume the unfinished session named above first, then rerun this command.",
  );
  expect(await f.raw(c.session.id)).toBe(before);
  expect(f.git(["rev-parse", "MERGE_HEAD"], c.shared)).toBe(otherReady);
  expect(f.git(["rev-parse", c.staging])).toBe(c.staged);
  expect(JSON.parse(await readFile(c.repoLock, "utf8")).pid).toBe(dead);
});

/**
 * BYT-262: BYT-218's shape. The session was integrated, the target moved, and
 * it was re-integrated on top of its own earlier integration commit, then
 * cancelled with a dead lock owner. `underneath` names the session whose
 * integration commit sits below the latest one.
 */
async function reintegratedCancellation(
  f: Awaited<ReturnType<typeof fixture>>,
  underneath?: string,
) {
  const base = await f.begin("BYT-218: Cancelled work");
  const id = `${base.id}_staged`;
  await writeFile(join(base.worktreePath, "feature.txt"), "feature\n");
  f.git(["add", "feature.txt"], base.worktreePath);
  f.git(["commit", "-m", "feature"], base.worktreePath);
  const ready = f.git(["rev-parse", "HEAD"], base.worktreePath);
  const staging = "sesh-integrator/integration";
  const first = f.git([
    "commit-tree",
    `${ready}^{tree}`,
    "-p",
    base.startCommit,
    "-p",
    ready,
    "-m",
    `Integrate ${underneath ?? id}: BYT-218: Cancelled work`,
  ]);
  // The target moved on, and the session was integrated again on top.
  await writeFile(join(f.repo, "later.txt"), "later\n");
  f.git(["add", "later.txt"]);
  f.git(["commit", "-m", "later"]);
  const target = f.git(["rev-parse", "main"]);
  const staged = f.git([
    "commit-tree",
    `${target}^{tree}`,
    "-p",
    first,
    "-p",
    target,
    "-m",
    `Integrate ${id}: BYT-218: Cancelled work`,
  ]);
  f.git(["branch", "-f", staging, staged]);
  const bundle = join(f.runtime, "recovery-bundles", id, "attempt");
  await mkdir(bundle, { recursive: true });
  await writeFile(join(bundle, "manifest.json"), '{"version":1}\n');
  const session = await f.clone(base, "staged", {
    status: "needs_review",
    readyCommit: ready,
    integratedCommit: staged,
    targetBranch: "main",
    targetCommitBeforeIntegration: base.startCommit,
    recoveryPhase: "promotion",
    recoveryBundle: {
      version: 1,
      attemptId: "attempt",
      path: bundle,
      manifestHash: "hash",
      state: "open",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  });
  const repoLock = join(f.runtime, "locks", `${base.repositoryId}.lock`);
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
  await writeFile(
    repoLock,
    JSON.stringify({
      pid: dead,
      hostname: hostname(),
      sessionId: session.id,
      acquiredAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
    }),
  );
  const cancel = (code = 0) =>
    f.run(
      [
        "abandon",
        "--session",
        session.id,
        "--cancelled",
        "--reason",
        "BYT-218 was cancelled",
      ],
      f.repo,
      code,
    );
  return { session, staging, staged, target, bundle, repoLock, dead, cancel };
}

it("BYT-262: --cancelled takes a re-integrated session off staging when only its own earlier integration sits underneath", async () => {
  const f = await fixture();
  const c = await reintegratedCancellation(f);
  const output = c.cancel();
  const ref = `refs/sesh-integrator/abandoned/${c.session.id}/staging-${c.staged}`;
  expect(output).toContain(`Abandoned ${c.session.id} at `);
  expect(output).toContain(`kept: recovery bundle ${c.bundle} (open)`);
  expect(output).toContain(
    `cleanup: Moved staging branch ${c.staging} from ${c.staged} back to main at ${c.target}`,
  );
  expect(output).toContain(
    `cleanup: Removed stale lock ${c.repoLock} of ${c.session.id} (ticket BYT-218, session abandoned; dead pid ${c.dead}`,
  );
  expect((await f.record(c.session.id)).status).toBe("abandoned");
  await expect(lstat(c.repoLock)).rejects.toThrow();
  expect(f.git(["rev-parse", c.staging])).toBe(c.target);
  expect(f.git(["rev-parse", ref])).toBe(c.staged);
  expect(await readFile(join(c.bundle, "manifest.json"), "utf8")).toContain(
    "version",
  );
  expect(f.git(["rev-parse", "main"])).toBe(c.target);
});

it("BYT-262: --cancelled still refuses when another session's integration sits underneath", async () => {
  const f = await fixture();
  const c = await reintegratedCancellation(f, "session_other");
  const before = await f.raw(c.session.id);
  const refused = c.cancel(1);
  expect(refused).toContain(
    `Refusing to abandon ${c.session.id}: its staging commit ${c.staged} sits on earlier staging work that is not on main yet`,
  );
  expect(refused).toMatch(
    /Nothing was changed\.\nFix: Run seshx status, finish the sessions integrated before it/,
  );
  expect(await f.raw(c.session.id)).toBe(before);
  expect(f.git(["rev-parse", c.staging])).toBe(c.staged);
  expect(JSON.parse(await readFile(c.repoLock, "utf8")).pid).toBe(c.dead);
  expect(f.git(["for-each-ref", "refs/sesh-integrator/abandoned"])).toBe("");
});

it("requires --include-unsaved for uncommitted or unintegrated work", async () => {
  const f = await fixture();
  const dirty = await f.begin("Dirty");
  await writeFile(join(dirty.worktreePath, "draft.txt"), "draft\n");
  const committed = await f.begin("Committed");
  await writeFile(join(committed.worktreePath, "feature.txt"), "feature\n");
  f.git(["add", "feature.txt"], committed.worktreePath);
  f.git(["commit", "-m", "feature"], committed.worktreePath);
  const head = f.git(["rev-parse", committed.branch]);

  for (const [session, evidence] of [
    [dirty, "uncommitted path(s) in worktree: draft.txt"],
    [committed, "commit(s) at"],
  ] as const) {
    const before = await f.raw(session.id);
    const refused = f.abandon(session.id, [], 1);
    expect(refused).toContain("[unsaved work]");
    expect(refused).toContain(evidence);
    expect(refused).toContain("rerun with --include-unsaved");
    expect(await f.raw(session.id)).toBe(before);

    const output = f.abandon(session.id, ["--include-unsaved"]);
    expect(output).toContain("(was active, bucket unsaved)");
    const saved = await f.record(session.id);
    expect(saved.status).toBe("abandoned");
    expect(saved.abandonment).toMatchObject({
      bucket: "unsaved",
      includedUnsaved: true,
    });
    expect(saved.abandonment!.evidence.join("\n")).toContain(evidence);
  }
  // The unsaved work itself stays exactly where it was.
  expect(await readFile(join(dirty.worktreePath, "draft.txt"), "utf8")).toBe(
    "draft\n",
  );
  expect(f.git(["status", "--porcelain"], dirty.worktreePath)).toBe(
    "?? draft.txt",
  );
  expect(f.git(["rev-parse", committed.branch])).toBe(head);
});

it("rechecks under the record lock and rejects stale saves of an abandoned session", async () => {
  const f = await fixture();
  vi.stubEnv("SESH_INTEGRATOR_HOME", f.runtime);
  const session = await f.begin("Recheck");
  const preview = {
    session,
    audit: await classifySession(session),
  };
  // Activity after the preview, here a checklist edit, makes it stale.
  f.run(["tasks", "add", "--title", "Plan", "--session", session.id]);
  const edited = await f.raw(session.id);
  const refusal = await abandonSession(session.id, {
    reason: "Stale",
    preview,
  }).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(AbandonRefusal);
  expect((refusal as Error).message).toContain(
    "changed after it was inspected",
  );
  expect(await f.raw(session.id)).toBe(edited);

  // Without a supplied preview the current state is inspected and used.
  const snapshot = (await readSession(session.id))!;
  const { session: abandoned, audit } = await abandonSession(session.id, {
    reason: "Stale",
  });
  expect(abandoned.status).toBe("abandoned");
  expect(audit.bucket).toBe("other");
  expect(abandoned.abandonment!.bucket).toBe("other");
  const recorded = await f.raw(session.id);

  // A lifecycle save from a stale snapshot cannot reopen it, a heartbeat is
  // skipped, checklist edits are refused, and nothing else can abandon it.
  await expect(writeSession({ ...snapshot })).rejects.toThrow(
    `seshx restore --session ${session.id}`,
  );
  expect((await recordSessionActivity(session.id))?.status).toBe("abandoned");
  await expect(
    updateSessionTasks(session.id, (tasks) =>
      editTasks(tasks, { action: "add", titles: ["Late"] }),
    ),
  ).rejects.toThrow("was abandoned");
  expect(await f.raw(session.id)).toBe(recorded);
  const other = await f.begin("Other");
  await expect(writeSession({ ...other, status: "abandoned" })).rejects.toThrow(
    "only with seshx abandon",
  );
  expect((await f.record(other.id)).status).toBe("active");

  // Abandoned sessions no longer count for coordinator compatibility checks.
  const incompatible = {
    ...abandoned,
    coordinator: { ...abandoned.coordinator!, stateContract: 99 },
  };
  await f.save(incompatible);
  await expect(preflightRuntimeCompatibility()).resolves.toBeUndefined();
  await f.save({ ...incompatible, status: "active" });
  await expect(preflightRuntimeCompatibility()).rejects.toThrow(
    "Incompatible session",
  );
  await f.save(abandoned);
});

it("restores an abandoned session to active and continues its lifecycle", async () => {
  const f = await fixture();
  const session = await f.begin("Restorable");
  f.run(["tasks", "add", "--title", "Implement", "--session", session.id]);
  f.abandon(session.id);
  const abandoned = await f.record(session.id);
  const gitBefore = f.gitState();

  const output = f.run(["restore", "--session", session.id], f.root);
  expect(output).toContain(`Restored ${session.id} to active.`);
  expect(output).toContain("reason: Stale test");
  expect(output).toContain(`Continue task in: ${session.worktreePath}`);
  const restored = await f.record(session.id);
  expect(restored.status).toBe("active");
  expect(restored.abandonment).toBeUndefined();
  expect(restored.abandonmentHistory).toEqual([
    { ...abandoned.abandonment, restoredAt: restored.lastActivityAt },
  ]);
  expect(Date.parse(restored.lastActivityAt!)).toBeGreaterThan(
    Date.parse(abandoned.lastActivityAt!),
  );
  expect(restored.tasks).toEqual(abandoned.tasks);
  expect(f.gitState()).toEqual(gitBefore);
  expect(f.run(["status", "--session", session.id])).toContain("restored: ");
  // Restoring again is refused.
  expect(f.run(["restore", "--session", session.id], f.repo, 1)).toContain(
    "Only an abandoned session can be restored",
  );

  // A restore never takes over a worktree another unfinished session uses.
  const claimed = await f.clone(abandoned, "claimed", {});
  const claimedBefore = await f.raw(claimed.id);
  expect(f.run(["restore", "--session", claimed.id], f.repo, 1)).toContain(
    `now belongs to unfinished session ${session.id}`,
  );
  expect(await f.raw(claimed.id)).toBe(claimedBefore);

  // The restored session finishes its normal lifecycle.
  await writeFile(join(session.worktreePath, "feature.txt"), "feature\n");
  f.git(["add", "feature.txt"], session.worktreePath);
  f.run(
    ["tasks", "update", "1", "--status", "completed"],
    session.worktreePath,
  );
  f.run(["commit", "--message", "Feature"], session.worktreePath);
  f.run(["validate"], session.worktreePath);
  f.run(
    ["integrate", "--summary", "Feature done", "--rollout", "none"],
    session.worktreePath,
  );
  expect((await f.record(session.id)).status).toBe("succeeded");
  expect(f.git(["show", "main:feature.txt"])).toBe("feature");
}, 60000);

// Five session starts plus four validation and integration cycles exceeded
// 120 seconds on Windows. Use the standard Windows Git fixture budget there.
const recoveryTimeout = process.platform === "win32" ? 180_000 : 120_000;

it(
  "closes a conflicted session superseded by a re-land and restores its recovery",
  async () => {
    const f = await fixture();
    await writeFile(
      join(f.repo, "TASKS.json"),
      JSON.stringify({ tasks: [{ id: "T-1", status: "ready" }] }),
    );
    f.git(["add", "TASKS.json"]);
    f.git(["commit", "-m", "tasks"]);
    const change = async (
      worktree: string,
      contents: string,
      message: string,
    ) => {
      await writeFile(join(worktree, "base.txt"), contents);
      f.git(["add", "base.txt"], worktree);
      f.run(["commit", "--message", message], worktree);
      f.run(["validate"], worktree);
    };
    const integrate = (worktree: string, followUp: string, code = 0) =>
      f.run(
        [
          "integrate",
          "--summary",
          "done",
          "--rollout",
          "manual",
          "--follow-up",
          followUp,
        ],
        worktree,
        code,
      );
    const other = await f.begin("Other");
    const original = await f.begin("Original");
    await change(other.worktreePath, "other\n", "Other");
    await change(original.worktreePath, "original\n", "Original");
    integrate(other.worktreePath, "T-1: Other rollout");
    integrate(original.worktreePath, "T-1: Configure the original rollout", 1);
    const conflicted = await f.record(original.id);
    expect(conflicted).toMatchObject({
      status: "needs_review",
      awaitingConflictResolution: true,
    });
    expect(conflicted.recoveryBundle?.state).toBe("open");
    // The work is re-landed by a new session instead of resuming the conflict.
    const reland = await f.begin("Re-land original");
    await change(reland.worktreePath, "other\noriginal\n", "Re-land");
    integrate(reland.worktreePath, "T-1: Configure the re-landed rollout");
    const relanded = await f.record(reland.id);
    expect(relanded.status).toBe("succeeded");

    // Plain abandon still refuses recovery state and points at the option.
    expect(f.abandon(original.id, [], 1)).toContain(
      "close it with --superseded-by <session-id>",
    );
    // Only a promoted session in this repository whose commit is on the
    // target supersedes it; staging or promotion state is never closed.
    const notOnTarget = await f.clone(relanded, "offtarget", {
      promotedCommit: conflicted.readyCommit!,
    });
    const staged = await f.clone(conflicted, "staged", {
      integratedCommit: relanded.promotedCommit!,
    });
    const pending = await f.clone(conflicted, "pending", {
      status: "promotion_pending",
    });
    const refusals: [string, string, RegExp][] = [
      [original.id, original.id, /cannot supersede itself/],
      [original.id, "session_unknown", /does not exist/],
      [original.id, notOnTarget.id, /is not reachable from target main/],
      [staged.id, reland.id, /staging or promotion state/],
      [pending.id, reland.id, /status is promotion_pending/],
    ];
    const activeRefusal = await f.begin("Unfinished");
    refusals.push([original.id, activeRefusal.id, /is active/]);
    const gitBefore = f.gitState();
    const recoveryBefore = await snapshot([
      conflicted.integrationWorktreePath!,
    ]);
    for (const [id, by, reason] of refusals) {
      const before = await f.raw(id);
      const output = f.run(
        ["abandon", "--session", id, "--superseded-by", by],
        f.repo,
        1,
      );
      expect(output, `${id} by ${by}`).toMatch(reason);
      expect(await f.raw(id)).toBe(before);
    }
    expect(
      f.exec(["abandon", "--all", "--superseded-by", reland.id]).code,
    ).toBe(1);
    // The refused clones share the original worktree; drop them so restore
    // later is not blocked by another unfinished claimant.
    for (const clone of [staged, pending, notOnTarget])
      await rm(join(f.runtime, "sessions", `${clone.id}.json`));

    const output = f.run(
      ["abandon", "--session", original.id, "--superseded-by", reland.id],
      f.root,
    );
    expect(output).toContain(`Abandoned ${original.id} at `);
    expect(output).toContain("(was needs_review, bucket lifecycle)");
    expect(output).toContain(`reason: Superseded by ${reland.id}`);
    expect(output).toContain(
      `superseded by: ${reland.id} (promoted ${relanded.promotedCommit}, reachable from main at `,
    );
    expect(output).toContain(
      `recovery bundle kept: ${conflicted.recoveryBundle!.path} (open)`,
    );
    expect(output).toContain("    - T-1: Configure the original rollout");
    expect(output).toContain(
      `restore: seshx restore --session ${original.id} (returns it to needs_review)`,
    );
    const closed = await f.record(original.id);
    expect(closed.status).toBe("abandoned");
    expect(closed.abandonment).toMatchObject({
      previousStatus: "needs_review",
      supersededBy: {
        sessionId: reland.id,
        promotedCommit: relanded.promotedCommit,
        targetBranch: "main",
      },
    });
    expect(unfinished(closed)).toBe(false);
    // Only the record changed: refs, worktrees and the preserved merge stay.
    expect(f.gitState()).toEqual(gitBefore);
    expect(await snapshot([conflicted.integrationWorktreePath!])).toEqual(
      recoveryBefore,
    );
    const status = f.run(["status", "--session", original.id]);
    expect(status).toContain(`superseded by: ${reland.id}`);
    expect(status).toContain(
      `Outcome: Abandoned at ${closed.abandonment!.abandonedAt} from needs_review; superseded by ${reland.id}`,
    );
    expect(status).not.toContain("resumable conflict");
    expect(status).not.toContain("Manual follow-up:");
    expect(
      f.run(["resume", "--session", original.id], original.worktreePath, 1),
    ).toMatch(/abandoned/);
    // A later session still integrates normally.
    const later = await f.begin("Later");
    await writeFile(join(later.worktreePath, "later.txt"), "later\n");
    f.git(["add", "later.txt"], later.worktreePath);
    f.run(["commit", "--message", "Later"], later.worktreePath);
    f.run(["validate"], later.worktreePath);
    f.run(
      ["integrate", "--summary", "later", "--rollout", "none"],
      later.worktreePath,
    );
    expect(f.git(["show", "main:base.txt"])).toBe("other\noriginal");

    // Restore returns the exact recovery state for resume.
    const restored = f.run(["restore", "--session", original.id], f.root);
    expect(restored).toContain(`Restored ${original.id} to needs_review.`);
    expect(restored).toContain(
      `continue it with seshx resume --session ${original.id}`,
    );
    const reopened = await f.record(original.id);
    expect(reopened.status).toBe("needs_review");
    expect(reopened.recoveryBundle).toEqual(conflicted.recoveryBundle);
    expect(reopened.awaitingConflictResolution).toBe(true);
    expect(
      f.run(["resume", "--session", original.id], original.worktreePath, 1),
    ).toContain("Resolve and stage all conflicts before resume");
  },
  recoveryTimeout,
);

it("shows abandoned sessions separately in the dashboards", async () => {
  const f = await fixture();
  vi.stubEnv("SESH_INTEGRATOR_HOME", f.runtime);
  const open = await f.begin("Open");
  const stale = await f.begin("Stale");
  f.abandon(stale.id);
  let rows = await loadDashboard();
  const find = (id: string) => rows.find((row) => row.session?.id === id)!;
  const abandonedRow: DashboardRow = find(stale.id);
  const ids = (filter: (typeof defaultDashboardView)["filter"]) =>
    filterDashboard(rows, { ...defaultDashboardView, filter }).map(
      (row) => row.session?.id,
    );
  expect(ids("abandoned")).toEqual([stale.id]);
  for (const filter of [
    "all",
    "active",
    "completed",
    "review",
    "needs attention",
  ] as const)
    expect(ids(filter), filter).not.toContain(stale.id);
  expect(ids("active")).toEqual([open.id]);
  expect(needsAttention(abandonedRow)).toBe(false);
  expect(currentTask(abandonedRow.session)).toBe("Abandoned");
  for (const action of ["validate", "integrate", "resume"] as const)
    expect(actionReason(abandonedRow, action)).toContain(
      `seshx restore --session ${stale.id}`,
    );
  const details = detailLines(abandonedRow);
  expect(details).toContain("Abandon reason: Stale test");
  expect(details).toContain(`Restore: seshx restore --session ${stale.id}`);
  const web = webRow(abandonedRow);
  expect(web.status).toBe("abandoned");
  expect(web.attention).toBe(false);
  expect(web.next).toContain(`seshx restore --session ${stale.id}`);
  expect(Object.values(web.actions).every((reason) => reason)).toBe(true);
  expect(webScript).toContain('abandoned: "Abandoned"');

  // A repository whose only session is abandoned keeps its empty row.
  f.run(["finish", "--no-changes", "--summary", "Done"], open.worktreePath);
  f.abandon(open.id, [], 1);
  rows = await loadDashboard();
  expect(rows.filter((row) => !row.session)).toHaveLength(0);
  const lonely = await f.clone(await f.record(stale.id), "only", {});
  await rm(join(f.runtime, "sessions", `${open.id}.json`));
  await rm(join(f.runtime, "sessions", `${stale.id}.json`));
  rows = await loadDashboard();
  expect(rows.map((row) => row.session?.id)).toEqual([lonely.id, undefined]);
  expect(ids("all")).toEqual([undefined]);
  expect(ids("abandoned")).toEqual([lonely.id]);
});

it.skipIf(!olderCli)(
  "lets an older coordinator read an abandoned record without reopening it, then continue after restore",
  async () => {
    const f = await fixture();
    const session = await f.begin("Older coordinator task", olderCli!);
    expect(session.coordinator?.cliPath).not.toBe(currentCli);
    f.abandon(session.id);
    const recorded = await f.raw(session.id);
    const older = (args: string[], cwd = session.worktreePath) =>
      f.exec(args, cwd, olderCli!);

    const crashed = /TypeError|ReferenceError|at .*\.js:\d+/;
    // Explicit observation works.
    for (const args of [
      ["status"],
      ["status", "--session", session.id],
      ["tasks", "list", "--session", session.id],
    ]) {
      const result = older(args);
      expect(result.code, `${args.join(" ")}\n${result.output}`).toBe(0);
    }
    expect(older(["status"]).stdout).toContain(`${session.id}  abandoned`);
    // Inferred lookups and the audit may not know the status, but never crash.
    for (const args of [
      ["tasks", "list"],
      ["sessions", "audit"],
    ]) {
      const result = older(args);
      expect(
        result.code === 0 ||
          /Unknown command|session exists/.test(result.output),
        `${args.join(" ")}\n${result.output}`,
      ).toBe(true);
      expect(result.output).not.toMatch(crashed);
    }
    // Mutations are refused without crashing or reopening the session.
    await writeFile(join(session.worktreePath, "late.txt"), "late\n");
    f.git(["add", "late.txt"], session.worktreePath);
    for (const args of [
      ["tasks", "add", "--title", "Late"],
      ["tasks", "add", "--title", "Late", "--session", session.id],
      ["commit", "--message", "Late"],
      ["validate"],
      ["validate", "--session", session.id],
      ["integrate", "--summary", "Late", "--rollout", "none"],
      ["finish", "--no-changes", "--summary", "Late"],
      ["resume"],
      ["resume", "--session", session.id],
    ]) {
      const result = older(args);
      expect(result.code, `${args.join(" ")}\n${result.output}`).toBe(1);
      expect(result.output, args.join(" ")).not.toMatch(crashed);
    }
    // Beginning another task from the launch checkout leaves it alone.
    const next = f.exec(
      ["begin", "--create-worktree", "--summary", "Next"],
      f.repo,
      olderCli!,
    );
    expect(next.code, next.output).toBe(0);
    expect(await f.raw(session.id)).toBe(recorded);
    expect(f.git(["rev-parse", session.branch])).toBe(session.startCommit);

    // After a restore by the current CLI the older coordinator continues it.
    f.run(["restore", "--session", session.id]);
    const commit = older(["commit", "--message", "Late"]);
    expect(commit.code, commit.output).toBe(0);
    const validate = older(["validate"]);
    expect(validate.code, validate.output).toBe(0);
    const integrate = older([
      "integrate",
      "--summary",
      "Late done",
      "--rollout",
      "none",
    ]);
    expect(integrate.code, integrate.output).toBe(0);
    const finished = await f.record(session.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.abandonmentHistory).toHaveLength(1);
    expect(f.git(["show", "main:late.txt"])).toBe("late");
  },
  90000,
);
