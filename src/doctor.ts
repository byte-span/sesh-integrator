import { checksWithoutTestCounts, withChecks } from "./checks.js";
import { worktreePaths } from "./worktree-location.js";
import { probeCapabilities, formatCapabilityReport } from "./capabilities.js";
import {
  harnessInfo,
  harnessCommand,
  installedHarnesses,
  validateHarnessConfig,
  type Harness,
} from "./harness.js";
import { isRepositoryDisabled, repositoryCommonDir } from "./enablement.js";
import {
  CONTRACT,
  HARNESS_LIST_VERSION,
  compareVersions,
} from "./skill-contract.mjs";
import {
  skillStatus,
  skillTargetStatus,
  skillVersion,
  type SkillRow,
} from "./skill.js";
import { constants } from "node:fs";
import { access, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectLegacyFindings } from "./audit.js";
import { inspectGit, refCommit } from "./git.js";
import { targetBranch, targetBranchSource } from "./promotion.js";
import { pullRequestPromotion } from "./pull-request.js";
import { run } from "./process.js";
import {
  applyGlobalTargetPolicy,
  runtimePaths,
  validateRepositoryConfig,
  validateSharedSetting,
} from "./runtime.js";
import {
  applyConfigIncludes,
  includeProblems,
  loadConfigIncludes,
  redundantLocalEntries,
} from "./config-include.js";
import type { Config, RepositoryConfig } from "./types.js";
import {
  isValidationStepList,
  queueBypassConfigError,
  validationFilePathsConfigError,
} from "./validation.js";

type CheckState = "PASS" | "SKIP" | "WARN" | "FAIL";

interface Check {
  state: CheckState;
  label: string;
  detail: string;
}

const MANAGED_START = "<!-- codex-handoff:managed:start -->";
const MANAGED_END = "<!-- codex-handoff:managed:end -->";
const STALE_CONCURRENCY_RULES = [
  /do not begin[^.\n]{0,200}(?:default branch|detached)/i,
  /(?:an|any|one) active session[^.\n]{0,200}(?:blocks?|prevents?|forbids?)[^.\n]{0,120}(?:new|another|unrelated) (?:task|session)/i,
  /(?:cannot|must not|do not) (?:start|begin|create)[^.\n]{0,180}(?:while|when)[^.\n]{0,120}(?:active|existing) session/i,
];

export async function doctorCommand(
  cwd = process.cwd(),
  harness: Harness = "codex",
): Promise<void> {
  const readiness = await probeCapabilities(cwd);
  process.stdout.write(formatCapabilityReport(readiness));
  const selectedHarness = harnessInfo[harness];
  const checks: Check[] = [];
  if (readiness?.failures.length)
    checks.push(
      fail(
        "Execution capabilities",
        "See operation evidence and recovery choices above",
      ),
    );
  const major = Number(process.versions.node.split(".")[0]);
  checks.push(
    major >= 20
      ? pass("Node.js", process.version)
      : fail("Node.js", `${process.version}; version 20 or newer is required`),
  );
  checks.push(await executableCheck("Git", "git", ["--version"]));

  const paths = runtimePaths();
  const requiredPaths = [
    paths.config,
    paths.state,
    paths.sessions,
    paths.locks,
    paths.logs,
    (await worktreePaths()).worktrees,
  ];
  const missingPaths: string[] = [];
  for (const path of requiredPaths) {
    if (!(await exists(path))) missingPaths.push(path);
  }
  checks.push(
    missingPaths.length === 0
      ? pass("Runtime", paths.root)
      : fail("Runtime", `missing ${missingPaths.join(", ")}; run seshx init`),
  );
  let config: Config | undefined;
  try {
    config = JSON.parse(await readFile(paths.config, "utf8")) as Config;
    // Included settings apply first, as for every other command.
    if (config && typeof config === "object")
      await loadConfigIncludes(config, paths.root, validateSharedSetting);
    for (const repository of config.repositories ?? []) {
      repository.setupCommands ??= [];
      repository.validationTiers ??= [];
      repository.postIntegrationCommands ??= [];
    }
    validateConfig(config);
    for (const repository of config.repositories) {
      applyGlobalTargetPolicy(config, repository);
    }
    checks.push(pass("Configuration", paths.config));
  } catch (error) {
    checks.push(fail("Configuration", errorMessage(error)));
  }
  if (config && Array.isArray(config.repositories)) {
    await applyConfigIncludes(config, paths.root, validateRepositoryConfig);
    const includes = config.includeReports;
    if (includes) {
      const problems = includes.flatMap(includeProblems);
      const redundant = includes.flatMap(redundantLocalEntries);
      const settings = includes.reduce(
        (sum, report) =>
          sum +
          (report.settings ?? []).filter((item) => item.outcome === "used")
            .length,
        0,
      );
      checks.push(
        problems.length === 0
          ? pass(
              "Configuration includes",
              `${includes.length} include(s), ${includes.reduce((sum, report) => sum + report.loaded.length, 0)} registration(s) and ${settings} setting(s) loaded${redundant.length ? `; config.json repeats ${redundant.length} included value(s) (${redundant.join(", ")}); see seshx status` : ""}`,
            )
          : warn("Configuration includes", problems.join("; ")),
      );
    }
  }

  if (config)
    checks.push(
      await executableCheck(
        selectedHarness.name,
        harnessCommand(config, harness),
        selectedHarness.versionArgs,
      ),
    );
  checks.push(
    pass(
      "Agent features",
      "current-session recovery, nested resolution, and automated diagnosis",
    ),
  );

  const home = process.env.PARALLEL_INTEGRATOR_DOCTOR_HOME ?? homedir();
  checks.push(...skillChecks(home, harness));

  const agentsPath = join(
    home,
    selectedHarness.directory,
    selectedHarness.instructions,
  );
  const bundledGuidancePath = fileURLToPath(
    new URL("../GLOBAL_AGENTS_SNIPPET.md", import.meta.url),
  );
  try {
    const [guidance, bundledGuidance] = await Promise.all([
      readFile(agentsPath, "utf8"),
      readFile(bundledGuidancePath, "utf8"),
    ]);
    const normalizedGuidance = normalizeText(guidance);
    const normalizedBundledGuidance = normalizeText(bundledGuidance);
    const managed = managedSection(normalizedGuidance);
    const expected = managedBlock(normalizedBundledGuidance);
    const conflictingBranchRule = hasStaleConcurrencyRule(normalizedGuidance);
    checks.push(
      conflictingBranchRule
        ? fail(
            "Global guidance",
            `${agentsPath} contains stale wording that blocks supported session starts; synchronize it with ${bundledGuidancePath}`,
          )
        : managed === expected
          ? pass("Global guidance", agentsPath)
          : fail(
              "Global guidance",
              `${agentsPath} differs from the bundled policy; synchronize it with ${bundledGuidancePath}`,
            ),
    );
  } catch (error) {
    checks.push(fail("Global guidance", errorMessage(error)));
  }

  if (config) checks.push(...(await repositoryChecks(config, cwd)));
  checks.push(await lockCheck(paths.locks));
  checks.push(...legacyChecks(await collectLegacyFindings()));

  process.stdout.write("seshx doctor (read-only)\n\n");
  for (const check of checks) {
    process.stdout.write(
      `${check.state.padEnd(5)} ${check.label}: ${check.detail}\n`,
    );
  }

  const failures = checks.filter((check) => check.state === "FAIL").length;
  const warnings = checks.filter((check) => check.state === "WARN").length;
  process.stdout.write(
    failures === 0
      ? `\nREADY${warnings ? ` WITH ${warnings} WARNING${warnings === 1 ? "" : "S"}` : ""}\n`
      : `\nNOT READY (${failures} failure${failures === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"})\n`,
  );
  if (failures > 0) process.exitCode = 1;
}

async function repositoryChecks(config: Config, cwd: string): Promise<Check[]> {
  try {
    if (isRepositoryDisabled(config, await repositoryCommonDir(cwd)))
      return [
        skip("Current repository", "disabled; run seshx enable to re-enable"),
      ];
  } catch {
    /* Outside Git: inspect registered repositories. */
  }
  if (config.repositories.length === 0) {
    return [
      fail(
        "Repositories",
        "none registered; run seshx register from a project",
      ),
    ];
  }

  let currentCommonDir: string | undefined;
  try {
    currentCommonDir = await realpath((await inspectGit(cwd)).gitCommonDir);
  } catch {
    // Outside a Git worktree, check every configured repository.
  }
  const repositories = currentCommonDir
    ? config.repositories.filter(
        (repository) => repository.gitCommonDir === currentCommonDir,
      )
    : config.repositories;
  if (currentCommonDir && repositories.length === 0) {
    return [fail("Current repository", "not registered; run seshx register")];
  }

  const checks: Check[] = [];
  for (const repository of repositories) {
    if (isRepositoryDisabled(config, repository.gitCommonDir)) {
      checks.push(
        skip(
          `Repository (${repository.path})`,
          "disabled; run seshx enable to re-enable",
        ),
      );
      continue;
    }
    checks.push(await repositoryCheck(repository));
    checks.push(await branchDestinationCheck(repository));
    const remotePromotion = pullRequestPromotion(repository);
    if (remotePromotion) {
      checks.push(await pullRequestPromotionCheck(repository));
    }
    checks.push(
      repository.setupCommands.length > 0
        ? pass(
            `Worktree setup (${repository.path})`,
            `${repository.setupCommands.length} command(s)${repository.setupBypassBuildQueue === true ? "; bypassing the build queue" : ""}`,
          )
        : warn(
            `Worktree setup (${repository.path})`,
            "no commands configured; registration found no setup requirement",
          ),
    );
    let validation;
    try {
      validation = await withChecks(repository, repository.path);
    } catch (error) {
      checks.push(
        fail(
          `Validation (${repository.path})`,
          `no commands configured or invalid checks: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    if (validation)
      checks.push(
        validation.sourceValidationCommands.length > 0
          ? pass(
              `Source validation (${repository.path})`,
              `${validation.sourceValidationCommands.length} step(s)`,
            )
          : warn(
              `Source validation (${repository.path})`,
              "no commands configured",
            ),
      );
    if (validation)
      checks.push(
        validation.integrationValidationCommands.length > 0
          ? pass(
              `Integration validation (${repository.path})`,
              `${validation.integrationValidationCommands.length} step(s)`,
            )
          : warn(
              `Integration validation (${repository.path})`,
              "no commands configured",
            ),
      );
    if (validation) {
      const uncounted = await checksWithoutTestCounts(
        [validation, ...(validation.validationTiers ?? [])].flatMap((scope) => [
          ...scope.sourceValidationCommands,
          ...scope.integrationValidationCommands,
        ]),
        repository.path,
      ).catch(() => []);
      if (uncounted.length)
        checks.push(
          warn(
            `Test counts (${repository.path})`,
            `no way to report test counts for ${uncounted.join(", ")}; add a progress declaration to checks.json (docs/configuration.md, Test progress)`,
          ),
        );
    }
    checks.push(
      (repository.validationTiers ?? []).length > 0
        ? pass(
            `Validation tiers (${repository.path})`,
            `${repository.validationTiers!.length} tier(s)${queueBypassTiers(repository)}`,
          )
        : warn(
            `Validation tiers (${repository.path})`,
            "none configured; all changes use full validation",
          ),
    );
  }
  return checks;
}

async function pullRequestPromotionCheck(
  repository: RepositoryConfig,
): Promise<Check> {
  const promotion = pullRequestPromotion(repository)!;
  const head =
    promotion.mode === "session-branch"
      ? "<per-session source branch>"
      : targetBranch(repository);
  for (const branch of [
    promotion.productionBranch,
    ...(promotion.mode === "shared-target" ? [head] : []),
  ]) {
    const valid = await run("git", ["check-ref-format", "--branch", branch], {
      cwd: repository.path,
    });
    if (valid.code !== 0) {
      return fail(
        `Pull-request promotion (${repository.path})`,
        `invalid branch name ${branch}`,
      );
    }
  }
  const remote = await run("git", ["remote", "get-url", promotion.remote], {
    cwd: repository.path,
  });
  if (remote.code !== 0) {
    return fail(
      `Pull-request promotion (${repository.path})`,
      `remote ${promotion.remote} is not configured`,
    );
  }
  const auth = await run("gh", ["auth", "status"], { cwd: repository.path });
  if (auth.code !== 0) {
    return fail(
      `Pull-request promotion (${repository.path})`,
      "GitHub CLI authentication is unavailable; run gh auth login",
    );
  }
  return pass(
    `Pull-request promotion (${repository.path})`,
    `${promotion.mode}; ${head} -> ${promotion.productionBranch} via ${promotion.remote}`,
  );
}

async function branchDestinationCheck(
  repository: RepositoryConfig,
): Promise<Check> {
  const target = targetBranch(repository);
  if (target === repository.integrationBranch) {
    if (repository.targetBranch === undefined) {
      return fail(
        `Branch destinations (${repository.path})`,
        `ambiguous historical configuration: integrationBranch equals defaultBranch (${target}) while targetBranch is omitted`,
      );
    }
    return warn(
      `Branch destinations (${repository.path})`,
      `integrationBranch and targetBranch both resolve to ${target}; this explicit legacy-style opt-in has no separate final promotion ref`,
    );
  }
  const [targetHead, stagingHead] = await Promise.all([
    refCommit(repository.path, `refs/heads/${target}`),
    refCommit(repository.path, `refs/heads/${repository.integrationBranch}`),
  ]);
  if (!targetHead) {
    return fail(
      `Branch destinations (${repository.path})`,
      `target branch ${target} does not exist`,
    );
  }
  if (!stagingHead || stagingHead === targetHead) {
    return pass(
      `Branch destinations (${repository.path})`,
      `staging ${repository.integrationBranch}; target ${target} (${targetBranchSource(repository)})`,
    );
  }
  const [stagingBehind, targetBehind] = await Promise.all([
    run("git", ["merge-base", "--is-ancestor", stagingHead, targetHead], {
      cwd: repository.path,
    }),
    run("git", ["merge-base", "--is-ancestor", targetHead, stagingHead], {
      cwd: repository.path,
    }),
  ]);
  if (stagingBehind.code === 0) {
    return pass(
      `Branch destinations (${repository.path})`,
      `staging ${repository.integrationBranch} can fast-forward to target ${target}`,
    );
  }
  if (targetBehind.code === 0) {
    return warn(
      `Branch destinations (${repository.path})`,
      `staging ${repository.integrationBranch} is ahead of target ${target}; run seshx reconcile`,
    );
  }
  return fail(
    `Branch destinations (${repository.path})`,
    `staging ${repository.integrationBranch} and target ${target} have diverged; manual review required`,
  );
}

async function repositoryCheck(repository: RepositoryConfig): Promise<Check> {
  try {
    const context = await inspectGit(repository.path);
    const actual = await realpath(context.gitCommonDir);
    const configured = await realpath(repository.gitCommonDir);
    return actual === configured
      ? pass("Registered repository", repository.path)
      : fail(
          "Registered repository",
          `${repository.path} Git directory does not match configuration`,
        );
  } catch (error) {
    return fail("Registered repository", errorMessage(error));
  }
}

async function lockCheck(path: string): Promise<Check> {
  try {
    const locks = (await readdir(path)).filter((name) =>
      name.endsWith(".lock"),
    );
    return locks.length === 0
      ? pass("Integration locks", "none")
      : warn("Integration locks", `${locks.length} active; run seshx status`);
  } catch (error) {
    return fail("Integration locks", errorMessage(error));
  }
}

function legacyChecks(
  findings: Awaited<ReturnType<typeof collectLegacyFindings>>,
): Check[] {
  const conflicts = findings.filter(
    (finding) =>
      finding.state === "FOUND" &&
      (finding.label === "Old global skill" ||
        finding.label === "Legacy LaunchAgent plist" ||
        finding.label === "Loaded legacy launchctl job" ||
        finding.label.startsWith("Legacy Git hooks")),
  );
  const uncertain = findings.filter(
    (finding) =>
      finding.state === "UNKNOWN" &&
      (finding.label === "Legacy LaunchAgent plist" ||
        finding.label === "Loaded legacy launchctl job" ||
        finding.label.startsWith("Legacy Git hooks")),
  );
  if (conflicts.length > 0) {
    return [
      fail(
        "Legacy automation",
        `${conflicts.map((finding) => finding.label).join(", ")}; run seshx audit-legacy`,
      ),
    ];
  }
  if (uncertain.length > 0) {
    return [
      warn(
        "Legacy automation",
        `could not verify ${uncertain.map((finding) => finding.label).join(", ")}; run seshx audit-legacy`,
      ),
    ];
  }
  return [pass("Legacy automation", "no active legacy trigger found")];
}

async function executableCheck(
  label: string,
  command: string,
  args: string[],
): Promise<Check> {
  try {
    const result = await run(command, args, { timeoutMs: 10_000 });
    const detail = (result.stdout || result.stderr).trim().split("\n")[0];
    return result.code === 0
      ? pass(label, detail || command)
      : fail(label, `${command} exited ${result.code}`);
  } catch (error) {
    return fail(label, `${command}: ${errorMessage(error)}`);
  }
}

function validateConfig(config: Config): void {
  if (
    !config ||
    (config.lockWaitSeconds !== undefined &&
      typeof config.lockWaitSeconds !== "number") ||
    !Array.isArray(config.repositories)
  ) {
    throw new Error("invalid config.json structure");
  }
  if (
    config.defaultTargetBranch !== undefined &&
    (typeof config.defaultTargetBranch !== "string" ||
      config.defaultTargetBranch.length === 0)
  ) {
    throw new Error("invalid defaultTargetBranch");
  }
  if (!validDefaultPromotionConfig(config.defaultPromotion)) {
    throw new Error("invalid defaultPromotion");
  }
  validateHarnessConfig(config);
  for (const repository of config.repositories) {
    if (
      typeof repository.path !== "string" ||
      typeof repository.gitCommonDir !== "string" ||
      typeof repository.defaultBranch !== "string" ||
      repository.defaultBranch.length === 0 ||
      typeof repository.integrationBranch !== "string" ||
      repository.integrationBranch.length === 0 ||
      (repository.targetBranch !== undefined &&
        (typeof repository.targetBranch !== "string" ||
          repository.targetBranch.length === 0)) ||
      (repository.promotion !== undefined &&
        !validPromotionConfig(repository.promotion)) ||
      !Array.isArray(repository.setupCommands) ||
      (repository.setupCommandPolicy !== undefined &&
        repository.setupCommandPolicy !== "advisory" &&
        repository.setupCommandPolicy !== "required") ||
      !isValidationStepList(repository.sourceValidationCommands) ||
      !isValidationStepList(repository.integrationValidationCommands) ||
      (repository.validationCache !== undefined &&
        repository.validationCache !== "off" &&
        repository.validationCache !== "session" &&
        repository.validationCache !== "repository") ||
      (repository.targetCheck !== undefined &&
        typeof repository.targetCheck !== "boolean") ||
      (repository.changedTestRepeats !== undefined &&
        (!Number.isInteger(repository.changedTestRepeats) ||
          repository.changedTestRepeats < 0 ||
          repository.changedTestRepeats > 10)) ||
      (repository.validationTiers !== undefined &&
        (!Array.isArray(repository.validationTiers) ||
          repository.validationTiers.some(
            (tier) =>
              typeof tier.name !== "string" ||
              !Array.isArray(tier.paths) ||
              !isValidationStepList(tier.sourceValidationCommands) ||
              !isValidationStepList(tier.integrationValidationCommands),
          )))
    ) {
      throw new Error("invalid repository entry in config.json");
    }
    const queueBypassError = queueBypassConfigError(repository);
    if (queueBypassError) throw new Error(queueBypassError);
    const validationFilePathsError = validationFilePathsConfigError(repository);
    if (validationFilePathsError) throw new Error(validationFilePathsError);
    if (
      repository.targetBranch === undefined &&
      (repository.integrationBranch === repository.defaultBranch ||
        repository.integrationBranch ===
          (config.defaultTargetBranch ?? repository.defaultBranch))
    ) {
      throw new Error(
        `ambiguous repository entry: integrationBranch ${repository.integrationBranch} equals the default or effective target while targetBranch is omitted`,
      );
    }
    if (
      repository.promotion?.type === "pull-request" &&
      repository.promotion.mode !== "session-branch" &&
      (repository.promotion.productionBranch ?? repository.defaultBranch) ===
        (repository.targetBranch ??
          config.defaultTargetBranch ??
          repository.defaultBranch)
    ) {
      throw new Error(
        "pull-request promotion target and production branches must differ",
      );
    }
  }
}

function validPromotionConfig(
  promotion: RepositoryConfig["promotion"],
): boolean {
  if (!promotion || promotion.type === "none") return true;
  return (
    promotion.type === "pull-request" &&
    (promotion.mode === undefined ||
      promotion.mode === "shared-target" ||
      promotion.mode === "session-branch") &&
    (promotion.productionBranch === undefined ||
      (typeof promotion.productionBranch === "string" &&
        promotion.productionBranch.length > 0)) &&
    (promotion.remote === undefined ||
      (typeof promotion.remote === "string" && promotion.remote.length > 0)) &&
    validParticipantList(promotion.reviewers) &&
    validParticipantList(promotion.assignees)
  );
}

function validDefaultPromotionConfig(
  promotion: Config["defaultPromotion"],
): boolean {
  return (
    promotion === undefined ||
    (typeof promotion === "object" &&
      promotion !== null &&
      validParticipantList(promotion.reviewers) &&
      validParticipantList(promotion.assignees))
  );
}

function validParticipantList(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((name) => typeof name === "string" && name.length > 0))
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function pass(label: string, detail: string): Check {
  return { state: "PASS", label, detail };
}

function skip(label: string, detail: string): Check {
  return { state: "SKIP", label, detail };
}

function warn(label: string, detail: string): Check {
  return { state: "WARN", label, detail };
}

function fail(label: string, detail: string): Check {
  return { state: "FAIL", label, detail };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeText(value: string): string {
  return value.replaceAll("\r\n", "\n").trim();
}

function managedBlock(contents: string): string {
  return contents.startsWith(MANAGED_START)
    ? contents
    : `${MANAGED_START}\n${contents}\n${MANAGED_END}`;
}

function managedSection(contents: string): string | undefined {
  const start = contents.indexOf(MANAGED_START);
  const end = contents.indexOf(MANAGED_END);
  if (start < 0 || end < start) return undefined;
  return contents.slice(start, end + MANAGED_END.length);
}

function hasStaleConcurrencyRule(contents: string): boolean {
  return STALE_CONCURRENCY_RULES.some((pattern) => pattern.test(contents));
}

export async function doctorInstalledCommand(
  cwd = process.cwd(),
): Promise<void> {
  const home = process.env.PARALLEL_INTEGRATOR_DOCTOR_HOME ?? homedir();
  const installed = installedHarnesses(home);
  if (!installed.length)
    throw new Error(
      "No harness workflow installed; run seshx setup --harness <name>",
    );
  for (const harness of installed) {
    process.stdout.write(`\nHarness: ${harnessInfo[harness].name}\n`);
    await doctorCommand(cwd, harness);
  }
}

/**
 * Skill install contract status: the selected harness's own copy, then every
 * detected harness directory. Read-only; normal seshx runs heal what they can.
 */
function skillChecks(home: string, harness: Harness): Check[] {
  const targetId = harnessInfo[harness].skillTarget;
  const checks: Check[] = [];
  let rows: SkillRow[];
  try {
    rows = skillStatus({ home });
    const own = targetId ? skillTargetStatus(targetId, { home }) : undefined;
    if (own) checks.push(workflowSkillCheck(own, harness));
  } catch (error) {
    return [fail("Workflow skill", errorMessage(error))];
  }
  const summary = rows
    .map(
      (row) =>
        `${row.target} ${row.state}${row.installedVersion ? ` ${row.installedVersion}` : ""}${row.error ? ` (${row.error})` : ""}`,
    )
    .join(", ");
  const label = `Skill contract (${CONTRACT}, harness list ${HARNESS_LIST_VERSION})`;
  checks.push(
    !rows.length
      ? warn(label, "no supported harness directory found")
      : rows.every((row) => row.state === "current")
        ? pass(label, summary)
        : warn(label, `${summary}; see seshx skill status`),
  );
  return checks;
}

function workflowSkillCheck(
  row: SkillRow & { owner?: string | undefined },
  harness: Harness,
): Check {
  const version = skillVersion();
  switch (row.state) {
    case "current":
      return pass("Workflow skill", `${row.dest} (${row.installedVersion})`);
    case "missing":
      return fail(
        "Workflow skill",
        `missing installation at ${row.dest}; run seshx setup --harness ${harness}`,
      );
    case "legacy":
      return warn(
        "Workflow skill",
        `${row.dest} was installed by an earlier seshx; the next seshx command adopts it, or run seshx skill install`,
      );
    case "stale":
      return compareVersions(row.installedVersion, version) > 0
        ? warn(
            "Workflow skill",
            `${row.dest} has ${row.installedVersion} from a newer seshx; this CLI bundles ${version}`,
          )
        : warn(
            "Workflow skill",
            `${row.dest} has ${row.installedVersion ?? "an older version"}; the next seshx command updates it to ${version}, or run seshx skill install`,
          );
    case "edited":
      return fail(
        "Workflow skill",
        `${row.dest} was edited after install; keep it, or run seshx skill install --replace-edited to back it up and replace it`,
      );
    case "unmanaged":
      return fail(
        "Workflow skill",
        `${row.dest} was not installed by seshx; run seshx skill install --replace-unmanaged to back it up and replace it`,
      );
    case "other-owner":
      return fail(
        "Workflow skill",
        `${row.dest} is managed by ${row.owner ?? "another tool"}`,
      );
    case "busy":
      return warn(
        "Workflow skill",
        `${row.dest} is being updated by another process; run seshx doctor again`,
      );
    case "error":
      return fail(
        "Workflow skill",
        `${row.dest}: ${row.error ?? "unexpected failure"}`,
      );
  }
}

function queueBypassTiers(repository: RepositoryConfig): string {
  const names = (repository.validationTiers ?? [])
    .filter((tier) => tier.bypassBuildQueue === true)
    .map((tier) => tier.name);
  return names.length ? `; bypassing the build queue: ${names.join(", ")}` : "";
}
