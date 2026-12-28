// @slow-test (see docs/development.md, "Test tiers")
import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { testParts } from "./test-parts.js";

const it = testParts(3);

interface Fixture {
  root: string;
  repo: string;
  runtime: string;
  home: string;
  log: string;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** A session whose local target recovery waits for its staged conflict fix. */
interface WaitingRecovery {
  worktree: string;
  recoveryWorktree: string;
  /** The validated result the recovery started from. */
  result: string;
  /** Staging when the recovery started: promoted work only (BYT-314). */
  stagingBefore: string;
  /** The committed target the recovery merges. */
  target: string;
}

const cli =
  process.env.PARALLEL_INTEGRATOR_TEST_CLI ??
  join(process.cwd(), "dist", "cli.js");
const staging = "sesh-integrator/integration";
const temporaryRoots: string[] = [];
const TIMEOUT = 120_000;

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe.sequential("local target recovery after staging moved", () => {
  it.each(["staged resolution", "committed result"])(
    "records the session as integrated when another session promoted its result (%s)",
    async (state) => {
      const fixture = await createFixture();
      const waiting = await waitOnLocalTargetConflict(fixture);
      const promoted = legacyPromotionOfResult(fixture, waiting.result);
      expect(ancestor(fixture, waiting.result, promoted)).toBe(true);
      expect(git(fixture.repo, "rev-parse", staging)).toBe(promoted);
      let committed: string | undefined;
      if (state === "committed result") {
        // An older coordinator committed the result, then failed to advance
        // staging from its stale baseline (incident CH-20261024-B42D42).
        const recovery = waiting.recoveryWorktree;
        const resolved = git(
          recovery,
          "commit-tree",
          git(recovery, "write-tree"),
          "-p",
          waiting.result,
          "-p",
          waiting.target,
          "-m",
          "Local reconciliation snapshot",
        );
        git(recovery, "commit", "-m", "Integrate recovering");
        committed = git(recovery, "rev-parse", "HEAD");
        await updateSession(fixture, waiting.worktree, (session) => {
          session.localTargetRecovery.resolvedCommit = resolved;
          session.localTargetRecovery.resultCommit = committed;
          session.integratedCommit = committed;
          session.awaitingConflictResolution = false;
        });
      }
      const validations = (await validationTrees(fixture)).length;

      const resumed = await runCliOk(fixture, waiting.worktree, ["resume"]);

      expect(resumed.stdout).toContain(
        `main at ${promoted} already contains its validated result ${waiting.result}. Recording the session as integrated through that promotion without a new commit`,
      );
      const session = await sessionFor(fixture, waiting.worktree);
      expect(session.status).toBe("succeeded");
      expect(session.recoveryPhase).toBeUndefined();
      expect(session.integratedCommit).toBe(waiting.result);
      expect(session.promotedCommit).toBe(waiting.result);
      expect(session.localTargetRecovery).toBeUndefined();
      expect(session.localTargetRecoveryHistory.at(-1)).toEqual({
        baseCommit: waiting.result,
        targetCommit: waiting.target,
        stagingBefore: waiting.stagingBefore,
        worktree: waiting.recoveryWorktree,
        ...(committed
          ? {
              resolvedCommit: expect.any(String),
              resultCommit: committed,
            }
          : {}),
      });
      expect(session.recoveryBundle.state).toBe("archived");
      // No new commit, validation or ref movement; the stale attempt stays put.
      expect(git(fixture.repo, "rev-parse", "main")).toBe(promoted);
      expect(git(fixture.repo, "rev-parse", staging)).toBe(promoted);
      expect(await validationTrees(fixture)).toHaveLength(validations);
      if (committed) expect(ancestor(fixture, committed, "main")).toBe(false);
      expect(
        await readFile(join(waiting.recoveryWorktree, "shared.txt"), "utf8"),
      ).toBe("target\ntask\n");
      const audit = await runCliOk(fixture, fixture.repo, ["reconcile"]);
      expect(audit.stdout).toContain(
        "all recorded validated integrations are present on target main",
      );
    },
    TIMEOUT,
  );

  it(
    "restarts reconciliation from staging that moved forward without reaching the target, without delivering it",
    async () => {
      const fixture = await createFixture();
      const waiting = await waitOnLocalTargetConflict(fixture);
      // An older coordinator left another session's unpromoted integration
      // on staging.
      const moved = git(
        fixture.repo,
        "commit-tree",
        `${waiting.stagingBefore}^{tree}`,
        "-p",
        waiting.stagingBefore,
        "-m",
        "Integrate session_other: unpromoted",
      );
      git(fixture.repo, "update-ref", `refs/heads/${staging}`, moved);
      commitFile(fixture.repo, "notes.txt", "notes\n", "notes");
      const target = git(fixture.repo, "rev-parse", "main");
      const validations = (await validationTrees(fixture)).length;

      const restarted = await runCli(fixture, waiting.worktree, ["resume"]);

      expect(restarted.stdout).toContain(
        `moved from ${waiting.stagingBefore} to ${moved} while`,
      );
      expect(restarted.stdout).toContain(
        `restarting local target reconciliation from ${moved} with full validation`,
      );
      // Staging is not merged in, so the target merge conflicts again.
      expect(restarted.code).toBe(1);
      expect(restarted.stderr).toContain(
        "Resolve and stage local target conflicts",
      );
      let session = await sessionFor(fixture, waiting.worktree);
      expect(session.localTargetRecoveryHistory.at(-1)).toMatchObject({
        baseCommit: waiting.result,
        stagingBefore: waiting.stagingBefore,
        targetCommit: waiting.target,
        worktree: waiting.recoveryWorktree,
      });
      expect(session.localTargetRecovery).toMatchObject({
        baseCommit: waiting.result,
        stagingBefore: moved,
        targetCommit: target,
      });
      const rebuilt = session.integrationWorktreePath;
      await writeFile(join(rebuilt, "shared.txt"), "target\ntask\n");
      git(rebuilt, "add", "shared.txt");

      await runCliOk(fixture, waiting.worktree, ["resume"]);

      session = await sessionFor(fixture, waiting.worktree);
      expect(session.status).toBe("succeeded");
      for (const commit of [waiting.result, target])
        expect(ancestor(fixture, commit, session.promotedCommit)).toBe(true);
      expect(ancestor(fixture, moved, session.promotedCommit)).toBe(false);
      expect(git(fixture.repo, "rev-parse", "main")).toBe(
        session.promotedCommit,
      );
      // The restarted merge is validated in full before promotion.
      expect((await validationTrees(fixture)).slice(validations)).toEqual([
        git(fixture.repo, "rev-parse", `${session.promotedCommit}^{tree}`),
      ]);
      expect(
        await readFile(join(waiting.recoveryWorktree, "shared.txt"), "utf8"),
      ).toBe("target\ntask\n");
    },
    TIMEOUT,
  );

  it(
    "finishes the resolved merge when a stopped run left its own lock behind",
    async () => {
      const fixture = await createFixture();
      const waiting = await waitOnLocalTargetConflict(fixture);
      const pending = await sessionFor(fixture, waiting.worktree);
      // The run was stopped mid-recovery: its lock names a PID that is gone.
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

      const resumed = await runCliOk(fixture, waiting.worktree, ["resume"]);

      expect(resumed.stdout).toContain(
        `Removed stale lock ${lockPath} of ${pending.id} (dead pid 99999999`,
      );
      const session = await sessionFor(fixture, waiting.worktree);
      expect(session.status).toBe("succeeded");
      const promoted = git(fixture.repo, "rev-parse", "main");
      expect(session.promotedCommit).toBe(promoted);
      expect(
        git(fixture.repo, "rev-parse", `${promoted}^1`, `${promoted}^2`).split(
          "\n",
        ),
      ).toEqual([waiting.result, waiting.target]);
      expect(git(fixture.repo, "show", `${promoted}:shared.txt`)).toBe(
        "target\ntask",
      );
      expect(await readdir(join(fixture.runtime, "locks"))).not.toContain(
        `${pending.repositoryId}.lock`,
      );
    },
    TIMEOUT,
  );

  it(
    "stops for review when staging no longer contains the recovery baseline",
    async () => {
      const fixture = await createFixture();
      const waiting = await waitOnLocalTargetConflict(fixture);
      // Staging history is then replaced without the recovery's baseline.
      const replacement = git(
        fixture.repo,
        "commit-tree",
        `${waiting.target}^{tree}`,
        "-m",
        "replacement staging",
      );
      git(fixture.repo, "update-ref", `refs/heads/${staging}`, replacement);
      const validations = (await validationTrees(fixture)).length;

      const refused = await runCli(fixture, waiting.worktree, ["resume"]);

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `Staging ${staging} moved to ${replacement}, which no longer contains local target recovery baseline ${waiting.stagingBefore}, and target main at ${waiting.target} does not contain validated result ${waiting.result}`,
      );
      const session = await sessionFor(fixture, waiting.worktree);
      expect(session.status).toBe("needs_review");
      expect(session.recoveryPhase).toBe("local_target");
      expect(session.localTargetRecovery.stagingBefore).toBe(
        waiting.stagingBefore,
      );
      expect(git(fixture.repo, "rev-parse", staging)).toBe(replacement);
      expect(git(fixture.repo, "rev-parse", "main")).toBe(waiting.target);
      expect(await validationTrees(fixture)).toHaveLength(validations);
    },
    TIMEOUT,
  );
});

async function waitOnLocalTargetConflict(
  fixture: Fixture,
): Promise<WaitingRecovery> {
  // A preserved conflict holds the shared integration worktree, so the
  // sessions below integrate in isolated worktrees from the staging tip.
  const first = await addWorktree(fixture, "holder-first");
  const holder = await addWorktree(fixture, "holder");
  await runCliOk(fixture, first, ["begin", "--summary", "holder first"]);
  await runCliOk(fixture, holder, ["begin", "--summary", "holder"]);
  commitFile(first, "holder.txt", "first\n", "holder first");
  commitFile(holder, "holder.txt", "holder\n", "holder");
  await runCliOk(fixture, first, ["integrate", "--summary", "holder first"]);
  expect(
    (await runCli(fixture, holder, ["integrate", "--summary", "holder"])).code,
  ).toBe(1);

  // An uncommitted target file blocks promotion; committing it moves the target.
  const worktree = await addWorktree(fixture, "recovering");
  await runCliOk(fixture, worktree, ["begin", "--summary", "recovering"]);
  commitFile(worktree, "shared.txt", "task\n", "task");
  await writeFile(join(fixture.repo, "shared.txt"), "target\n");
  expect(
    (await runCli(fixture, worktree, ["integrate", "--summary", "recovering"]))
      .code,
  ).toBe(1);
  let session = await sessionFor(fixture, worktree);
  expect(session.status).toBe("promotion_pending");
  const result = session.integratedCommit;
  // The unpromoted result stays off staging.
  const stagingBefore = git(fixture.repo, "rev-parse", staging);
  expect(stagingBefore).toBe(git(fixture.repo, "rev-parse", "main"));
  git(fixture.repo, "add", "shared.txt");
  git(fixture.repo, "commit", "-m", "target work");
  const target = git(fixture.repo, "rev-parse", "main");

  const conflicted = await runCli(fixture, worktree, ["resume"]);
  expect(conflicted.code).toBe(1);
  expect(conflicted.stderr).toContain(
    "Resolve and stage local target conflicts",
  );
  session = await sessionFor(fixture, worktree);
  expect(session.recoveryPhase).toBe("local_target");
  expect(session.localTargetRecovery).toMatchObject({
    baseCommit: result,
    stagingBefore,
    targetCommit: target,
  });
  const recoveryWorktree = session.integrationWorktreePath;
  await writeFile(join(recoveryWorktree, "shared.txt"), "target\ntask\n");
  git(recoveryWorktree, "add", "shared.txt");
  return { worktree, recoveryWorktree, result, stagingBefore, target };
}

/**
 * The state an older coordinator left: another session's delivery carried
 * the waiting result to the target, and staging advanced with it.
 */
function legacyPromotionOfResult(fixture: Fixture, result: string): string {
  try {
    git(fixture.repo, "merge", "--no-ff", "--no-commit", result);
  } catch {
    // The merge repeats the recovery's shared.txt conflict.
  }
  execFileSync(process.execPath, [
    "-e",
    `require('fs').writeFileSync(${JSON.stringify(join(fixture.repo, "shared.txt"))},"target\\ntask\\n")`,
  ]);
  git(fixture.repo, "add", "shared.txt");
  git(fixture.repo, "commit", "-m", "Integrate session_other: legacy");
  const promoted = git(fixture.repo, "rev-parse", "main");
  git(fixture.repo, "update-ref", `refs/heads/${staging}`, promoted);
  return promoted;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "sesh-local-target-test-"));
  temporaryRoots.push(root);
  const fixture: Fixture = {
    root,
    repo: join(root, "repo"),
    runtime: join(root, "runtime"),
    home: join(root, "home"),
    log: join(root, "validation.log"),
  };
  await mkdir(fixture.repo, { recursive: true });
  await mkdir(fixture.home, { recursive: true });
  git(fixture.repo, "init", "-b", "main");
  git(fixture.repo, "config", "user.name", "Test User");
  git(fixture.repo, "config", "user.email", "test@example.com");
  git(fixture.repo, "config", "commit.gpgSign", "false");
  await writeFile(join(fixture.repo, "base.txt"), "base\n");
  git(fixture.repo, "add", "base.txt");
  git(fixture.repo, "commit", "-m", "base");
  await runCliOk(fixture, fixture.repo, ["init"]);
  await runCliOk(fixture, fixture.repo, ["register"]);
  await updateConfig(fixture, (config) => {
    config.repositories[0].integrationValidationCommands = [
      [
        process.execPath,
        "-e",
        `const tree=require('child_process').execFileSync('git',['write-tree'],{encoding:'utf8'});require('fs').appendFileSync(${JSON.stringify(fixture.log)},tree)`,
      ],
    ];
  });
  return fixture;
}

async function addWorktree(fixture: Fixture, branch: string): Promise<string> {
  const path = join(fixture.root, branch);
  git(fixture.repo, "worktree", "add", "-b", branch, path, "main");
  return await realpath(path);
}

function commitFile(
  worktree: string,
  name: string,
  contents: string,
  message: string,
): string {
  execFileSync(process.execPath, [
    "-e",
    `require('fs').writeFileSync(${JSON.stringify(join(worktree, name))},${JSON.stringify(contents)})`,
  ]);
  git(worktree, "add", name);
  git(worktree, "commit", "-m", message);
  return git(worktree, "rev-parse", "HEAD");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function ancestor(fixture: Fixture, commit: string, ref: string): boolean {
  try {
    git(fixture.repo, "merge-base", "--is-ancestor", commit, ref);
    return true;
  } catch {
    return false;
  }
}

/** Trees that integration validation ran on, oldest first. */
async function validationTrees(fixture: Fixture): Promise<string[]> {
  try {
    return (await readFile(fixture.log, "utf8")).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function runCli(
  fixture: Fixture,
  cwd: string,
  args: string[],
): Promise<CliResult> {
  const effective =
    args[0] === "integrate" ? [...args, "--rollout", "none"] : args;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...effective], {
      cwd,
      env: {
        ...process.env,
        PARALLEL_INTEGRATOR_HOME: fixture.runtime,
        PARALLEL_INTEGRATOR_AUDIT_HOME: fixture.home,
        PARALLEL_INTEGRATOR_DOCTOR_HOME: fixture.home,
        PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function runCliOk(
  fixture: Fixture,
  cwd: string,
  args: string[],
): Promise<CliResult> {
  const result = await runCli(fixture, cwd, args);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return result;
}

async function sessionPath(
  fixture: Fixture,
  worktree: string,
): Promise<string> {
  const directory = join(fixture.runtime, "sessions");
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    const session = JSON.parse(await readFile(path, "utf8"));
    if (session.worktreePath === worktree) return path;
  }
  throw new Error(`No session for ${worktree}`);
}

async function sessionFor(fixture: Fixture, worktree: string): Promise<any> {
  return JSON.parse(
    await readFile(await sessionPath(fixture, worktree), "utf8"),
  );
}

async function updateSession(
  fixture: Fixture,
  worktree: string,
  mutate: (session: any) => void,
): Promise<void> {
  const path = await sessionPath(fixture, worktree);
  const session = JSON.parse(await readFile(path, "utf8"));
  mutate(session);
  await writeFile(path, `${JSON.stringify(session, null, 2)}\n`);
}

async function updateConfig(
  fixture: Fixture,
  mutate: (config: any) => void,
): Promise<void> {
  const path = join(fixture.runtime, "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  mutate(config);
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}
