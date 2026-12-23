import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  checksWithoutTestCounts,
  draftChecks,
  withChecks,
} from "../src/checks.js";
import { runValidation } from "../src/process.js";
import {
  startProgress,
  bindProgressSession,
  finishProgress,
  readProgress,
} from "../src/progress.js";
import type { RepositoryConfig } from "../src/types.js";

let cwd: string;
const empty = {
  sourceValidationCommands: [],
  integrationValidationCommands: [],
} as unknown as RepositoryConfig;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "named-checks-"));
  vi.stubEnv("SESH_INTEGRATOR_HOME", join(cwd, "runtime"));
});
afterEach(async () => {
  await finishProgress("failed");
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

it("refuses missing checks and never guesses from a manifest during validation", async () => {
  await writeFile(join(cwd, "go.mod"), "module example");
  await expect(withChecks(empty, cwd)).rejects.toThrow(
    /checks.json.*draft-checks/,
  );
  const registered: RepositoryConfig = {
    ...empty,
    sourceValidationCommands: [["go", "test", "./..."]],
  };
  expect(await withChecks(registered, cwd)).toBe(registered);
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({ checks: {}, source: ["typo"], integration: [] }),
  );
  await expect(withChecks(registered, cwd)).rejects.toThrow(
    "unknown check typo",
  );
});

it.each([
  [
    "package.json",
    JSON.stringify({ scripts: { test: "vitest" } }),
    ["npm", "run", "test"],
    "vitest",
  ],
  [
    "pyproject.toml",
    "[tool.pytest.ini_options]",
    ["python", "-m", "pytest"],
    "pytest",
  ],
  ["Cargo.toml", "[package]", ["cargo", "test"], "cargo"],
  ["go.mod", "module example", ["go", "test", "./..."], "go"],
  ["Makefile", "check:\n\t./verify", ["make", "check"], undefined],
] as const)(
  "drafts reviewable checks from %s, naming each test runner",
  async (file, contents, command, runner) => {
    await writeFile(join(cwd, file), contents);
    const draft = await draftChecks(cwd);
    await writeFile(join(cwd, "checks.json"), JSON.stringify(draft));
    expect((await withChecks(empty, cwd)).sourceValidationCommands).toEqual([
      {
        name: expect.any(String),
        command,
        ...(runner ? { progress: { runner } } : {}),
      },
    ]);
  },
);

it("names test checks with no way to report counts, following wrapped package scripts", async () => {
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({
      scripts: { "test:default": "node run.mjs && vitest run" },
    }),
  );
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({
      checks: {
        unit: [
          "fnm",
          "exec",
          "node",
          "corepack.mjs",
          "pnpm",
          "run",
          "test:default",
        ],
        "make-test": ["make", "test"],
        "declared-test": ["make", "test-all"],
        "py-test": ["python3", "-m", "unittest", "discover"],
        lint: ["make", "lint"],
      },
      progress: { "declared-test": { runner: "tap" } },
      source: ["unit", "make-test", "declared-test", "py-test", "lint"],
      integration: [],
    }),
  );
  const repo = await withChecks(empty, cwd);
  // unittest without -v prints no per-test lines, so it is named too.
  expect(
    await checksWithoutTestCounts(repo.sourceValidationCommands, cwd),
  ).toEqual(["make-test", "py-test"]);
});

it("counts tests the way checks.json declares, over what the output looks like", async () => {
  // Output that detection would read as TAP; the declaration says otherwise.
  const print = (lines: string[]) => [
    process.execPath,
    "-e",
    `for (const line of ${JSON.stringify(lines)}) console.log(line);`,
  ];
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({
      checks: {
        custom: print([
          "1..9",
          "Found 3 checks",
          "ok 1",
          "CHECK a passed",
          "CHECK b passed",
        ]),
        sniffed: print(["1..9", "ok 1", "ok 2"]),
        quiet: print(["1..9", "ok 1"]),
        unknown: print(["building", "done"]),
      },
      progress: {
        custom: { total: "^Found (\\d+) checks", finished: "^CHECK \\w+" },
        quiet: { runner: "none" },
      },
      source: [["custom", "sniffed", "quiet", "unknown"]],
      integration: [],
    }),
  );
  const repo = await withChecks(empty, cwd);
  startProgress("validate");
  bindProgressSession("session_declared");
  await runValidation(repo.sourceValidationCommands, cwd, {
    sessionId: "session_declared",
  });
  await finishProgress("passed");
  const steps = (await readProgress("session_declared"))!.steps;
  expect(steps.map((s) => [s.label, s.state, s.tests])).toEqual([
    [
      "custom",
      "passed",
      { runner: "pattern", unit: "tests", finished: 2, total: 3 },
    ],
    [
      "sniffed",
      "passed",
      { runner: "tap", unit: "tests", finished: 2, total: 9 },
    ],
    ["quiet", "passed", null],
    // Unknown output and no declaration: no counts, as before.
    ["unknown", "passed", null],
  ]);

  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({
      checks: { a: ["true"] },
      progress: { a: { runner: "mocha" } },
      source: ["a"],
      integration: [],
    }),
  );
  await expect(withChecks(empty, cwd)).rejects.toThrow(
    /progress for a: runner must be one of/,
  );
});

it("runs linux checks through wsl.exe on Windows and directly elsewhere", async () => {
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({
      checks: { py: ["python3", "-m", "unittest"], js: ["node", "-v"] },
      linux: ["py"],
      source: ["py", "js"],
      integration: ["py"],
    }),
  );
  const original = process.platform;
  const commands = async (platform: string) => {
    Object.defineProperty(process, "platform", { value: platform });
    try {
      return (await withChecks(empty, cwd)).sourceValidationCommands;
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  };
  expect(await commands("win32")).toEqual([
    {
      name: "py",
      command: ["wsl.exe", "--cd", cwd, "--exec", "python3", "-m", "unittest"],
    },
    { name: "js", command: ["node", "-v"] },
  ]);
  expect(await commands("linux")).toEqual([
    { name: "py", command: ["python3", "-m", "unittest"] },
    { name: "js", command: ["node", "-v"] },
  ]);
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({ checks: {}, linux: ["x"], source: [], integration: [] }),
  );
  await expect(withChecks(empty, cwd)).rejects.toThrow("unknown linux check x");
});

it("runs the declared parallel group and reports each name, reserving build for integration", async () => {
  const checks = {
    lint: [process.execPath, "-e", "console.log('lint')"],
    types: [process.execPath, "-e", "console.log('types')"],
    build: [process.execPath, "-e", "console.log('build')"],
  };
  await writeFile(
    join(cwd, "checks.json"),
    JSON.stringify({
      checks,
      source: [["lint", "types"]],
      integration: ["build"],
    }),
  );
  const repo = await withChecks(
    { ...empty, sourceValidationCommands: [["unexpected"]] },
    cwd,
  );
  startProgress("validate");
  bindProgressSession("session_checks");
  await runValidation(repo.sourceValidationCommands, cwd, {
    sessionId: "session_checks",
  });
  await finishProgress("passed");
  expect(
    (await readProgress("session_checks"))?.steps.map((s) => [
      s.label,
      s.group,
      s.state,
    ]),
  ).toEqual([
    ["lint", 1, "passed"],
    ["types", 1, "passed"],
  ]);
  expect(repo.integrationValidationCommands).toEqual([
    { name: "build", command: checks.build },
  ]);
});
