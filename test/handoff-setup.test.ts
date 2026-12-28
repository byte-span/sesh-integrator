// @slow-test (see docs/development.md, "Test tiers")
// @covers src/preparation.ts
// Setup commands: caching, failures and dependency install retries.
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { runSetupWithCache } from "../src/cache.js";
import {
  addWorktree,
  commitFile,
  createFixture,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOk,
  sessions,
  temporaryRoots,
  updateConfig,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("caches only fingerprinted advisory setup with an extant marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "sesh-integrator-setup-cache-"));
    temporaryRoots.push(root);
    const runtime = join(root, "runtime");
    const worktree = join(root, "worktree");
    const marker = join(root, "runs.log");
    await mkdir(worktree);
    await writeFile(join(worktree, "package.json"), '{"name":"cache"}\n');
    await writeFile(join(worktree, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    const previousRuntime = process.env.PARALLEL_INTEGRATOR_HOME;
    process.env.PARALLEL_INTEGRATOR_HOME = runtime;
    try {
      const repository = {
        path: worktree,
        gitCommonDir: join(worktree, ".git"),
        defaultBranch: "main",
        integrationBranch: "sesh-integrator/integration",
        setupCommands: [
          [
            process.execPath,
            "-e",
            `const fs=require("fs");fs.mkdirSync("node_modules");fs.appendFileSync(${JSON.stringify(marker)},"run\\n")`,
            "pnpm",
          ],
        ],
        setupCommandPolicy: "advisory",
        sourceValidationCommands: [],
        integrationValidationCommands: [],
        validationTiers: [],
        postIntegrationCommands: [],
        conflictInstructions: "",
      } as any;
      expect((await runSetupWithCache(repository, worktree)).cacheHit).toBe(
        false,
      );
      expect((await runSetupWithCache(repository, worktree)).cacheHit).toBe(
        true,
      );
      expect(await readFile(marker, "utf8")).toBe("run\n");
    } finally {
      if (previousRuntime === undefined)
        delete process.env.PARALLEL_INTEGRATOR_HOME;
      else process.env.PARALLEL_INTEGRATOR_HOME = previousRuntime;
    }
  });

  it("runs configured setup before beginning a session", async () => {
    const fixture = await createFixture();
    const marker = join(fixture.root, "setup-ran");
    await updateConfig(fixture, (config) => {
      config.repositories[0].setupCommands = [
        [
          process.execPath,
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "ready\\n")`,
        ],
      ];
    });

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "setup task",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Running setup command:");
    expect(await readFile(marker, "utf8")).toBe("ready\n");
  });

  it("does not create a session or branch when setup fails", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.repositories[0].setupCommands = [
        [process.execPath, "-e", "process.exit(7)"],
      ];
    });

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "failing setup",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Setup command failed (7)");
    expect(git(fixture.repo, "branch", "--show-current")).toBe("main");
    expect(await sessions(fixture)).toEqual([]);
  });

  it("continues begin when auto-configured setup fails", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.repositories[0].setupCommands = [
        [process.execPath, "-e", "process.exit(7)"],
      ];
      config.repositories[0].setupCommandPolicy = "advisory";
    });

    const result = await runCli(fixture, fixture.repo, [
      "begin",
      "--summary",
      "advisory setup",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "Warning: auto-configured setup failed during begin; continuing without it.",
    );
    expect(git(fixture.repo, "branch", "--show-current")).toMatch(
      /^codex\/session-[a-z0-9-]+$/,
    );
    expect(await sessions(fixture)).toHaveLength(1);

    commitFile(fixture.repo, "advisory.txt", "change\n", "advisory source");
    const integration = await runCli(fixture, fixture.repo, [
      "integrate",
      "--summary",
      "advisory setup complete",
    ]);
    expect(integration.code).toBe(1);
    expect(integration.stdout).toContain("Setup command failed (7)");
    expect(integration.stderr).toContain(
      "Dependency install failed twice, so validation did not run. Setup retry failed (7)",
    );
    expect((await sessions(fixture))[0].status).toBe("needs_review");
  });

  describe("dependency install retry before validation", () => {
    async function setupFixture(succeedsAfter: "never" | "flag" | "always") {
      const fixture = await createFixture();
      const flag = join(fixture.root, "install-fixed");
      const runs = join(fixture.root, "install-runs");
      const validated = join(fixture.root, "validated");
      const script = [
        `const fs = require("fs");`,
        `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
        succeedsAfter === "always"
          ? ""
          : succeedsAfter === "never"
            ? `console.error("ERR_PNPM_OUTDATED_LOCKFILE stale"); process.exit(7);`
            : `if (!fs.existsSync(${JSON.stringify(flag)})) { console.error("queue blocked"); process.exit(7); }`,
      ].join(" ");
      await updateConfig(fixture, (config) => {
        config.repositories[0].setupCommands = [
          [process.execPath, "-e", script],
        ];
        config.repositories[0].setupCommandPolicy = "advisory";
        config.repositories[0].sourceValidationCommands = [
          [
            process.execPath,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(validated)}, "ok")`,
          ],
        ];
      });
      const begin = await runCli(fixture, fixture.repo, [
        "begin",
        "--summary",
        "install retry",
      ]);
      expect(begin.code, begin.stderr).toBe(0);
      commitFile(fixture.repo, "task.txt", "change\n", "task");
      const installRuns = async () =>
        (await readFile(runs, "utf8")).trim().split("\n").length;
      return { fixture, flag, validated, installRuns };
    }

    it("reruns a failed install once, then validates", async () => {
      const { fixture, flag, validated, installRuns } =
        await setupFixture("flag");
      expect((await sessions(fixture))[0].setup.state).toBe("failed");
      await writeFile(flag, "ok");

      const result = await runCli(fixture, fixture.repo, ["validate"]);

      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        "Dependency install needs to run again before validation (the last setup failed: Setup command failed (7)",
      );
      expect(result.stdout).toContain("Running setup retry:");
      expect(await installRuns()).toBe(2);
      expect(await readFile(validated, "utf8")).toBe("ok");
      const [session] = await sessions(fixture);
      expect(session.setup).toMatchObject({
        state: "succeeded",
        retry: { state: "succeeded" },
      });
      expect(session.sourceValidatedCommit).toBeTruthy();
    });

    it("blocks with the install command and its error when the retry fails", async () => {
      const { fixture, validated, installRuns } = await setupFixture("never");

      const result = await runCli(fixture, fixture.repo, ["validate"]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        "Dependency install failed twice, so validation did not run. Setup retry failed (7):",
      );
      expect(result.stderr).toContain(process.execPath);
      expect(result.stderr).toContain("ERR_PNPM_OUTDATED_LOCKFILE stale");
      expect(await installRuns()).toBe(2);
      await expect(readFile(validated, "utf8")).rejects.toThrow();
      const [session] = await sessions(fixture);
      expect(session.status).toBe("active");
      expect(session.setup).toMatchObject({
        state: "failed",
        retry: { state: "failed" },
      });
      expect(session.validationFailure).toBeUndefined();
      expect(session.sourceValidatedCommit).toBeUndefined();
    });

    it("does not rerun a healthy install", async () => {
      const { fixture, validated, installRuns } = await setupFixture("always");
      expect((await sessions(fixture))[0].setup.state).toBe("succeeded");

      const result = await runCli(fixture, fixture.repo, ["validate"]);

      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Dependency install needs");
      expect(await installRuns()).toBe(1);
      expect(await readFile(validated, "utf8")).toBe("ok");
      expect((await sessions(fixture))[0].setup.retry).toBeUndefined();
    });
  });

  it("runs setup in the integration worktree before validation", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, ".gitignore"), ".setup-ready\n");
    git(fixture.repo, "add", ".gitignore");
    git(fixture.repo, "commit", "-m", "ignore setup marker");
    await updateConfig(fixture, (config) => {
      config.repositories[0].setupCommands = [
        [
          process.execPath,
          "-e",
          'require("fs").writeFileSync(".setup-ready", "ready\\n")',
        ],
      ];
      config.repositories[0].integrationValidationCommands = [
        [
          process.execPath,
          "-e",
          'if (!require("fs").existsSync(".setup-ready")) process.exit(9)',
        ],
      ];
    });
    const worktree = await addWorktree(fixture, "setup-integration");
    await runCliOk(fixture, worktree, [
      "begin",
      "--summary",
      "integration setup task",
    ]);
    commitFile(worktree, "setup.txt", "change\n", "setup source commit");

    const result = await runCli(fixture, worktree, [
      "integrate",
      "--summary",
      "integration setup complete",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.indexOf("Running setup command:")).toBeLessThan(
      result.stdout.indexOf("Running validation:"),
    );
  });
});
