import { gate, queueRoot, queueSettings } from "./build-queue.js";
import {
  QueueCancellation,
  QueueOwnershipUncertain,
  withQueueCancellation,
} from "./queued-process.js";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { commandFingerprint, runRequiredCommands } from "./process.js";
import { runtimePaths, writeJsonAtomic } from "./runtime.js";
import type {
  Command,
  RepositoryConfig,
  Session,
  SessionSetup,
  ValidationCacheEntry,
  ValidationStep,
} from "./types.js";
import { setupQueueBypass, validationCommandValue } from "./validation.js";

export async function runSetupWithCache(
  repository: RepositoryConfig,
  cwd: string,
): Promise<{ cacheHit: boolean }> {
  const fingerprint = await setupFingerprint(repository, cwd);
  const cachePath = fingerprint
    ? join(runtimePaths().cache, "setup", `${fingerprint}.json`)
    : undefined;
  if (
    cachePath &&
    (await exists(cachePath)) &&
    (await setupMarkerExists(cwd))
  ) {
    process.stdout.write("Using cached advisory setup.\n");
    return { cacheHit: true };
  }
  await runRequiredCommands(
    repository.setupCommands,
    cwd,
    "setup command",
    setupQueueBypass(repository),
  );
  if (cachePath && (await setupMarkerExists(cwd))) {
    await writeJsonAtomic(cachePath, {
      version: 1,
      fingerprint,
      cwd,
      completedAt: new Date().toISOString(),
    });
  }
  return { cacheHit: false };
}

export async function validationCacheFor(
  repository: RepositoryConfig,
  session: Session,
  tree: string,
  steps: ValidationStep[],
): Promise<Set<string>> {
  if (repository.validationCache === "off") return new Set();
  const available = new Set<string>();
  const entries = session.validationCacheEntries ?? [];
  for (const command of flattenSteps(steps)) {
    const fingerprint = validationFingerprint(repository, tree, command);
    if (entries.some((entry) => entry.fingerprint === fingerprint)) {
      available.add(commandFingerprint(command));
      continue;
    }
    if (
      repository.validationCache === "repository" &&
      (await exists(repositoryValidationPath(fingerprint)))
    ) {
      available.add(commandFingerprint(command));
    }
  }
  return available;
}

export async function recordValidationCache(
  repository: RepositoryConfig,
  session: Session,
  tree: string,
  command: Command,
): Promise<void> {
  if (repository.validationCache === "off") return;
  const entry: ValidationCacheEntry = {
    fingerprint: validationFingerprint(repository, tree, command),
    tree,
    command,
    completedAt: new Date().toISOString(),
  };
  session.validationCacheEntries ??= [];
  if (
    !session.validationCacheEntries.some(
      (candidate) => candidate.fingerprint === entry.fingerprint,
    )
  ) {
    session.validationCacheEntries.push(entry);
  }
  if (repository.validationCache === "repository") {
    await writeJsonAtomic(repositoryValidationPath(entry.fingerprint), {
      version: 1,
      repositoryId: session.repositoryId,
      ...entry,
    });
  }
}

function validationFingerprint(
  repository: RepositoryConfig,
  tree: string,
  command: Command,
): string {
  return digest({
    version: 2,
    environment: validationEnvironment(),
    repository: repository.gitCommonDir,
    tree,
    command: commandFingerprint(command),
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
  });
}

async function setupFingerprint(
  repository: RepositoryConfig,
  cwd: string,
): Promise<string | undefined> {
  if (
    repository.setupCommandPolicy !== "advisory" ||
    repository.setupCommands.length === 0 ||
    !repository.setupCommands.every(isCacheableSetupCommand)
  ) {
    return undefined;
  }
  const inputs = await setupInputs(cwd);
  if (!inputs) return undefined;
  return digest({
    version: 1,
    cwd,
    commands: repository.setupCommands,
    inputs,
    node: process.version,
  });
}

async function setupInputs(
  cwd: string,
): Promise<Record<string, string> | undefined> {
  const inputs: Record<string, string> = {};
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
  ]) {
    try {
      inputs[name] = createHash("sha256")
        .update(await readFile(join(cwd, name)))
        .digest("hex");
    } catch {
      // Missing inputs do not contribute to the fingerprint.
    }
  }
  return Object.keys(inputs).length === 0 ? undefined : inputs;
}

/** Digest of the dependency manifest and lockfiles, independent of the path. */
export async function setupInputsDigest(
  cwd: string,
): Promise<string | undefined> {
  const inputs = await setupInputs(cwd);
  return inputs ? digest({ version: 1, inputs }) : undefined;
}

/** Record the outcome of the setup commands in `cwd`. */
export async function setupOutcome(
  cwd: string,
  error?: unknown,
): Promise<SessionSetup> {
  const inputs = await setupInputsDigest(cwd);
  return {
    state: error === undefined ? "succeeded" : "failed",
    ...(inputs ? { inputs } : {}),
    recordedAt: new Date().toISOString(),
    ...(error === undefined
      ? {}
      : { error: error instanceof Error ? error.message : String(error) }),
  };
}

/** A failed setup (dependency install) that blocks validation. */
export class SetupFailure extends Error {
  override name = "SetupFailure";
}

/**
 * Why the source worktree's setup must run again before validation, or
 * undefined when its recorded install still matches the dependency inputs.
 */
export async function setupRetryReason(
  repository: RepositoryConfig,
  session: Pick<Session, "setup">,
  cwd: string,
): Promise<string | undefined> {
  if (repository.setupCommands.length === 0) return undefined;
  const record = session.setup;
  const inputs = await setupInputsDigest(cwd);
  // Without dependency inputs there is no node_modules to compare against.
  const modulesMissing = !!inputs && !(await setupMarkerExists(cwd));
  if (!record) {
    // Sessions from before setup was recorded: rerun only when nothing was installed.
    return modulesMissing
      ? "setup never completed; node_modules is missing"
      : undefined;
  }
  if (record.state === "failed")
    return `the last setup failed: ${firstLine(record.error)}`;
  if (record.inputs !== inputs)
    return "package.json or the lockfile changed since the last install";
  if (modulesMissing) return "node_modules is missing";
  return undefined;
}

/**
 * Before validating the source worktree, rerun setup once when its install
 * failed, never completed or no longer matches the lockfile. Updates
 * `session.setup`; the caller saves the session. Throws SetupFailure when the
 * retry fails too.
 */
export async function ensureSourceSetup(
  repository: RepositoryConfig,
  session: Session,
  cwd: string,
): Promise<boolean> {
  const reason = await setupRetryReason(repository, session, cwd);
  if (!reason) return false;
  process.stdout.write(
    `Dependency install needs to run again before validation (${reason}); running setup once.\n`,
  );
  const at = new Date().toISOString();
  try {
    await runRequiredCommands(
      repository.setupCommands,
      cwd,
      "setup retry",
      setupQueueBypass(repository),
    );
  } catch (error) {
    if (
      error instanceof QueueCancellation ||
      error instanceof QueueOwnershipUncertain
    )
      throw error;
    session.setup = {
      ...(await setupOutcome(cwd, error)),
      retry: { reason, at, state: "failed" },
    };
    throw setupFailure(error);
  }
  session.setup = {
    ...(await setupOutcome(cwd)),
    retry: { reason, at, state: "succeeded" },
  };
  process.stdout.write("Dependency install retry succeeded.\n");
  return true;
}

/**
 * Run setup in an integration worktree; when it fails, run it once more
 * before giving up with a SetupFailure that names the install command.
 */
export async function runSetupWithRetry(
  repository: RepositoryConfig,
  cwd: string,
): Promise<{ cacheHit: boolean; retried: boolean }> {
  try {
    return { ...(await runSetupWithCache(repository, cwd)), retried: false };
  } catch (error) {
    if (
      error instanceof QueueCancellation ||
      error instanceof QueueOwnershipUncertain
    )
      throw error;
    process.stdout.write(
      `Dependency install failed; running setup once more before validation. ${firstLine(error instanceof Error ? error.message : String(error))}\n`,
    );
  }
  try {
    await runRequiredCommands(
      repository.setupCommands,
      cwd,
      "setup retry",
      setupQueueBypass(repository),
    );
  } catch (error) {
    if (
      error instanceof QueueCancellation ||
      error instanceof QueueOwnershipUncertain
    )
      throw error;
    throw setupFailure(error);
  }
  process.stdout.write("Dependency install retry succeeded.\n");
  return { cacheHit: false, retried: true };
}

function setupFailure(error: unknown): SetupFailure {
  const message = error instanceof Error ? error.message : String(error);
  return new SetupFailure(
    `Dependency install failed twice, so validation did not run. ${message}\nFix the install (for example a stale build queue entry or a lockfile mismatch), then rerun the same command.`,
    { cause: error },
  );
}

function firstLine(text: string | undefined): string {
  return (text ?? "unknown error").split("\n", 1)[0]!;
}

function isCacheableSetupCommand(command: Command): boolean {
  return command.some((part) => ["pnpm", "yarn", "npm", "bun"].includes(part));
}

async function setupMarkerExists(cwd: string): Promise<boolean> {
  return await exists(join(cwd, "node_modules"));
}

function flattenSteps(steps: ValidationStep[]): Command[] {
  return steps.flatMap((step) => {
    const entries =
      Array.isArray(step) || "command" in step ? [step] : step.parallel;
    return entries.map(validationCommandValue);
  });
}

function repositoryValidationPath(fingerprint: string): string {
  return join(runtimePaths().cache, "validation", `${fingerprint}.json`);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// Repository caching is an explicit assertion that checks are reusable across
// worktrees and depend on the tracked tree, command and execution environment.
// Keep the lock through the caller's tree verification and cache publication.
export async function withValidationReuse<T>(
  repository: RepositoryConfig,
  tree: string,
  steps: ValidationStep[],
  action: () => Promise<T>,
): Promise<T> {
  if (repository.validationCache !== "repository") return action();
  const key = digest({
    repository: repository.gitCommonDir,
    cache: runtimePaths().cache,
    tree,
    steps,
    environment: validationEnvironment(),
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
  });
  let announced = false;
  return withQueueCancellation(async (signal) =>
    gate(
      join(queueRoot(), "validation-reuse", key),
      async () => {
        signal.throwIfAborted();
        return action();
      },
      signal,
      (await queueSettings()).waitSeconds * 1000,
      () => {
        if (!announced)
          process.stdout.write(
            "Waiting for matching repository validation; its verified results will be rechecked.\n",
          );
        announced = true;
      },
      true,
    ),
  );
}
function validationEnvironment(): string {
  // Never persist environment values. PWD is inherently worktree-specific;
  // repository caching already requires checks to be independent of that path.
  return digest(
    Object.entries(process.env)
      .filter(([key]) => !["PWD", "OLDPWD"].includes(key))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
