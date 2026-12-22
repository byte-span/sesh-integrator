// @slow-test (see docs/development.md, "Test tiers")
// @covers src/doctor.ts src/audit.ts src/auto-config.ts src/benchmark.ts
// @covers src/skill.ts GLOBAL_AGENTS_SNIPPET.md
// Doctor, legacy audit, auto-configuration and the benchmark command.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cli,
  createUncheckedFixture as createFixture,
  exists,
  managedBlock,
  removeTemporaryRoots,
  runCli,
  snapshot,
  updateConfig,
} from "./handoff-fixture.js";
import { harnessHomeEnv } from "./harness-env.js";

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("audits legacy artifacts without mutating them", async () => {
    const fixture = await createFixture();
    const legacySource = join(
      fixture.auditHome,
      "Developer",
      "tools",
      "codex-integrator",
    );
    const legacyState = join(fixture.auditHome, ".codex-integrator");
    const legacySkill = join(
      fixture.auditHome,
      ".agents",
      "skills",
      "codex-integrator-workflow",
    );
    await mkdir(legacySource, { recursive: true });
    await mkdir(legacyState, { recursive: true });
    await mkdir(legacySkill, { recursive: true });
    await mkdir(join(fixture.auditHome, ".codex"), { recursive: true });
    await writeFile(join(legacySource, "keep.txt"), "keep source\n");
    await writeFile(join(legacyState, "state.json"), '{"keep":true}\n');
    await writeFile(join(legacySkill, "SKILL.md"), "legacy skill\n");
    await writeFile(
      join(fixture.auditHome, ".codex", "AGENTS.md"),
      "use codex-integrator\n",
    );
    const before = await snapshot(fixture.auditHome);
    const runtimeBefore = await snapshot(fixture.runtime);
    const result = await runCli(fixture, fixture.repo, ["audit-legacy"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("FOUND     Old source directory");
    expect(result.stdout).toContain("Nothing was changed");
    expect(await snapshot(fixture.auditHome)).toEqual(before);
    expect(await snapshot(fixture.runtime)).toEqual(runtimeBefore);
  });

  it("reports READY without requiring repository-managed guidance", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.codexCommand = process.execPath;
      config.repositories[0].sourceValidationCommands = [
        [process.execPath, "--version"],
      ];
      config.repositories[0].integrationValidationCommands = [
        [process.execPath, "--version"],
      ];
    });
    await mkdir(join(fixture.auditHome, ".codex"), { recursive: true });
    execFileSync(process.execPath, [cli, "skill", "install"], {
      env: harnessHomeEnv(fixture.auditHome, {
        SESH_INTEGRATOR_HOME: fixture.runtime,
      }),
      stdio: "pipe",
    });
    await writeFile(
      join(fixture.auditHome, ".codex", "AGENTS.md"),
      managedBlock(
        await readFile(join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md"), "utf8"),
      ),
    );
    await mkdir(join(fixture.auditHome, "Library", "LaunchAgents"), {
      recursive: true,
    });
    const beforeHome = await snapshot(fixture.auditHome);
    const beforeRuntime = await snapshot(fixture.runtime);

    const result = await runCli(fixture, fixture.repo, ["doctor"]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("seshx doctor (read-only)");
    expect(result.stdout).toContain("PASS  Workflow skill");
    expect(result.stdout).toContain("PASS  Registered repository");
    expect(result.stdout).toContain("READY");
    expect(await snapshot(fixture.auditHome)).toEqual(beforeHome);
    expect(await snapshot(fixture.runtime)).toEqual(beforeRuntime);
    expect(await exists(join(fixture.repo, "AGENTS.md"))).toBe(false);
    for (const instructions of [
      "# Project conventions\nUse the repository's coding style.\n",
      "<!-- codex-handoff:managed:start -->\nOutdated generated instructions.\n",
    ]) {
      await writeFile(join(fixture.repo, "AGENTS.md"), instructions);
      const result = await runCli(fixture, fixture.repo, ["doctor"]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Repository guidance");
      expect(await readFile(join(fixture.repo, "AGENTS.md"), "utf8")).toBe(
        instructions,
      );
    }
  });

  it("reports stale global detached/default-branch guidance", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.codexCommand = process.execPath;
    });
    await mkdir(join(fixture.auditHome, ".codex"), { recursive: true });
    await writeFile(
      join(fixture.auditHome, ".codex", "AGENTS.md"),
      "Use sesh-integrator-workflow. Do not begin the workflow on the repository default branch.\n",
    );

    const result = await runCli(fixture, fixture.repo, ["doctor"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("FAIL  Global guidance");
    expect(result.stdout).toContain("contains stale wording");
  });

  it("auto-configures safe package scripts for an existing registration", async () => {
    const fixture = await createFixture();
    await writeFile(
      join(fixture.repo, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    await writeFile(
      join(fixture.repo, "package.json"),
      `${JSON.stringify(
        {
          packageManager: "pnpm@10.14.0",
          scripts: {
            "format:check": "prettier --check .",
            typecheck: "tsc --noEmit",
            lint: "eslint .",
            test: "vitest run",
            build: "tsc",
            "test:e2e": "playwright test",
            deploy: "deploy-production",
            "handoff:post-integration": "notify-integration",
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await runCli(fixture, fixture.repo, [
      "register",
      "--auto-config",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Auto-configuration detected pnpm");
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    expect(config.repositories[0].setupCommands).toEqual([
      ["corepack", "pnpm", "install", "--frozen-lockfile"],
    ]);
    expect(config.repositories[0].setupCommandPolicy).toBe("advisory");
    expect(config.repositories[0].sourceValidationCommands).toEqual([
      {
        parallel: [
          ["corepack", "pnpm", "run", "format:check"],
          ["corepack", "pnpm", "run", "typecheck"],
          ["corepack", "pnpm", "run", "lint"],
          ["corepack", "pnpm", "run", "test"],
        ],
      },
    ]);
    expect(config.repositories[0].integrationValidationCommands).toEqual([
      {
        parallel: [
          ["corepack", "pnpm", "run", "format:check"],
          ["corepack", "pnpm", "run", "typecheck"],
          ["corepack", "pnpm", "run", "lint"],
          ["corepack", "pnpm", "run", "test"],
        ],
      },
      ["corepack", "pnpm", "run", "build"],
    ]);
    expect(config.repositories[0].validationTiers).toEqual([
      {
        name: "docs",
        paths: [
          "**/*.md",
          "**/*.mdx",
          "LICENSE",
          "LICENSE.*",
          "NOTICE",
          "NOTICE.*",
        ],
        sourceValidationCommands: [],
        integrationValidationCommands: [],
        bypassIntegrationWorktree: true,
      },
      {
        name: "tests",
        paths: [
          "**/*.test.*",
          "**/*.spec.*",
          "**/__tests__/**",
          "test/**",
          "tests/**",
        ],
        sourceValidationCommands: [
          {
            parallel: [
              ["corepack", "pnpm", "run", "typecheck"],
              ["corepack", "pnpm", "run", "test"],
            ],
          },
        ],
        integrationValidationCommands: [
          {
            parallel: [
              ["corepack", "pnpm", "run", "typecheck"],
              ["corepack", "pnpm", "run", "test"],
            ],
          },
        ],
      },
    ]);
    expect(config.repositories[0].postIntegrationCommands).toEqual([
      ["corepack", "pnpm", "run", "handoff:post-integration"],
    ]);
    expect(JSON.stringify(config)).not.toContain("test:e2e");
    expect(JSON.stringify(config)).not.toContain("deploy-production");
  });

  it("auto-configures setup for a non-JavaScript repository", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.repo, "uv.lock"), "version = 1\n");

    const result = await runCli(fixture, fixture.repo, [
      "register",
      "--auto-config",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Auto-configuration detected uv");
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    expect(config.repositories[0].setupCommands).toEqual([
      ["uv", "sync", "--frozen"],
    ]);
    expect(config.repositories[0].setupCommandPolicy).toBe("advisory");
  });

  it("stores an explicit setup command for an unknown ecosystem", async () => {
    const fixture = await createFixture();

    const result = await runCli(fixture, fixture.repo, [
      "register",
      "--setup-command",
      '["make","bootstrap"]',
    ]);

    expect(result.code, result.stderr).toBe(0);
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    expect(config.repositories[0].setupCommands).toEqual([
      ["make", "bootstrap"],
    ]);
    expect(config.repositories[0].setupCommandPolicy).toBe("required");
  });

  it("preserves configured commands and supports explicit handoff scripts", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.repositories[0].sourceValidationCommands = [
        [process.execPath, "--version"],
      ];
    });
    await writeFile(
      join(fixture.repo, "package.json"),
      `${JSON.stringify(
        {
          scripts: {
            "handoff:source": "custom-source-check",
            "handoff:integration": "custom-integration-check",
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await runCli(fixture, fixture.repo, [
      "register",
      fixture.repo,
      "--auto-config",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Preserved existing: source validation");
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    expect(config.repositories[0].sourceValidationCommands).toEqual([
      [process.execPath, "--version"],
    ]);
    expect(config.repositories[0].integrationValidationCommands).toEqual([
      ["npm", "run", "handoff:integration"],
    ]);
    expect(config.repositories[0].postIntegrationCommands).toEqual([]);
  });

  it("reports NOT READY with actionable installation and validation failures", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.codexCommand = process.execPath;
    });

    const result = await runCli(fixture, fixture.repo, ["doctor"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("FAIL  Workflow skill");
    expect(result.stdout).toContain("FAIL  Global guidance");
    expect(result.stdout).toContain("no commands configured");
    expect(result.stdout).toContain("NOT READY");
  });

  it("checks registration for the sesh-integrator repository too", async () => {
    const fixture = await createFixture();

    const result = await runCli(fixture, process.cwd(), ["doctor"]);

    expect(result.stdout).toContain("Current repository: not registered");
    expect(result.code).toBe(1);
  });

  it("benchmarks disposable small, large, conflict, and concurrent scenarios", async () => {
    const fixture = await createFixture();
    const result = await runCli(fixture, fixture.repo, [
      "benchmark",
      "--runs",
      "1",
      "--json",
    ]);

    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.results.map((item: any) => item.scenario)).toEqual([
      "small-clean",
      "large-clean",
      "large-dirty",
      "conflict",
      "concurrent",
    ]);
    expect(report.results.every((item: any) => item.p95Ms >= 0)).toBe(true);
  });
});
