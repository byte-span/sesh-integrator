import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftChecks, withChecks } from "../src/checks.js";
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
  ],
  ["pyproject.toml", "[tool.pytest.ini_options]", ["python", "-m", "pytest"]],
  ["Cargo.toml", "[package]", ["cargo", "test"]],
  ["go.mod", "module example", ["go", "test", "./..."]],
  ["Makefile", "check:\n\t./verify", ["make", "check"]],
] as const)(
  "drafts reviewable checks from %s",
  async (file, contents, command) => {
    await writeFile(join(cwd, file), contents);
    const draft = await draftChecks(cwd);
    await writeFile(join(cwd, "checks.json"), JSON.stringify(draft));
    expect((await withChecks(empty, cwd)).sourceValidationCommands).toEqual([
      { name: expect.any(String), command },
    ]);
  },
);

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
