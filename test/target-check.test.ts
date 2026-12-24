import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationFailure, runValidation } from "../src/process.js";

// BYT-444: failing files a session never changed that fail their rerun too
// are run on the target tip, and changed test files run again before handoff.

const roots: string[] = [];
const cli = join(process.cwd(), "dist", "cli.js");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sesh-target-check-"));
  roots.push(root);
  return root;
}

/**
 * A fake test runner that fails `test/shared.test.ts` until the checkout it
 * runs in has `fixed.txt`, the fix another session lands on the target.
 */
async function brokenUntilFixed(root: string): Promise<string> {
  const script = join(root, "runner.mjs");
  await writeFile(
    script,
    [
      `import { existsSync } from "node:fs";`,
      `const files = process.argv.slice(2);`,
      `if (existsSync("fixed.txt")) {`,
      `  for (const file of files) console.log(" ✓ " + file + " (1 test)");`,
      `  console.log(" Test Files  1 passed (1)");`,
      `  process.exit(0);`,
      `}`,
      `console.error(" FAIL  test/shared.test.ts > tickets > renders\\nAssertionError: expected 2 to be 1");`,
      `process.exit(1);`,
    ].join("\n"),
  );
  return script;
}

async function repository(root: string) {
  const repo = join(root, "repo");
  const runtime = join(root, "runtime");
  await mkdir(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "commit.gpgSign", "false");
  await writeFile(join(repo, "base.txt"), "base\n");
  git(repo, "add", "base.txt");
  git(repo, "commit", "-m", "base");
  const env = {
    ...process.env,
    PARALLEL_INTEGRATOR_HOME: runtime,
    PARALLEL_INTEGRATOR_AUDIT_HOME: join(root, "home"),
    PARALLEL_INTEGRATOR_DOCTOR_HOME: join(root, "home"),
    PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK: "1",
  };
  const run = (args: string[], cwd = repo) =>
    new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.once("error", reject);
        child.once("close", (code) =>
          resolve({ code: code ?? 1, stdout, stderr }),
        );
      },
    );
  for (const args of [["init"], ["register"]]) {
    const result = await run(args);
    expect(result.code, result.stderr).toBe(0);
  }
  const script = await brokenUntilFixed(root);
  const configPath = join(runtime, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.repositories[0].sourceValidationCommands = [
    [process.execPath, script],
  ];
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const begun = await run([
    "begin",
    "--create-worktree",
    "--summary",
    "gateway-only change",
  ]);
  expect(begun.code, begun.stderr).toBe(0);
  const worktree = /Continue task in: (.+)/.exec(begun.stdout)![1]!.trim();
  await writeFile(join(worktree, "gateway.txt"), "gateway\n");
  git(worktree, "add", "gateway.txt");
  git(worktree, "commit", "-m", "gateway change");
  const status = async () => {
    const name = (await readdir(join(runtime, "sessions"))).find((file) =>
      file.endsWith(".json"),
    )!;
    const id = name.replace(/\.json$/, "");
    const json = await run(["status", "--session", id, "--json"], worktree);
    return JSON.parse(json.stdout) as {
      session: {
        validationFailure: {
          unchangedFileRerun: {
            targetCheck: { outcome: string; targetMoved: boolean } | null;
          } | null;
        } | null;
      };
    };
  };
  return { repo, worktree, git, run, status };
}

describe("target check of failing files the session did not change", () => {
  it("records that they fail on the target too: broken there, not by this session", async () => {
    const root = await temporary();
    const { worktree, run, status } = await repository(root);
    const validated = await run(["validate"], worktree);
    expect(validated.code).not.toBe(0);
    expect(validated.stderr).toContain(
      "test/shared.test.ts fail there too, so they are already failing or flaky on main, not caused by this session",
    );
    expect(
      (await status()).session.validationFailure?.unchangedFileRerun
        ?.targetCheck,
    ).toMatchObject({ outcome: "failing-on-target", targetMoved: false });
  });

  it("finds the fix already on a moved target; catch-up brings it in and validation passes (BYT-427)", async () => {
    const root = await temporary();
    const { repo, worktree, git, run, status } = await repository(root);
    // Another session landed the fix on main after this one began.
    await writeFile(join(repo, "fixed.txt"), "fixed\n");
    git(repo, "add", "fixed.txt");
    git(repo, "commit", "-m", "fix the shared test");
    const failed = await run(["validate"], worktree);
    expect(failed.code).not.toBe(0);
    expect(
      (await status()).session.validationFailure?.unchangedFileRerun
        ?.targetCheck,
    ).toMatchObject({ outcome: "passing-on-target", targetMoved: true });
    const caught = await run(["catch-up"], worktree);
    expect(caught.code, caught.stderr).toBe(0);
    const validated = await run(["validate"], worktree);
    expect(validated.code, validated.stderr).toBe(0);
    expect((await status()).session.validationFailure).toBeNull();
  });
});

/**
 * A runner that passes every full run and, given files, fails
 * `test/new.test.ts` on its `failOn`-th run with files: a flaky new test.
 */
async function flakyOnRepeat(root: string, failOn: number, named = true) {
  const script = join(root, "flaky.mjs");
  const count = join(root, "count.txt");
  await writeFile(
    script,
    [
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
      `const files = process.argv.slice(2);`,
      `if (!files.length) { console.log(" Test Files  3 passed (3)"); process.exit(0); }`,
      `const runs = (existsSync(${JSON.stringify(count)}) ? Number(readFileSync(${JSON.stringify(count)}, "utf8")) : 0) + 1;`,
      `writeFileSync(${JSON.stringify(count)}, String(runs));`,
      `if (runs === ${failOn}) {`,
      named
        ? `  console.error(" FAIL  test/new.test.ts > waits for the response\\nError: Timed out");`
        : `  console.error("No test files found, exiting with code 1");`,
      `  process.exit(1);`,
      `}`,
      `console.log(" Test Files  1 passed (1)");`,
    ].join("\n"),
  );
  return script;
}

function quiet() {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("repeat runs of the test files a session changed", () => {
  it("fails validation as flaky when a changed test fails on a repeat run", async () => {
    const root = await temporary();
    quiet();
    await mkdir(join(root, "test"), { recursive: true });
    await writeFile(join(root, "test", "new.test.ts"), "test\n");
    const script = await flakyOnRepeat(root, 2);
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["src/app.ts", "test/new.test.ts"],
      changedTestRepeats: 2,
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect((error as ValidationFailure).record).toMatchObject({
      message: expect.stringContaining("Flaky test: test/new.test.ts"),
      changedTestRepeat: {
        files: ["test/new.test.ts"],
        run: 2,
        runs: 2,
        failingTests: ["test/new.test.ts > waits for the response"],
      },
    });
  });

  it("stops repeating, and passes, when a repeat fails without naming a changed test", async () => {
    const root = await temporary();
    quiet();
    await mkdir(join(root, "test"), { recursive: true });
    await writeFile(join(root, "test", "new.test.ts"), "test\n");
    const script = await flakyOnRepeat(root, 1, false);
    await expect(
      runValidation([[process.execPath, script]], root, {
        changedPaths: ["test/new.test.ts"],
        changedTestRepeats: 2,
      }),
    ).resolves.toMatchObject({ executed: 1 });
    expect(await readFile(join(root, "count.txt"), "utf8")).toBe("1");
  });
});
