// @slow-test (see docs/development.md, "Test tiers")
// @covers src/agent.ts src/doctor.ts scripts/install-harnesses.mjs
// Harness installation checks and nested conflict resolution per harness.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { harnesses } from "../src/harness.js";
import { prependPath, writeExitProgram } from "./fake-program.js";
import {
  addWorktree,
  commitFile,
  createFixture,
  exists,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";
import { harnessHomeEnv } from "./harness-env.js";
import { testParts } from "./test-parts.js";

const it = testParts(3);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it.each(["claude", "antigravity", "grok"])(
    "installs and checks %s without Codex",
    async (harness) => {
      const fixture = await createFixture();
      const home = fixture.auditHome;
      execFileSync(
        "sh",
        [join(process.cwd(), "scripts/install-skill.sh"), "--harness", harness],
        { env: harnessHomeEnv(home) },
      );
      const bin = join(fixture.root, "bin");
      await mkdir(bin);
      await writeExitProgram(
        join(bin, harness === "antigravity" ? "agy" : harness),
        0,
        "test harness 1.0\n",
      );
      await updateConfig(fixture, (config) => {
        config.codexCommand = join(fixture.root, "no-codex");
        config.conflictResolutionMode = "nested-codex";
        config.repositories[0].sourceValidationCommands = [
          [process.execPath, "--version"],
        ];
        config.repositories[0].integrationValidationCommands = [
          [process.execPath, "--version"],
        ];
      });
      const result = await runCli(
        fixture,
        fixture.repo,
        ["doctor", "--harness", harness],
        { PATH: prependPath(bin) },
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("PASS  Workflow skill");
      expect(result.stdout).toContain("PASS  Global guidance");
      expect(result.stdout).not.toContain("FAIL");
      const installed = await runCli(
        fixture,
        fixture.repo,
        ["doctor", "--installed"],
        { PATH: prependPath(bin) },
      );
      expect(installed.code, installed.stdout + installed.stderr).toBe(0);
      expect(installed.stdout).toContain("Harness:");
      expect(await exists(join(home, ".codex"))).toBe(false);
    },
  );

  it.each(
    harnesses.flatMap((harness) =>
      [false, true].map((leaveMarkers) => [harness, leaveMarkers] as const),
    ),
  )(
    "uses %s for nested conflict resolution (unresolved: %s)",
    async (harness, leaveMarkers) => {
      const fixture = await createFixture();
      const first = await addWorktree(fixture, "nested-first");
      const second = await addWorktree(fixture, "nested-second");
      const fake = join(fixture.root, "fake-resolver");
      await writeFile(
        fake,
        `#!/usr/bin/env node
const fs=require("fs");const cp=require("child_process");const args=process.argv.slice(2);
const prompt=args.includes("--print")?args[args.indexOf("--print")+1]:args.includes("--prompt-file")?fs.readFileSync(args[args.indexOf("--prompt-file")+1],"utf8"):fs.readFileSync(0,"utf8");
if(!prompt.includes("Do not commit")) process.exit(7);
if (!${leaveMarkers}) fs.writeFileSync("shared.txt","first\\nsecond\\n");
process.stdout.write(JSON.stringify({status:"SUCCESS",response:"resolved",text:"resolved",result:"resolved"}));
`,
        { mode: 0o755 },
      );
      await updateConfig(fixture, (config) => {
        config.conflictResolutionMode = "nested-agent";
        config.harnessCommands = { [harness]: fake };
        config.codexCommand = join(fixture.root, "wrong-agent");
      });
      await runCliOk(fixture, first, [
        "begin",
        "--harness",
        harness,
        "--summary",
        "first",
      ]);
      await runCliOk(fixture, second, [
        "begin",
        "--harness",
        harness,
        "--summary",
        "second",
      ]);
      commitFile(first, "shared.txt", "first\n", "first");
      commitFile(second, "shared.txt", "second\n", "second");
      await runCliOk(fixture, first, ["integrate", "--summary", "first"]);
      const result = await runCli(fixture, second, [
        "integrate",
        "--summary",
        "second",
      ]);
      if (leaveMarkers) {
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("left conflict markers");
        expect(await readFile(join(fixture.repo, "shared.txt"), "utf8")).toBe(
          "first\n",
        );
        const pending = (await sessions(fixture)).find(
          (session) => session.worktreePath === second,
        )!;
        expect(pending.status).toBe("needs_review");
        expect(
          git(
            pending.integrationWorktreePath,
            "diff",
            "--name-only",
            "--diff-filter=U",
          ),
        ).toBe("shared.txt");
        return;
      }
      expect(result.code, result.stderr).toBe(0);
      expect(await readFile(join(fixture.repo, "shared.txt"), "utf8")).toBe(
        "first\nsecond\n",
      );
      expect(
        (await sessions(fixture)).every(
          (session) => session.status === "succeeded",
        ),
      ).toBe(true);
      expect(git(second, "status", "--porcelain")).toBe("");
    },
  );

  it("rejects an unknown harness before creating a source worktree", async () => {
    const fixture = await createFixture();
    const before = git(fixture.repo, "worktree", "list", "--porcelain");
    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--create-worktree",
      "--summary",
      "bad harness",
      "--harness",
      "unknown",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--harness must be");
    expect(await sessions(fixture)).toEqual([]);
    expect(git(fixture.repo, "worktree", "list", "--porcelain")).toBe(before);
  });
});
