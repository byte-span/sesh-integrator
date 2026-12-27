import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withChecks } from "../src/checks.js";
import { compareVersions, hashSkill } from "../src/skill-contract.mjs";
import type { RepositoryConfig } from "../src/types.js";
import { selectValidation } from "../src/validation.js";

/**
 * Every shipped version of the bundled skill, oldest first. Installed copies
 * carry managed-version (the package version), and normal runs only replace
 * copies with an older one, so a skill change without a version bump never
 * reaches installed copies. When the skill changes, bump package.json and
 * append its new version and hash here (docs/development.md).
 */
const SKILL_RELEASES = [
  {
    version: "0.1.0",
    hash: "sha256:a22ba9d4cc5a9cf1e82138668209e4cddb6b3c2e8dca9d753a4e01b519e573fb",
  },
  {
    version: "0.1.1",
    hash: "sha256:cef5d4712e3415c9a8e91eff7ea747e46d0896f03fa6b0b26204bdb18c96229b",
  },
  {
    version: "0.1.2",
    hash: "sha256:4f208e5cf469c7e80aeab9a0f6c9f348a0af180f9a93157b0e49a4eea325a668",
  },
  {
    version: "0.1.3",
    hash: "sha256:f837ef36ef008b9ca7180ecd68f8ffb4e9dd36f3f6112e21ca7cf96aa8f1b2a6",
  },
  {
    version: "0.1.4",
    hash: "sha256:f483c03a214fcdacc717976fc2fc64f1dd175c371dff920a520c65626f5960d1",
  },
  {
    version: "0.1.5",
    hash: "sha256:194f3a40bd26f57888cd7f1d759366cb886c8cb9af4ceb3cb9edaa905164a54d",
  },
  {
    version: "0.1.6",
    hash: "sha256:31a1ac05f78b4c0dba37fbb76cffa9258a1edebaa3bc33d5083648bf4a185571",
  },
  {
    version: "0.1.7",
    hash: "sha256:36ced638ad69e46552acd3108d6f95f8d54e1454b8b30143a3821c3561180071",
  },
  {
    version: "0.1.8",
    hash: "sha256:c863e2631a1e198c8994a65f79ce0d2ea83e7e267991d9c7ed6a741a6bcb96c3",
  },
];

describe("bundled workflow trigger policy", () => {
  it("validates every change under skill/ with the workflow policy test", async () => {
    const repository = await withChecks(
      {
        sourceValidationCommands: [],
        integrationValidationCommands: [],
      } as unknown as RepositoryConfig,
      process.cwd(),
    );
    for (const changed of [
      ["skill/sesh-integrator-workflow/SKILL.md"],
      ["skill/sesh-integrator-workflow/agents/openai.yaml"],
      // A docs tier must not claim a mixed docs and skill change.
      ["skill/sesh-integrator-workflow/SKILL.md", "docs/configuration.md"],
      ["skill/sesh-integrator-workflow/SKILL.md", "README.md"],
      ["skill/sesh-integrator-workflow/SKILL.md", "TASKS.json"],
    ])
      for (const phase of ["source", "integration"] as const) {
        const selected = selectValidation(repository, changed);
        const commands = JSON.stringify(
          phase === "source"
            ? selected.sourceCommands
            : selected.integrationCommands,
        );
        expect(commands, `${selected.name} tier for ${changed.join()}`).toMatch(
          /workflow-tests|"test"/,
        );
      }
  });

  it("uses configured reviewers and assignees for self-hosting pull requests", async () => {
    const policy = await readFile(join(process.cwd(), "AGENTS.md"), "utf8");

    expect(policy).toContain("Every pull request opened for this repository");
    expect(policy).toMatch(/configured reviewers\s+and assignees/);
    expect(policy).toContain("global and repository PR configuration");
    expect(policy).toContain("preserve existing assignments and review");
  });

  it("uses CLI-first managed source worktrees without application mode gates", async () => {
    const [guidance, skill] = await Promise.all([
      readFile(join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md"), "utf8"),
      readFile(
        join(process.cwd(), "skill", "sesh-integrator-workflow", "SKILL.md"),
        "utf8",
      ),
    ]);

    for (const policy of [guidance, skill]) {
      expect(policy).toContain("Enablement: disabled");
      expect(policy).toContain(
        "Only enable the repository when the user requests it",
      );
      expect(policy).toContain("begin --create-worktree");
      expect(policy).toContain("Continue task in:");
      expect(policy).toMatch(/dirty or staged|staged and unstaged/is);
      expect(policy).not.toMatch(/Local mode|Worktree mode/);
    }
  });

  it("keeps required completion fields even when a concise response is requested", async () => {
    const policies = await Promise.all([
      readFile(join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md"), "utf8"),
      readFile(
        join(process.cwd(), "skill", "sesh-integrator-workflow", "SKILL.md"),
        "utf8",
      ),
    ]);

    for (const policy of policies) {
      expect(policy).toContain("Requests for concision never override");
      expect(policy).toContain("pull-request URL");
      expect(policy).toContain("Completion summary");
      expect(policy).toContain("exact configuration");
      expect(policy).toContain("Never request, read, store, or print");
      expect(policy).toContain("secret values");
      expect(policy).toContain("must not replace known essential steps");
      expect(policy).toContain(
        "resolved integration prerequisites as completed",
      );
      expect(policy).toContain(
        "Recovery alone does not resolve recorded external setup actions",
      );
      expect(policy).toMatch(/also name the Ops\s+action that performs it/);
    }
  });

  it("never repeats a failed validation on unchanged code, and bounds safe retries of other failures", async () => {
    const policies = await Promise.all([
      readFile(join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md"), "utf8"),
      readFile(
        join(process.cwd(), "skill", "sesh-integrator-workflow", "SKILL.md"),
        "utf8",
      ),
    ]);

    for (const policy of policies) {
      expect(policy).toMatch(/never\s+rerun\s+it\s+on\s+unchanged\s+code/i);
      expect(policy).toContain('--retry "<what changed>"');
      expect(policy).toMatch(/safe/i);
      expect(policy).toMatch(/three\s+total\s+attempts/i);
      expect(policy).toMatch(/evidence, not (?:a )?verdict/i);
    }
  });

  it("leaves general security and registry policy ownership to shared instructions", async () => {
    const guidance = await readFile(
      join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md"),
      "utf8",
    );

    expect(guidance).toContain(
      "independently maintained shared agent instructions",
    );
    expect(guidance).toContain("does not replace or weaken them");
    expect(guidance).not.toContain(
      "## External services and production isolation",
    );
    expect(guidance).not.toContain("## Central secret requirements");
    expect(guidance).not.toContain("secret-sync/secret-configs/apps/");
  });

  it("bumps the package version whenever the bundled skill changes", async () => {
    const { version } = JSON.parse(
      await readFile(join(process.cwd(), "package.json"), "utf8"),
    ) as { version: string };
    for (const [index, release] of SKILL_RELEASES.entries())
      if (index > 0)
        expect(
          compareVersions(release.version, SKILL_RELEASES[index - 1]!.version),
          "SKILL_RELEASES versions must increase",
        ).toBe(1);
    const latest = SKILL_RELEASES.at(-1)!;
    expect(
      hashSkill(join(process.cwd(), "skill", "sesh-integrator-workflow")),
      "The bundled skill changed: bump the package.json version, then append { version, hash } to SKILL_RELEASES",
    ).toBe(latest.hash);
    expect(
      compareVersions(version, latest.version),
      `package.json version ${version} is older than the skill release ${latest.version}`,
    ).toBeGreaterThanOrEqual(0);
  });

  it("ships managed guidance and bounded self-hosting automation", async () => {
    const [timer, service, prePush, postMerge, syncDev] = await Promise.all([
      readFile(
        join(process.cwd(), "systemd", "sesh-integrator-health.timer"),
        "utf8",
      ),
      readFile(
        join(process.cwd(), "systemd", "sesh-integrator-health.service.in"),
        "utf8",
      ),
      readFile(join(process.cwd(), "scripts", "self-hosting-pre-push"), "utf8"),
      readFile(
        join(process.cwd(), "scripts", "self-hosting-post-merge"),
        "utf8",
      ),
      readFile(join(process.cwd(), "scripts", "self-hosting-sync-dev"), "utf8"),
    ]);

    expect(timer).toContain("OnUnitActiveSec=6h");
    expect(service).toContain("TimeoutStartSec=130");
    expect(prePush).toContain("merge-base --is-ancestor origin/main dev");
    expect(postMerge).not.toContain("merge --ff-only");
    expect(postMerge).not.toContain("install-machine-safeguards.sh");
    expect(syncDev).toContain("merge-base --is-ancestor dev origin/main");
  });
});
