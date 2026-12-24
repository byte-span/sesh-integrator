import { setTimeout as cancellableDelay } from "node:timers/promises";
import {
  runQueued,
  withQueueCancellation,
  QueueCancellation,
  QueueOwnershipUncertain,
} from "./queued-process.js";
import {
  acquireValidationTurn,
  describeTurnHolders,
  releaseBuildSlot,
  type QueueLease,
} from "./build-queue.js";
import { ExecutionOperationError, spawnFailure } from "./execution-error.js";
import { withCleanup, LockCleanupError } from "./file-lock.js";
import { spawn } from "node:child_process";
import { spawnTarget } from "./executable.js";
import { repositoryFiles } from "./git.js";
import { createHash } from "node:crypto";
import { recordSubprocess } from "./performance.js";
import {
  acquireValidationResources,
  releaseValidationResources,
} from "./resource-lock.js";
import {
  detectValidationPreparation,
  displayPreparationDirectory,
} from "./preparation.js";
import type {
  Command,
  CommandExecutionResult,
  CommandResult,
  ValidationStep,
  ValidationCommand,
  ValidationFailureRecord,
  TargetCheckRunner,
  ValidationRerun,
} from "./types.js";
import {
  planUnchangedFileRerun,
  rerunCommand,
  rerunPassed,
} from "./unchanged-file-rerun.js";
import { validationCommandValue } from "./validation.js";
import { planProgressStep, type StepHandle } from "./progress.js";
import { redactSecrets } from "./redaction.js";
import {
  captureValidationOutput,
  changedTestFiles,
  describeQueueLoad,
  describeTargetCheck,
  describeValidationRerun,
  ranTests,
  sameFile,
  sampleQueueLoad,
  testNameFile,
  type ValidationOutputEvidence,
} from "./validation-output.js";

export class ValidationFailure extends Error {
  constructor(readonly record: ValidationFailureRecord) {
    super(record.message);
  }
}

export async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string;
    env?: NodeJS.ProcessEnv;
    echo?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<CommandResult> {
  const cwd = options.cwd ?? process.cwd();
  const started = process.hrtime.bigint();
  return await new Promise((resolve, reject) => {
    let recorded = false;
    const recordOnce = () => {
      if (recorded) return;
      recorded = true;
      recordSubprocess(elapsedMs(started));
    };
    let child;
    try {
      const env = options.env ?? process.env;
      const target = spawnTarget(command, args, { env, cwd });
      child = spawn(target.command, target.args, {
        cwd,
        env,
        // No console window flashes when a GUI harness runs seshx on Windows.
        windowsHide: true,
        ...(target.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
        stdio: [
          options.input === undefined ? "ignore" : "pipe",
          "pipe",
          "pipe",
        ],
      });
    } catch (error) {
      recordOnce();
      reject(
        error instanceof Error ? spawnFailure(command, cwd, error) : error,
      );
      return;
    }
    let stdout = "";
    let stderr = "";
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          stderr += `Process timed out after ${options.timeoutMs}ms\n`;
          // On Windows, a .cmd program's cmd.exe dies alone and its child
          // keeps the output pipes open, so stop the whole tree there.
          if (process.platform === "win32" && child.pid !== undefined)
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            }).once("error", () => child.kill());
          else child.kill("SIGTERM");
        }, options.timeoutMs)
      : undefined;
    child.stdout!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      if (options.echo) process.stdout.write(text);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      if (options.echo) process.stderr.write(text);
    });
    child.once("error", (error) => {
      if (timeout) clearTimeout(timeout);
      recordOnce();
      reject(spawnFailure(command, cwd, error));
    });
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.once("close", (code) => {
      if (timeout) clearTimeout(timeout);
      recordOnce();
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

export async function runChecked(
  command: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const result = await run(command, args, cwd === undefined ? {} : { cwd });
  if (result.code !== 0) {
    const details = (result.stderr || result.stdout).trim();
    throw new ExecutionOperationError(
      command,
      cwd ?? process.cwd(),
      new Error(
        `${command} ${args.join(" ")} failed${details ? `: ${details}` : ""}`,
      ),
    );
  }
  return result.stdout.trim();
}

export async function runValidation(
  commands: ValidationStep[],
  cwd: string,
  options: {
    cachedFingerprints?: Set<string>;
    /**
     * Commands whose successful result on a different, validated source tree
     * is reused instead of running them on this tree, and why.
     */
    sourceReuse?: { fingerprints: Set<string>; reason: string };
    onCommandSuccess?: (command: Command, fingerprint: string) => Promise<void>;
    sessionId?: string;
    resourceWaitSeconds?: number;
    phase?: "source" | "integration";
    /**
     * Reason the plan's commands skip the build queue (an explicit
     * bypassBuildQueue tier). Inferred preparation still takes a slot.
     */
    queueBypass?: string;
    /**
     * Paths the session changed. When given, a failure whose failing tests
     * are all in other files reruns those files once before it blocks.
     */
    changedPaths?: string[];
    /**
     * BYT-444: runs failing unchanged files on a clean checkout of the target
     * tip after their rerun failed in the session (target-check.ts).
     */
    checkOnTarget?: TargetCheckRunner;
    /**
     * BYT-444: extra runs of the changed test files after a test command that
     * ran them passed (source validation only; 0 or omitted: none).
     */
    changedTestRepeats?: number;
  } = {},
): Promise<{
  cacheHits: number;
  executed: number;
  /** Present only when a source result was reused. */
  sourceReused?: Command[];
  /** Present only when failing unchanged files passed on rerun. */
  reruns?: ValidationRerun[];
}> {
  return withQueueCancellation(async (signal) => {
    const skipped = (fingerprint: string) =>
      options.cachedFingerprints?.has(fingerprint) === true ||
      options.sourceReuse?.fingerprints.has(fingerprint) === true;
    // Show the whole plan to progress readers before anything runs.
    const label = `${options.phase ?? "source"} validation`;
    const planned = commands.map((step, group) =>
      (Array.isArray(step) || "command" in step ? [step] : step.parallel).map(
        (entry) => {
          const fingerprint = commandFingerprint(validationCommandValue(entry));
          const reused = options.cachedFingerprints?.has(fingerprint)
            ? "validation cache"
            : options.sourceReuse?.fingerprints.has(fingerprint)
              ? "source validation"
              : undefined;
          const stepLabel = Array.isArray(entry)
            ? label
            : (entry.name ?? label);
          return planProgressStep(
            stepLabel,
            validationCommandValue(entry),
            cwd,
            {
              group: group + 1,
              ...(reused ? { reused } : {}),
              ...(!Array.isArray(entry) && entry.name
                ? { check: entry.name }
                : {}),
              ...(!Array.isArray(entry) && entry.progress
                ? { progress: entry.progress }
                : {}),
            },
          );
        },
      ),
    );
    const uncached = commands.some((step) => {
      const group =
        Array.isArray(step) || "command" in step ? [step] : step.parallel;
      return group.some(
        (entry) => !skipped(commandFingerprint(validationCommandValue(entry))),
      );
    });
    // A full (queued) validation run takes this machine's validation turn, so
    // full suites run one after another instead of timing each other out.
    // Lightweight tiers and fully cached plans do not.
    const turn =
      uncached && options.queueBypass === undefined
        ? await takeValidationTurn(
            cwd,
            label,
            options.sessionId ?? `process-${process.pid}`,
            signal,
            // Reused steps are already passed; waiting() ignores them.
            planned.flat().filter((step) => step !== undefined),
          )
        : undefined;
    return turn
      ? withCleanup(
          () => runPlan(),
          () => releaseBuildSlot(turn),
          "Validation turn cleanup",
        )
      : runPlan();

    async function runPlan() {
      if (uncached) await runValidationPreparation(cwd);
      let cacheHits = 0;
      let executed = 0;
      const sourceReused: Command[] = [];
      const reruns: ValidationRerun[] = [];
      for (const [index, step] of commands.entries()) {
        const group =
          Array.isArray(step) || "command" in step ? [step] : step.parallel;
        const handles = new Map(
          group.map((entry, position) => [entry, planned[index]![position]]),
        );
        const runnable = group.filter((entry) => {
          const command = validationCommandValue(entry);
          const fingerprint = commandFingerprint(command);
          if (options.cachedFingerprints?.has(fingerprint)) {
            process.stdout.write(
              `Using cached validation: ${command.join(" ")}\n`,
            );
            cacheHits += 1;
            return false;
          }
          if (options.sourceReuse?.fingerprints.has(fingerprint)) {
            process.stdout.write(
              `Reusing source validation: ${command.join(" ")} (${options.sourceReuse.reason})\n`,
            );
            sourceReused.push(command);
            return false;
          }
          return true;
        });
        const outcomes = await Promise.allSettled(
          runnable.map(async (entry) => {
            const command = validationCommandValue(entry);
            const name = Array.isArray(entry) ? undefined : entry.name;
            process.stdout.write(
              `Running ${name ?? "validation"}: ${command.join(" ")}\n`,
            );
            await runValidationCommand(entry, cwd, {
              ...options,
              signal,
              progress: handles.get(entry),
              reruns,
            });
            return { command };
          }),
        );
        const failed = outcomes.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        const results = outcomes.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        executed += results.length;
        for (const { command } of results) {
          await options.onCommandSuccess?.(
            command,
            commandFingerprint(command),
          );
        }
      }
      return {
        cacheHits,
        executed,
        ...(sourceReused.length > 0 ? { sourceReused } : {}),
        ...(reruns.length > 0 ? { reruns } : {}),
      };
    }
  });
}

/**
 * Wait for this machine's full-validation turn, keeping every pending step's
 * progress record current with its place and who holds the turn. Pending
 * steps are never marked as stalled; the record is refreshed while waiting.
 */
async function takeValidationTurn(
  cwd: string,
  label: string,
  sessionId: string,
  signal: AbortSignal,
  steps: StepHandle[],
): Promise<QueueLease> {
  let reported = "";
  let reportedAt = 0;
  const report = (reason: string) => {
    // Rewrite at least every 15 s so readers see a live, moving wait.
    if (reason === reported && Date.now() - reportedAt < 15_000) return;
    reported = reason;
    reportedAt = Date.now();
    for (const step of steps) step.waiting(reason);
  };
  return acquireValidationTurn(
    cwd,
    label,
    sessionId,
    signal,
    (wait) =>
      report(
        `full validation turn (#${wait.position} in line, ${wait.holders.length}/${wait.capacity} running; held by ${describeTurnHolders(wait.holders)})`,
      ),
    (reason) => report(`shared machine validation turn (${reason})`),
  );
}

async function runValidationCommand(
  entry: ValidationCommand,
  cwd: string,
  options: {
    signal: AbortSignal;
    sessionId?: string;
    resourceWaitSeconds?: number;
    phase?: "source" | "integration";
    queueBypass?: string;
    progress?: StepHandle | undefined;
    changedPaths?: string[] | undefined;
    reruns?: ValidationRerun[];
    checkOnTarget?: TargetCheckRunner | undefined;
    changedTestRepeats?: number | undefined;
  },
): Promise<void> {
  const command = validationCommandValue(entry);
  const spec = Array.isArray(entry) ? undefined : entry;
  // A non-zero exit is evidence, not proof that a failure is deterministic.
  // Keep legacy `deterministic` config readable, but deliberately do not turn
  // that declaration into a terminal runtime verdict.
  const declaredClassification = (
    spec?.failure as { classification?: string } | undefined
  )?.classification;
  const classification =
    declaredClassification === "transient" ? "transient" : "unclassified";
  const maxAttempts =
    classification === "transient" ? (spec?.failure?.maxAttempts ?? 3) : 1;
  const initialBackoffMs = spec?.failure?.initialBackoffMs ?? 250;
  const maxBackoffMs = spec?.failure?.maxBackoffMs ?? 2_000;
  const sharedResources = [...new Set(spec?.resources?.shared ?? [])].sort();
  const exclusiveResources = [
    ...new Set(spec?.resources?.exclusive ?? []),
  ].sort();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let handle;
    try {
      if (sharedResources.length + exclusiveResources.length > 0)
        options.progress?.waiting(
          `validation resources: ${[...sharedResources, ...exclusiveResources].join(", ")}`,
        );
      handle = await acquireValidationResources(
        sharedResources,
        exclusiveResources,
        options.sessionId ?? `process-${process.pid}`,
        options.resourceWaitSeconds ?? 900,
        options.signal,
      );
      const owned = handle;
      const succeeded = await withCleanup(
        async () => {
          const result = await runQueued(
            command[0],
            command.slice(1),
            cwd,
            `${options.phase ?? "source"} validation`,
            options.sessionId,
            options.queueBypass,
            options.progress,
          );
          if (result.code === 0) {
            await repeatChangedTests(result);
            return true;
          }
          const message = `Validation failed (${result.code}): ${command.join(" ")}`;
          if (classification !== "transient" || attempt === maxAttempts) {
            const evidence = await captureValidationOutput(result, {
              command,
              cwd,
              phase: options.phase ?? "source",
              attempt,
              ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            });
            const rerun = options.changedPaths
              ? await rerunUnchangedFiles(evidence, options.changedPaths)
              : undefined;
            if (rerun === "passed") return true;
            throw await failure(message, attempt, {
              ...evidence,
              ...(wasInterrupted(result) ? { interrupted: true } : {}),
              ...(rerun ? { unchangedFileRerun: rerun } : {}),
            });
          }
          throw new Error(message);
        },
        () => releaseValidationResources(owned),
      );
      if (succeeded) return;
    } catch (error) {
      options.progress?.fail(error);
      if (
        error instanceof QueueCancellation ||
        error instanceof QueueOwnershipUncertain ||
        error instanceof ValidationFailure ||
        error instanceof AggregateError ||
        error instanceof LockCleanupError
      )
        throw error;
      if (classification !== "transient" || attempt === maxAttempts) {
        throw await failure(
          error instanceof Error ? error.message : String(error),
          attempt,
        );
      }
    }
    const backoff = Math.min(
      maxBackoffMs,
      initialBackoffMs * 2 ** (attempt - 1),
    );
    process.stderr.write(
      `Transient validation failure; retrying ${command.join(" ")} in ${backoff}ms (attempt ${attempt + 1}/${maxAttempts})\n`,
    );
    await cancellableDelay(backoff, undefined, { signal: options.signal });
  }

  /**
   * When every failing test is in a file this session did not change, rerun
   * only those files once. Returns "passed" (and records each rerun test),
   * the failed rerun's evidence, or undefined when no rerun was planned.
   */
  async function rerunUnchangedFiles(
    evidence: ValidationOutputEvidence,
    changedPaths: string[],
  ): Promise<
    "passed" | ValidationFailureRecord["unchangedFileRerun"] | undefined
  > {
    const plan = planUnchangedFileRerun(
      command,
      evidence,
      changedPaths,
      await repositoryFiles(cwd),
    );
    if (!plan.rerun) {
      process.stderr.write(`Failing test files not rerun: ${plan.reason}.\n`);
      return undefined;
    }
    process.stderr.write(
      `Failing tests are only in files this session did not change (${plan.files.join(", ")}); rerunning those files once: ${plan.command.join(" ")}\n`,
    );
    const phase = options.phase ?? "source";
    const result = await runQueued(
      plan.command[0],
      plan.command.slice(1),
      cwd,
      `${phase} validation`,
      options.sessionId,
      options.queueBypass,
      options.progress,
    );
    const outcome = rerunPassed(result, plan.files);
    if (outcome === "passed") {
      const passedAt = new Date().toISOString();
      for (const test of evidence.failingTests ?? []) {
        const rerun: ValidationRerun = {
          phase,
          command,
          rerunCommand: plan.command,
          test,
          file: testNameFile(test)!,
          ...(evidence.firstErrorLine
            ? { firstError: evidence.firstErrorLine }
            : {}),
          ...(evidence.logPath ? { logPath: evidence.logPath } : {}),
          passedAt,
        };
        options.reruns?.push(rerun);
        process.stdout.write(`${describeValidationRerun(rerun)}\n`);
      }
      return "passed";
    }
    const again = await captureValidationOutput(result, {
      command: plan.command,
      cwd,
      phase,
      attempt: 2,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
    process.stderr.write(
      outcome === "failed"
        ? `Rerun of unchanged failing files failed again (${result.code}); validation fails.\n`
        : "Rerun of unchanged failing files exited 0 without naming every file it was given; validation fails.\n",
    );
    // BYT-444: tell "already failing on the target" from "fails only here".
    const targetCheck =
      outcome === "failed" && options.checkOnTarget
        ? await options.checkOnTarget(plan.command, plan.files)
        : undefined;
    if (targetCheck)
      process.stderr.write(`${describeTargetCheck(targetCheck)}\n`);
    return {
      command: plan.command,
      files: plan.files,
      outcome,
      exitCode: result.code,
      ...(again.failingTests ? { failingTests: again.failingTests } : {}),
      ...(again.firstErrorLine ? { firstErrorLine: again.firstErrorLine } : {}),
      ...(again.logPath ? { logPath: again.logPath } : {}),
      ...(targetCheck ? { targetCheck } : {}),
    };
  }

  /**
   * BYT-444: after a test command passed, run the test files this session
   * changed again, `changedTestRepeats` times, so a flaky new or changed test
   * fails before handoff instead of on a later session. Only a command whose
   * output shows a test runner's summary is repeated, and a repeat whose
   * failure names no failing test (such as files another command's runner
   * owns) says nothing about them: the repeats stop there.
   */
  async function repeatChangedTests(first: CommandResult): Promise<void> {
    const runs = options.changedTestRepeats ?? 0;
    if (runs <= 0 || (options.phase ?? "source") !== "source") return;
    const files = changedTestFiles(options.changedPaths ?? [], cwd);
    if (!files.length || !ranTests(first)) return;
    const repeat = rerunCommand(command, files);
    for (let run = 1; run <= runs; run += 1) {
      process.stdout.write(
        `Running the test files this session changed again (${run}/${runs}) to catch flaky tests: ${repeat.join(" ")}\n`,
      );
      const result = await runQueued(
        repeat[0],
        repeat.slice(1),
        cwd,
        `${options.phase ?? "source"} validation`,
        options.sessionId,
        options.queueBypass,
        options.progress,
      );
      if (result.code === 0) continue;
      const evidence = await captureValidationOutput(result, {
        command: repeat,
        cwd,
        phase: "source",
        attempt: run + 1,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      });
      const failing = (evidence.failingTests ?? []).filter((test) => {
        const file = testNameFile(test);
        return !!file && files.some((changed) => sameFile(file, changed));
      });
      if (!failing.length || wasInterrupted(result)) {
        process.stderr.write(
          `Repeat run of the changed test files exited ${result.code} without naming a failing test among them; not repeating them further.\n`,
        );
        return;
      }
      throw await failure(
        `Flaky test: ${failing.join(", ")} passed in ${command.join(" ")} and failed when the changed test files ran again (${run}/${runs})`,
        1,
        {
          ...evidence,
          changedTestRepeat: {
            command: repeat,
            files,
            run,
            runs,
            exitCode: result.code,
            failingTests: failing,
            ...(evidence.firstErrorLine
              ? { firstErrorLine: evidence.firstErrorLine }
              : {}),
            ...(evidence.logPath ? { logPath: evidence.logPath } : {}),
          },
        },
      );
    }
  }

  async function failure(
    message: string,
    attempts: number,
    evidence: ValidationOutputEvidence &
      Pick<
        ValidationFailureRecord,
        "unchangedFileRerun" | "interrupted" | "changedTestRepeat"
      > = {},
  ): Promise<ValidationFailure> {
    // Queue load separates resource contention from a code defect. Output
    // evidence exists only when the command ran to an exit code.
    const queueLoad = await sampleQueueLoad(
      evidence.exitCode !== undefined,
      options.queueBypass !== undefined,
    );
    const record: ValidationFailureRecord = {
      phase: options.phase ?? "source",
      command,
      classification,
      attempts,
      maxAttempts,
      // Every validation failure remains resumable. The surrounding agent can
      // use the preserved evidence to decide whether retrying is appropriate.
      exhausted: attempts >= maxAttempts,
      sharedResources,
      exclusiveResources,
      failedAt: new Date().toISOString(),
      message,
      ...evidence,
      queueLoad,
    };
    process.stderr.write(
      `Validation failure evidence for ${command.join(" ")}: ${
        record.logPath
          ? `full output ${record.logPath}`
          : record.logError
            ? `full output not saved (${record.logError})`
            : "output tail kept in the failure record"
      }; build queue ${describeQueueLoad(queueLoad)}\n`,
    );
    return new ValidationFailure(record);
  }
}

async function runValidationPreparation(cwd: string): Promise<void> {
  const preparations = await detectValidationPreparation(cwd);
  for (const preparation of preparations) {
    process.stdout.write(
      `Running inferred validation preparation (${preparation.environment}): ${preparation.command.join(" ")} in ${displayPreparationDirectory(cwd, preparation.cwd)}\n`,
    );
    const [command, ...args] = preparation.command;
    const result = await runQueued(
      command,
      args,
      preparation.cwd,
      "validation preparation",
    );
    if (result.code !== 0) {
      throw new Error(
        `Inferred validation preparation failed (${result.code}) for ${preparation.environment}: ${preparation.command.join(" ")}`,
      );
    }
  }
}

/**
 * Killed rather than finished: by a signal, or by one its shell reports as
 * 128 + SIGINT, SIGKILL or SIGTERM (Ctrl-C has its own status on Windows).
 */
function wasInterrupted(result: CommandResult): boolean {
  return (
    result.signal !== undefined ||
    [130, 137, 143, 0xc000013a].includes(result.code)
  );
}

export function commandFingerprint(command: Command): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, command, node: process.version }))
    .digest("hex");
}

export async function runRequiredCommands(
  commands: Command[],
  cwd: string,
  label: string,
  queueBypass?: string,
): Promise<void> {
  return withQueueCancellation(async () => {
    const steps = commands.map((command) =>
      planProgressStep(label, command, cwd),
    );
    for (const [index, [command, ...args]] of commands.entries()) {
      process.stdout.write(
        `Running ${label}: ${[command, ...args].join(" ")}\n`,
      );
      const result = await runQueued(
        command,
        args,
        cwd,
        label,
        undefined,
        queueBypass,
        steps[index],
      );
      if (result.code !== 0) {
        const tail = outputTail(result.stderr || result.stdout);
        throw new Error(
          `${capitalize(label)} failed (${result.code}): ${[command, ...args].join(" ")}${tail ? `\n${tail}` : ""}`,
        );
      }
    }
  });
}

/** The last few output lines, redacted, so a failure names its own cause. */
function outputTail(text: string, lines = 5): string {
  return redactSecrets(
    text
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
      .slice(-lines)
      .map((line) => `  ${line.slice(0, 300)}`)
      .join("\n"),
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function elapsedMs(started: bigint): number {
  return Number(process.hrtime.bigint() - started) / 1_000_000;
}

export async function runCommandList(
  commands: Command[],
  cwd: string,
  label: string,
): Promise<CommandExecutionResult[]> {
  return withQueueCancellation(async () => {
    const results: CommandExecutionResult[] = [];
    const steps = commands.map((command) =>
      planProgressStep(label, command, cwd),
    );
    for (const [index, commandWithArgs] of commands.entries()) {
      const [command, ...args] = commandWithArgs;
      process.stdout.write(`Running ${label}: ${commandWithArgs.join(" ")}\n`);
      const result = await runQueued(
        command,
        args,
        cwd,
        label,
        undefined,
        undefined,
        steps[index],
      );
      results.push({
        command: commandWithArgs,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      if (result.code !== 0) break;
    }
    return results;
  });
}
