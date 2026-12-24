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
import type { Session } from "../src/types.js";
import { rerunCommand } from "../src/unchanged-file-rerun.js";

const roots: string[] = [];
const cli = join(process.cwd(), "dist", "cli.js");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/**
 * A fake test runner. Each run appends its arguments to `runs.log`. The first
 * run fails `test/flaky.test.ts` (or prints `output` when given); a run given
 * file arguments passes when `rerun` is "pass" and fails again otherwise.
 * "summary" passes like Vitest 4+ outside a terminal: no line per file, only
 * the file count summary; "whole-suite" passes as if it ignored the files.
 */
async function fakeRunner(
  root: string,
  rerun: "pass" | "fail" | "summary" | "whole-suite",
  output = ` FAIL  test/flaky.test.ts > ops > lists actions\\nAssertionError: expected 1 to be 2`,
): Promise<string> {
  const script = join(root, "runner.mjs");
  await writeFile(
    script,
    [
      `import { appendFileSync } from "node:fs";`,
      `const files = process.argv.slice(2);`,
      `appendFileSync(${JSON.stringify(join(root, "runs.log"))}, JSON.stringify(files) + "\\n");`,
      `if (files.length && ${JSON.stringify(rerun)} === "pass") {`,
      `  for (const file of files) console.log(" ✓ " + file + " (1 test)");`,
      `  process.exit(0);`,
      `}`,
      `if (files.length && ${JSON.stringify(rerun)} === "summary") {`,
      `  console.log(" Test Files  " + files.length + " passed (" + files.length + ")\\n      Tests  3 passed (3)");`,
      `  process.exit(0);`,
      `}`,
      `if (files.length && ${JSON.stringify(rerun)} === "whole-suite") {`,
      `  console.log(" Test Files  412 passed (412)");`,
      `  process.exit(0);`,
      `}`,
      `console.error(${JSON.stringify(output.replaceAll("\\n", "\n"))});`,
      `process.exit(1);`,
    ].join("\n"),
  );
  return script;
}

async function runs(root: string): Promise<string[][]> {
  return (await readFile(join(root, "runs.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
}

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sesh-unchanged-rerun-"));
  roots.push(root);
  return root;
}

function quiet(): string[] {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

describe("rerun of failing files the session did not change", () => {
  it("passes validation and reports the rerun when the files pass again", async () => {
    const root = await temporary();
    const output = quiet();
    const script = await fakeRunner(root, "pass");
    const result = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["src/app.ts"],
    });
    expect(await runs(root)).toEqual([[], ["test/flaky.test.ts"]]);
    expect(result.reruns).toEqual([
      expect.objectContaining({
        phase: "source",
        command: [process.execPath, script],
        rerunCommand: [process.execPath, script, "test/flaky.test.ts"],
        test: "test/flaky.test.ts > ops > lists actions",
        file: "test/flaky.test.ts",
        firstError: "AssertionError: expected 1 to be 2",
      }),
    ]);
    expect(output.join("")).toContain(
      "Flaky test passed on rerun (source validation): test/flaky.test.ts > ops > lists actions in test/flaky.test.ts; first error: AssertionError: expected 1 to be 2",
    );
  });

  it("passes integration validation on a rerun whose runner prints only its file count (Vitest 4+)", async () => {
    const root = await temporary();
    const output = quiet();
    const script = await fakeRunner(root, "summary");
    const result = await runValidation([[process.execPath, script]], root, {
      phase: "integration",
      changedPaths: ["src/app.ts"],
    });
    expect(await runs(root)).toEqual([[], ["test/flaky.test.ts"]]);
    expect(result.reruns).toEqual([
      expect.objectContaining({
        phase: "integration",
        file: "test/flaky.test.ts",
      }),
    ]);
    expect(output.join("")).toContain(
      "Flaky test passed on rerun (integration validation): test/flaky.test.ts > ops > lists actions",
    );
  });

  it("does not count a passing rerun that ran other files than it was given", async () => {
    const root = await temporary();
    quiet();
    const script = await fakeRunner(root, "whole-suite");
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["src/app.ts"],
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect(
      (error as ValidationFailure).record.unchangedFileRerun,
    ).toMatchObject({ outcome: "unconfirmed" });
  });

  it("blocks with both runs' evidence when the files fail again", async () => {
    const root = await temporary();
    quiet();
    const script = await fakeRunner(root, "fail");
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["src/app.ts"],
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    const record = (error as ValidationFailure).record;
    expect(await runs(root)).toEqual([[], ["test/flaky.test.ts"]]);
    expect(record).toMatchObject({
      exitCode: 1,
      failingTests: ["test/flaky.test.ts > ops > lists actions"],
      unchangedFileRerun: {
        command: [process.execPath, script, "test/flaky.test.ts"],
        files: ["test/flaky.test.ts"],
        outcome: "failed",
        exitCode: 1,
        failingTests: ["test/flaky.test.ts > ops > lists actions"],
      },
    });
  });

  it("does not rerun a failure in a file the session changed", async () => {
    const root = await temporary();
    const output = quiet();
    const script = await fakeRunner(root, "pass");
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["test/flaky.test.ts"],
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect(await runs(root)).toEqual([[]]);
    expect(
      (error as ValidationFailure).record.unchangedFileRerun,
    ).toBeUndefined();
    expect(output.join("")).toContain(
      "Failing test files not rerun: this session changed test/flaky.test.ts.",
    );
  });

  it("does not rerun a package-relative file the session changed", async () => {
    const root = await temporary();
    const output = quiet();
    const script = await fakeRunner(root, "pass");
    const path = "apps/hub/test/flaky.test.ts";
    await mkdir(join(root, "apps", "hub", "test"), { recursive: true });
    await writeFile(join(root, path), "test\n");
    execFileSync("git", ["init"], { cwd: root });
    execFileSync("git", ["add", path], { cwd: root });
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: [path],
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect(await runs(root)).toEqual([[]]);
    expect(output.join("")).toContain(
      "Failing test files not rerun: this session changed test/flaky.test.ts.",
    );
  });

  it("does not rerun when the failing files cannot be identified", async () => {
    const root = await temporary();
    quiet();
    const script = await fakeRunner(
      root,
      "pass",
      "Error: something broke\\nTests failed.",
    );
    const error = await runValidation([[process.execPath, script]], root, {
      changedPaths: ["src/app.ts"],
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect(await runs(root)).toEqual([[]]);
  });

  it("passes files to npm scripts after --", () => {
    expect(rerunCommand(["npm", "test"], ["a.test.ts"])).toEqual([
      "npm",
      "test",
      "--",
      "a.test.ts",
    ]);
    expect(rerunCommand(["pnpm", "test"], ["a.test.ts"])).toEqual([
      "pnpm",
      "test",
      "a.test.ts",
    ]);
  });
});

describe("rerun through the CLI", () => {
  it("validates and shows the rerun in session status", async () => {
    const root = await temporary();
    const repo = join(root, "repo");
    const runtime = join(root, "runtime");
    await mkdir(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgSign", "false");
    await writeFile(join(repo, "base.txt"), "base\n");
    git("add", "base.txt");
    git("commit", "-m", "base");
    const env = {
      ...process.env,
      PARALLEL_INTEGRATOR_HOME: runtime,
      PARALLEL_INTEGRATOR_AUDIT_HOME: join(root, "home"),
      PARALLEL_INTEGRATOR_DOCTOR_HOME: join(root, "home"),
      PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK: "1",
    };
    const run = (args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [cli, ...args], {
            cwd: repo,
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
    for (const args of [
      ["init"],
      ["register"],
      ["begin", "--summary", "rerun task"],
    ]) {
      const result = await run(args);
      expect(result.code, result.stderr).toBe(0);
    }
    const script = await fakeRunner(root, "pass");
    const configPath = join(runtime, "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.repositories[0].sourceValidationCommands = [
      [process.execPath, script],
    ];
    await writeFile(configPath, JSON.stringify(config, null, 2));
    await writeFile(join(repo, "task.txt"), "task\n");
    git("add", "task.txt");
    git("commit", "-m", "task");

    const validated = await run(["validate"]);
    expect(validated.code, validated.stderr).toBe(0);
    const line =
      "Flaky test passed on rerun (source validation): test/flaky.test.ts > ops > lists actions in test/flaky.test.ts; first error: AssertionError: expected 1 to be 2";
    expect(validated.stdout).toContain(line);

    const sessions = join(runtime, "sessions");
    const name = (await readdir(sessions)).find((file) =>
      file.endsWith(".json"),
    );
    const session = JSON.parse(
      await readFile(join(sessions, name!), "utf8"),
    ) as Session;
    expect(session.validationFailure).toBeUndefined();
    expect(session.validationReruns).toHaveLength(1);
    const status = await run(["status"]);
    expect(status.stdout).toContain(`  ${line}`);
  });
});
