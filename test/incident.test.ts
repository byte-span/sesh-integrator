import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  incidentCommand,
  recordIncident,
  writeIncidentSummary,
} from "../src/incident.js";
import { ensureRuntime } from "../src/runtime.js";
import type { Session } from "../src/types.js";
import { writeNodeProgram } from "./fake-program.js";

const roots: string[] = [];

afterEach(async () => {
  delete process.env.PARALLEL_INTEGRATOR_HOME;
  delete process.env.PARALLEL_INTEGRATOR_TEST_DIAGNOSIS_TIMEOUT_MS;
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "session_test",
    status: "needs_review",
    repositoryPath: "/repo",
    repositoryId: "repo",
    worktreePath: "/repo",
    branch: "task",
    startCommit: "aaaa",
    startedAt: "2026-01-01T00:00:00.000Z",
    taskSummary: "task",
    dependsOn: [],
    ...overrides,
  };
}

async function configureCodex(
  executable: string,
  harness = "codex",
): Promise<void> {
  const paths = await ensureRuntime();
  const config = JSON.parse(await readFile(paths.config, "utf8"));
  config.harnessCommands = { [harness]: executable };
  config.codexCommand = join(paths.root, "must-not-launch-other-harness");
  await writeFile(paths.config, `${JSON.stringify(config, null, 2)}\n`);
}

describe("failure incidents", () => {
  it.each(["codex", "claude", "gemini", "grok"])(
    "stores a validated %s diagnosis and links its ticket",
    async (harness) => {
      const root = await mkdtemp(join(tmpdir(), "handoff-incident-"));
      roots.push(root);
      process.env.PARALLEL_INTEGRATOR_HOME = root;
      const fake = join(root, "fake-codex");
      await writeFile(
        fake,
        `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
const diagnosis={category:"workflow gap",confidence:"high",diagnosis:"The workflow omitted a required recovery step.",proposedFix:"Update the workflow instructions with the recovered step.",fixScope:"instructions"};
const harness=${JSON.stringify(harness)};
if(harness==="codex") fs.writeFileSync(args[args.indexOf("--output-last-message")+1],JSON.stringify(diagnosis));
else if(harness==="claude") process.stdout.write(JSON.stringify({structured_output:diagnosis}));
else if(harness==="gemini") process.stdout.write(JSON.stringify({response:JSON.stringify(diagnosis)}));
else process.stdout.write(JSON.stringify({text:JSON.stringify(diagnosis),stopReason:"end_turn"}));
`,
      );
      await chmod(fake, 0o755);
      await configureCodex(fake, harness);
      const value = session({
        harness: harness as Session["harness"],
        repositoryPath: root,
        worktreePath: root,
        latestError: "signing timeout 123",
      });
      const incident = await recordIncident(value, value.latestError!);
      expect(incident.id).toMatch(/^CH-\d{8}-[0-9A-F]{6}$/);
      expect(value.latestIncidentId).toBe(incident.id);
      const names = await readdir(join(root, "incidents"));
      expect(names).toEqual([`${incident.id}.json`]);
      const stored = JSON.parse(
        await readFile(join(root, "incidents", names[0]!), "utf8"),
      );
      expect(stored.investigationSource).toBe("agent");
      expect(stored.fixScope).toBe("instructions");
      await expect(incidentCommand(incident.id)).resolves.toBeUndefined();
    },
  );

  it.each(["codex", "antigravity"] as const)(
    "records a neutral fallback when %s investigation is unavailable",
    async (harness) => {
      const root = await mkdtemp(join(tmpdir(), "handoff-incident-"));
      roots.push(root);
      process.env.PARALLEL_INTEGRATOR_HOME = root;
      await configureCodex(join(root, "missing-codex"));
      const incident = await recordIncident(
        session({ harness }),
        "novel failure 42",
      );
      expect(incident.investigationSource).toBe("fallback");
      expect(incident.category).toBe("unclassified");
      expect(incident.investigationError).toBeTruthy();
    },
  );
});

describe("investigations that fail or answer badly", () => {
  const valid = {
    category: "test regression",
    confidence: "high",
    diagnosis: "The adds-numbers test fails after src/app.ts changed.",
    proposedFix: "Fix the addition in src/app.ts, then validate again.",
    fixScope: "project",
  };

  // A session whose commit changed src/app.ts while test/app.test.ts fails,
  // with one other validation running and one waiting on the machine.
  async function failedSession(root: string): Promise<Session> {
    const repo = join(root, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgSign", "false");
    await writeFile(join(repo, "test", "app.test.ts"), "test\n");
    await writeFile(join(repo, "src", "app.ts"), "base\n");
    git("add", "-A");
    git("commit", "-m", "base");
    const startCommit = git("rev-parse", "HEAD");
    await writeFile(join(repo, "src", "app.ts"), "task\n");
    git("commit", "-am", "task");
    const logPath = join(root, "runtime", "logs", "validation", "task.log");
    await mkdir(dirname(logPath), { recursive: true });
    await writeFile(logPath, "full output\n");
    return session({
      harness: "claude",
      status: "active",
      repositoryPath: repo,
      worktreePath: repo,
      startCommit,
      validationFailure: {
        phase: "source",
        command: ["pnpm", "test"],
        classification: "unclassified",
        attempts: 1,
        maxAttempts: 1,
        exhausted: true,
        sharedResources: [],
        exclusiveResources: [],
        failedAt: "2026-01-01T00:00:00.000Z",
        message: "Validation failed (1): pnpm test",
        exitCode: 1,
        failingTests: ["test/app.test.ts > app > adds numbers"],
        firstErrorLine: "AssertionError: expected 3 to be 4",
        failureLocations: ["test/app.test.ts:12"],
        logPath,
        queueLoad: {
          sampledAt: "2026-01-01T00:00:00.000Z",
          running: 2,
          waiting: 1,
          capacity: 4,
        },
      },
    });
  }

  // Vitest in a workspace package names files relative to that package.
  it.each([
    {
      name: "one package has the file",
      packages: ["hub"],
      files: { changedBySession: ["tests/x.test.ts"], notChangedBySession: [] },
      line: "tests/x.test.ts",
      fix: "Fix the failure in files this session changed (tests/x.test.ts:3)",
    },
    {
      name: "two packages have the file",
      packages: ["hub", "web"],
      files: {
        changedBySession: [],
        notChangedBySession: [],
        unknown: ["tests/x.test.ts"],
      },
      line: "could not tell (tests/x.test.ts may be changed by this session)",
      fix: "Check which files the failure names (tests/x.test.ts)",
    },
  ])(
    "matches a package-relative failing file when $name",
    async ({ packages, files, line, fix }) => {
      const root = await mkdtemp(join(tmpdir(), "handoff-incident-"));
      roots.push(root);
      process.env.PARALLEL_INTEGRATOR_HOME = join(root, "runtime");
      await configureCodex(join(root, "missing-claude"), "claude");
      const value = await failedSession(root);
      for (const name of packages) {
        const tests = join(value.worktreePath, "apps", name, "tests");
        await mkdir(tests, { recursive: true });
        await writeFile(join(tests, "x.test.ts"), "test\n");
      }
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: value.worktreePath });
      git("add", "-A");
      git("commit", "-m", "package tests");
      value.validationFailure!.failingTests = ["tests/x.test.ts > x > works"];
      value.validationFailure!.failureLocations = ["tests/x.test.ts:3"];
      const incident = await recordIncident(
        value,
        "Validation failed (1): pnpm test",
      );
      expect(incident.failingFiles).toEqual(files);
      expect(incident.proposedFix).toContain(fix);
      const printed: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        printed.push(String(chunk));
        return true;
      });
      writeIncidentSummary(incident);
      expect(printed.join("")).toContain(
        `Failing files changed by this session: ${line}\n`,
      );
    },
  );

  /** A fake Claude Code that logs each request, then runs `respond`. */
  async function fakeClaude(root: string, respond: string): Promise<string> {
    const calls = join(root, "calls.jsonl");
    const program = await writeNodeProgram(
      join(root, "fake-claude"),
      `const fs = require("fs");
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), prompt }) + "\\n");
const call = fs.readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").length;
const valid = ${JSON.stringify(valid)};
${respond}
`,
    );
    await configureCodex(program, "claude");
    return calls;
  }

  async function requests(
    calls: string,
  ): Promise<Array<{ args: string[]; prompt: string }>> {
    return (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  it.each([
    {
      name: "a timeout",
      respond: "setTimeout(() => {}, 60_000);",
      timeoutMs: "5000",
      error: /^Claude Code diagnose timed out after 5s$/,
    },
    {
      name: "a run that exits with its own reason",
      respond: `process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Not logged in. Please run /login" }));
process.exitCode = 1;`,
      error: /^Claude Code diagnose exited 1: Not logged in\. Please run/,
      calls: 1,
    },
    {
      name: "invalid JSON twice",
      respond: `process.stdout.write(JSON.stringify({ result: "I could not finish the diagnosis." }));`,
      error: /^answer was not JSON: I could not finish.* \(after one retry\)$/,
      calls: 2,
    },
    {
      name: "a diagnosis missing a field twice",
      respond: `process.stdout.write(JSON.stringify({ structured_output: { ...valid, diagnosis: "" } }));`,
      error: /^investigation response has no diagnosis \(after one retry\)$/,
      calls: 2,
    },
  ])(
    "reports concrete evidence after $name",
    async ({ respond, timeoutMs, error, calls: expectedCalls }) => {
      const root = await mkdtemp(join(tmpdir(), "handoff-incident-"));
      roots.push(root);
      process.env.PARALLEL_INTEGRATOR_HOME = join(root, "runtime");
      if (timeoutMs)
        process.env.PARALLEL_INTEGRATOR_TEST_DIAGNOSIS_TIMEOUT_MS = timeoutMs;
      const calls = await fakeClaude(root, respond);
      const value = await failedSession(root);
      const incident = await recordIncident(
        value,
        "Validation failed (1): pnpm test",
      );

      // A timed-out run can be stopped before it records its request.
      if (expectedCalls !== undefined) {
        const sent = await requests(calls);
        expect(sent).toHaveLength(expectedCalls);
        // Safe mode keeps a Claude account sign-in; bare mode ignored it.
        expect(sent[0]!.args).toContain("--safe-mode");
        expect(sent[0]!.args).not.toContain("--bare");
        expect(sent[0]!.args).toContain(
          dirname(value.validationFailure!.logPath!),
        );
      }
      expect(incident.investigationSource).toBe("fallback");
      expect(incident.investigationError).toMatch(error);
      expect(incident.failingFiles).toEqual({
        changedBySession: [],
        notChangedBySession: ["test/app.test.ts"],
      });
      for (const text of [
        "test/app.test.ts > app > adds numbers",
        "First error: AssertionError: expected 3 to be 4",
        `Automated diagnosis failed: ${incident.investigationError}`,
      ])
        expect(incident.diagnosis).toContain(text);
      for (const text of [
        "did not change the failing files (test/app.test.ts:12)",
        "1 other validation(s) were running and 1 waiting",
        value.validationFailure!.logPath!,
      ])
        expect(incident.proposedFix).toContain(text);
      expect(incident.proposedFix).not.toContain("Inspect fingerprint");

      const printed: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        printed.push(String(chunk));
        return true;
      });
      writeIncidentSummary(incident);
      const summary = printed.join("");
      for (const line of [
        `Fix: ${incident.proposedFix}\nFix scope: ${incident.fixScope}`,
        "Failing tests: test/app.test.ts > app > adds numbers",
        "Failure locations: test/app.test.ts:12",
        "First error line: AssertionError: expected 3 to be 4",
        "Build queue at failure: 2 running, 1 waiting (capacity 4); other validations: 1 running, 1 waiting",
        "Failing files changed by this session: none (test/app.test.ts unchanged by this session)",
        `Automated diagnosis failed: ${incident.investigationError}`,
      ])
        expect(summary).toContain(`${line}\n`);
    },
  );

  it.each([
    {
      name: "shortens a diagnosis that is too long",
      respond: `process.stdout.write(JSON.stringify({ structured_output: { ...valid, confidence: "High", diagnosis: "word ".repeat(100), proposedFix: "step ".repeat(150) } }));`,
      calls: 1,
    },
    {
      name: "unwraps a fenced JSON answer",
      respond:
        'process.stdout.write(JSON.stringify({ result: "```json\\n" + JSON.stringify(valid) + "\\n```" }));',
      calls: 1,
    },
    {
      name: "asks once more after an unusable answer",
      respond: `process.stdout.write(JSON.stringify({ structured_output: call === 1 ? { ...valid, fixScope: "somewhere" } : valid }));`,
      calls: 2,
    },
  ])("$name", async ({ respond, calls: expectedCalls }) => {
    const root = await mkdtemp(join(tmpdir(), "handoff-incident-"));
    roots.push(root);
    process.env.PARALLEL_INTEGRATOR_HOME = join(root, "runtime");
    const calls = await fakeClaude(root, respond);
    const incident = await recordIncident(
      await failedSession(root),
      "Validation failed (1): pnpm test",
    );
    const sent = await requests(calls);
    expect(sent).toHaveLength(expectedCalls);
    if (expectedCalls === 2)
      expect(sent[1]!.prompt).toContain(
        "Your previous answer was rejected (investigation response has an invalid fixScope: somewhere)",
      );
    expect(incident.investigationSource).toBe("agent");
    expect(incident.investigationError).toBeUndefined();
    expect(incident.confidence).toBe("high");
    expect(incident.fixScope).toBe("project");
    expect(incident.diagnosis.length).toBeLessThanOrEqual(300);
    expect(incident.proposedFix.length).toBeLessThanOrEqual(500);
    if (incident.diagnosis !== valid.diagnosis)
      expect(incident.diagnosis).toMatch(/^(?:word ){50,}word…$/);
  });
});
