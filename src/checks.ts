import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { detectAutoConfig } from "./auto-config.js";
import { readConfig } from "./runtime.js";
import {
  inferTestRunner,
  looksLikeTestCheck,
  progressDeclarationError,
  type ProgressDeclaration,
} from "./test-counter.js";
import type {
  Command,
  RepositoryConfig,
  ValidationCommandSpec,
  ValidationStep,
} from "./types.js";
import { validationCommandValue } from "./validation.js";

const missing =
  "No validation checks. Add checks.json at the repository root (run seshx draft-checks and review its output), or register validation commands.";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(reason: string): never {
  throw new Error("Invalid checks.json: " + reason);
}

export async function withChecks(
  repository: RepositoryConfig,
  cwd: string,
): Promise<RepositoryConfig> {
  const file = join(cwd, "checks.json");
  try {
    if (!(await lstat(file)).isFile()) invalid("expected a regular file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (
      ![repository, ...(repository.validationTiers ?? [])].some(
        (r) =>
          r.sourceValidationCommands.length ||
          r.integrationValidationCommands.length,
      )
    )
      throw new Error(missing);
    return repository;
  }
  const raw = await readFile(file, "utf8");
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    invalid("expected JSON");
  }
  if (!record(data) || !record(data.checks))
    invalid("expected a checks object");
  const config = raw.includes("{{") ? await readConfig(true) : undefined;
  const layer = config?.repositories.find(
    (r) => r.gitCommonDir === repository.gitCommonDir,
  )?.includedFrom;
  const vars = layer ? config?.include?.[layer.number - 1]?.vars : undefined;
  const commands = new Map<string, Command>();
  for (const [name, args] of Object.entries(data.checks)) {
    if (
      !name.trim() ||
      !Array.isArray(args) ||
      !args.length ||
      !args.every((a) => typeof a === "string" && a.length) ||
      !args[0].trim()
    )
      invalid("expected a name and nonempty argument array for " + name);
    commands.set(
      name,
      args.map((arg: string) =>
        arg.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
          vars && Object.hasOwn(vars, key)
            ? vars[key]!
            : invalid("missing include variable " + key),
        ),
      ) as Command,
    );
  }
  const linux = data.linux === undefined ? [] : data.linux;
  if (!Array.isArray(linux) || !linux.every((n) => typeof n === "string"))
    invalid("linux must be an array of check names");
  for (const name of linux)
    if (!commands.has(name)) invalid("unknown linux check " + name);
  const progress: Record<string, unknown> =
    data.progress === undefined
      ? {}
      : record(data.progress)
        ? data.progress
        : invalid("progress must be an object keyed by check name");
  for (const [name, declaration] of Object.entries(progress)) {
    if (!commands.has(name)) invalid("unknown progress check " + name);
    const error = progressDeclarationError(declaration);
    if (error) invalid(`progress for ${name}: ${error}`);
  }
  // Windows hosts run these checks in the WSL2 guest; they use POSIX-only APIs.
  if (process.platform === "win32" && linux.length) {
    for (const name of linux)
      commands.set(name, [
        "wsl.exe",
        "--cd",
        cwd,
        "--exec",
        ...commands.get(name)!,
      ]);
  }
  function plan(value: unknown): ValidationStep[] {
    if (!Array.isArray(value)) invalid("source and integration must be arrays");
    const used = new Set<string>();
    function resolve(name: unknown) {
      if (typeof name !== "string" || !commands.has(name))
        invalid("unknown check " + String(name));
      if (used.has(name)) invalid("repeated check " + name);
      used.add(name);
      const declared = progress[name] as ProgressDeclaration | undefined;
      return {
        name,
        command: commands.get(name)!,
        ...(declared ? { progress: declared } : {}),
      };
    }
    return value.map((step) => {
      if (!Array.isArray(step)) return resolve(step);
      if (!step.length) invalid("empty parallel group");
      return { parallel: step.map(resolve) };
    });
  }
  const sourceValidationCommands = plan(data.source),
    integrationValidationCommands = plan(data.integration);
  if (!sourceValidationCommands.length && !integrationValidationCommands.length)
    throw new Error(missing);
  const tiers = data.tiers === undefined ? [] : data.tiers;
  if (!Array.isArray(tiers)) invalid("tiers must be an array");
  const validationTiers = tiers.map((t) => {
    if (
      !record(t) ||
      typeof t.name !== "string" ||
      !t.name.trim() ||
      t.name === "full" ||
      !Array.isArray(t.paths) ||
      !t.paths.length ||
      !t.paths.every((p) => typeof p === "string" && p.trim())
    )
      invalid("each tier needs a name and paths");
    // Only an existing registration can grant machine-level queue and reuse privileges.
    const policy = repository.validationTiers?.find(
      (r) =>
        r.name === t.name &&
        JSON.stringify(r.paths) === JSON.stringify(t.paths),
    );
    return {
      ...policy,
      name: t.name,
      paths: t.paths,
      sourceValidationCommands: plan(t.source),
      integrationValidationCommands: plan(t.integration),
    };
  });
  // Effective branch and promotion defaults are non-enumerable runtime properties.
  const effective = Object.defineProperties(
    {} as RepositoryConfig,
    Object.getOwnPropertyDescriptors(repository),
  );
  return Object.assign(effective, {
    sourceValidationCommands,
    integrationValidationCommands,
    validationTiers,
  });
}

export async function draftChecks(cwd: string) {
  const checks: Record<string, Command> = Object.create(null);
  const source: (string | string[])[] = [],
    integration: (string | string[])[] = [];
  const node = await detectAutoConfig(cwd);
  function script(command: Command) {
    const name = command[command.length - 1]!;
    checks[name] = command;
    return name;
  }
  function scripts(steps: ValidationStep[]) {
    return steps.map((step) =>
      !Array.isArray(step) && "parallel" in step
        ? step.parallel.map((e) => script(validationCommandValue(e)))
        : script(validationCommandValue(step)),
    );
  }
  if (node) {
    source.push(...scripts(node.sourceValidationCommands));
    integration.push(...scripts(node.integrationValidationCommands));
  }
  function add(name: string, command: Command) {
    checks[name] = command;
    source.push(name);
    integration.push(name);
  }
  async function contents(name: string) {
    try {
      return await readFile(join(cwd, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  const python =
    (await contents("pyproject.toml")) ?? (await contents("requirements.txt"));
  if (python !== undefined || (await contents("pytest.ini")) !== undefined) {
    if (python?.includes("ruff"))
      add("ruff", ["python", "-m", "ruff", "check", "."]);
    add("pytest", ["python", "-m", "pytest"]);
  }
  if ((await contents("Cargo.toml")) !== undefined)
    add("cargo-test", ["cargo", "test"]);
  if ((await contents("go.mod")) !== undefined)
    add("go-test", ["go", "test", "./..."]);
  const make = await contents("Makefile");
  for (const match of make?.matchAll(/^(check|test|lint|verify)\s*:/gm) ?? []) {
    add("make-" + match[1], ["make", match[1]!]);
    break;
  }
  if (!source.length && !integration.length)
    throw new Error(
      "No checks detected. Create checks.json with checks, source and integration.",
    );
  // Name each test check's runner, so its counts never depend on sniffing.
  const progress: Record<string, ProgressDeclaration> = Object.create(null);
  for (const [name, command] of Object.entries(checks)) {
    const runner = await inferTestRunner(command, cwd);
    if (runner) progress[name] = { runner };
  }
  return {
    checks,
    source,
    integration,
    ...(Object.keys(progress).length ? { progress } : {}),
  };
}

/**
 * Checks that look like test runs but have no way to report test counts:
 * no checks.json progress declaration and no runner their command shows.
 */
export async function checksWithoutTestCounts(
  steps: ValidationStep[],
  cwd: string,
): Promise<string[]> {
  const entries = new Map<string, ValidationCommandSpec>();
  for (const step of steps)
    for (const entry of !Array.isArray(step) && "parallel" in step
      ? step.parallel
      : [step])
      if (!Array.isArray(entry) && entry.name) entries.set(entry.name, entry);
  const missing: string[] = [];
  for (const [name, entry] of entries) {
    if (entry.progress || !looksLikeTestCheck(name, entry.command)) continue;
    if (!(await inferTestRunner(entry.command, cwd))) missing.push(name);
  }
  return missing.sort();
}
