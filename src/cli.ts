#!/usr/bin/env node
import { draftChecks } from "./checks.js";
import { worktreeLocationCommand } from "./worktree-location.js";
import {
  capabilitiesCommand,
  reportExecutionFailure,
  installationReadiness,
} from "./capabilities.js";
import { preflightRuntimeCompatibility } from "./coordinator.js";
import { setupCommand } from "./setup.js";
import { healWorkflowSkill, skillCommand } from "./skill.js";
import { parseHarness, type Harness } from "./harness.js";
import { enablementCommand } from "./enablement.js";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { auditLegacyCommand } from "./audit.js";
import { doctorCommand, doctorInstalledCommand } from "./doctor.js";
import {
  beginCommand,
  commitCommand,
  finishCommand,
  initCommand,
  integrateCommand,
  registerCommand,
  resumeCommand,
  validateCommand,
} from "./handoff.js";
import { queueCommand } from "./build-queue.js";
import { catchUpCommand, parseCatchUpOptions } from "./catch-up.js";
import {
  parseRestoreTargetOptions,
  restoreTargetCommand,
} from "./restore-target.js";
import { adoptCommand, parseAdoptOptions } from "./adopt.js";
import { readFile } from "node:fs/promises";
import { statusCommand } from "./status.js";
import { readSession } from "./runtime.js";
import { reconcileCommand } from "./reconcile.js";
import { benchmarkCommand } from "./benchmark.js";
import { finishPerformance, startPerformance } from "./performance.js";
import { finishProgress, startProgress } from "./progress.js";
import { progressCommand } from "./progress-command.js";
import type { RolloutDisposition } from "./types.js";
import { incidentCommand } from "./incident.js";
import { allowRepeatedValidation } from "./repeat-validation.js";
import { cleanupGuidanceCommand } from "./cleanup-guidance.js";
import { dashboardCommand } from "./dashboard.js";
import { webDashboardCommand } from "./dashboard-web.js";
import { tasksCommand } from "./tasks.js";
import { sessionsCommand } from "./session-audit.js";
import { configCommand } from "./config-apply.js";
import { versionCommand } from "./version.js";
import { abandonCommand, restoreCommand } from "./abandon.js";
import { reopenCommand } from "./reopen.js";
import { CodedError, policyCommand } from "./delivery-policy.js";
import {
  divertStdout,
  errorDocument,
  sessionStatusDocument,
  sessionStatusJson,
} from "./json-output.js";

/** Lifecycle commands that record live progress. */
const PROGRESS_COMMANDS = new Set(["validate", "integrate", "resume"]);

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const [command, ...rawArgs] = argv;
  // JSON commands print exactly one document on stdout; human output,
  // including relayed child output, goes to stderr.
  const json =
    command === "policy" ||
    ((command === "begin" ||
      command === "status" ||
      command === "adopt" ||
      command === "integrate" ||
      command === "resume" ||
      command === "catch-up" ||
      command === "reopen" ||
      command === "restore-target") &&
      rawArgs.includes("--json"));
  // `--progress-json` streams progress events as JSON lines on stdout while
  // validate, integrate or resume runs; human output goes to stderr.
  if (
    PROGRESS_COMMANDS.has(command ?? "") &&
    rawArgs.includes("--progress-json")
  ) {
    const output = divertStdout();
    try {
      await dispatch(
        command,
        rawArgs.filter((argument) => argument !== "--progress-json"),
        false,
        (event) => output.write(`${JSON.stringify(event)}\n`),
      );
    } finally {
      output.restore();
    }
    return;
  }
  if (!json) {
    await dispatch(command, rawArgs, false);
    return;
  }
  const output = divertStdout();
  let document: unknown;
  try {
    document = await dispatch(
      command,
      rawArgs.filter((argument) => argument !== "--json"),
      true,
    );
  } catch (error) {
    output.restore();
    // A failure that still has a session to report (adopt) carries its
    // status document; anything else prints the error document.
    const failure = (error as { document?: unknown } | undefined)?.document;
    output.write(
      `${JSON.stringify(failure ?? errorDocument(error, `${command}_failed`), null, 2)}\n`,
    );
    throw error;
  }
  output.restore();
  output.write(`${JSON.stringify(document, null, 2)}\n`);
}

/** Run one command; with `json`, return its document instead of printing it. */
async function dispatch(
  command: string | undefined,
  args: string[],
  json: boolean,
  progressStream?: (event: Record<string, unknown>) => void,
): Promise<unknown> {
  let document: unknown;
  if (["adopt", "validate", "integrate", "resume"].includes(command ?? "")) {
    const retry = takeRetryOption(args);
    args = retry.args;
    allowRepeatedValidation(retry.reason);
  }
  const instrument = new Set([
    "adopt",
    "begin",
    "commit",
    "validate",
    "integrate",
    "resume",
  ]).has(command ?? "");
  if (instrument) startPerformance(command!);
  const tracked = PROGRESS_COMMANDS.has(command ?? "");
  if (tracked)
    startProgress(command!, progressStream ? { stream: progressStream } : {});
  try {
    if (
      [
        "setup",
        "uninstall",
        "register",
        "enable",
        "disable",
        "adopt",
        "begin",
        "commit",
        "validate",
        "integrate",
        "resume",
        "finish",
        "abandon",
        "restore",
        "reopen",
        "catch-up",
        "restore-target",
      ].includes(command ?? "") ||
      (command === "tasks" && args[0] !== "list") ||
      (command === "reconcile" && args.includes("--apply"))
    ) {
      const sessionIndex = args.indexOf("--session");
      const sessionId = sessionIndex >= 0 ? args[sessionIndex + 1] : undefined;
      const scoped = [
        "adopt",
        "begin",
        "commit",
        "validate",
        "integrate",
        "resume",
        "finish",
        "tasks",
        "catch-up",
        "reopen",
      ].includes(command ?? "");
      // Abandon and restore change only the named session's record and may
      // run outside its repository, so they never scope by the cwd.
      const recordOnly = ["abandon", "restore"].includes(command ?? "");
      // Batch abandon checks each session's compatibility itself, under its
      // record lock, so one incompatible session neither blocks the read-only
      // preview nor the others.
      const batch = command === "abandon" && args.includes("--all");
      if (!batch)
        await preflightRuntimeCompatibility(
          recordOnly
            ? sessionId
              ? { cwd: process.cwd(), sessionId }
              : undefined
            : scoped
              ? { cwd: process.cwd(), ...(sessionId ? { sessionId } : {}) }
              : undefined,
        );
    }
    switch (command) {
      case "worktree-location":
        await worktreeLocationCommand(args);
        break;
      case "capabilities": {
        const report = await capabilitiesCommand(args);
        if (report?.failures.length) process.exitCode = 1;
        break;
      }
      case "installation-readiness":
        rejectArguments(args);
        await installationReadiness();
        break;
      case "installation-check":
        rejectArguments(args);
        await preflightRuntimeCompatibility();
        process.stdout.write(
          "Existing runtime contracts are compatible; runtime data and recovery assets retained.\n",
        );
        break;
      case "setup":
      case "uninstall":
        await setupCommand(args, command === "uninstall");
        break;
      case "skill":
        await skillCommand(args);
        break;
      case "finish": {
        if (
          !args.includes("--no-changes") ||
          args.filter((a) => a === "--no-changes").length !== 1
        )
          throw new Error(
            'Usage: seshx finish --no-changes --summary "..." [--session <id>] [--satisfied-by <id>]',
          );
        const remaining = args.filter((a) => a !== "--no-changes");
        const values = new Map<string, string>();
        for (let i = 0; i < remaining.length; i += 2) {
          const key = remaining[i]!;
          const value = remaining[i + 1];
          if (
            !["--summary", "--session", "--satisfied-by"].includes(key) ||
            !value ||
            value.startsWith("--") ||
            values.has(key)
          )
            throw new Error(`Unknown or incomplete finish option: ${key}`);
          if (key !== "--summary" && !/^[a-zA-Z0-9_-]+$/.test(value))
            throw new Error("Invalid session ID");
          values.set(key, value);
        }
        await finishCommand(
          values.get("--summary") ?? "",
          values.get("--session"),
          values.get("--satisfied-by"),
        );
        break;
      }
      case "tasks":
        await tasksCommand(args);
        break;
      case "sessions":
        await sessionsCommand(args);
        break;
      case "config":
        await configCommand(args);
        break;
      case "version":
        await versionCommand(args);
        break;
      case "abandon":
        await abandonCommand(args);
        break;
      case "restore":
        await restoreCommand(args);
        break;
      case "reopen": {
        const reopened = await reopenCommand(args);
        if (json) document = sessionStatusDocument(reopened);
        break;
      }
      case "dashboard":
        if (args.length) await webDashboardCommand(args);
        else await dashboardCommand();
        break;
      case "init":
        rejectArguments(args);
        await initCommand();
        break;
      case "disable":
      case "enable":
        if (args.length > 1 || args[0]?.startsWith("-"))
          throw new Error(`Usage: seshx ${command} [repo-path]`);
        await enablementCommand(command === "enable", args[0]);
        break;
      case "register":
        {
          const options = parseRegisterOptions(args);
          await registerCommand(
            options.path,
            options.autoConfig,
            options.setupCommands,
            options.movedFrom,
          );
        }
        break;
      case "begin": {
        const options = parseOptions(args, true);
        const result = await beginCommand(
          options.summary,
          options.dependsOn,
          options.autoBranch,
          options.createWorktree,
          options.harness,
          {
            ...(options.policyFile ? { policyFile: options.policyFile } : {}),
            syncTarget: options.syncTarget,
          },
        );
        if (json) document = sessionStatusDocument(result.session, result.sync);
        break;
      }
      case "policy":
        document = await policyCommand(args);
        break;
      case "adopt":
        document = await adoptCommand(parseAdoptOptions(args));
        break;
      case "guidance":
        if (args.length !== 1 || args[0] !== "cloud-sandbox")
          throw new CodedError("usage", "Usage: seshx guidance cloud-sandbox");
        process.stdout.write(
          await readFile(
            new URL("../CLOUD_SANDBOX_SNIPPET.md", import.meta.url),
            "utf8",
          ),
        );
        break;
      case "integrate": {
        const options = parseOptions(args, false);
        try {
          const integrated = await integrateCommand(
            options.summary,
            options.rolloutDisposition,
            options.rolloutFollowUps,
            options.sessionId,
            options.batchWith,
          );
          if (json) document = sessionStatusDocument(integrated);
        } catch (error) {
          // Like resume: a failed integrate of a named session still reports
          // its record, such as automatic re-integrations, with the error.
          const failed =
            json && options.sessionId
              ? await readSession(options.sessionId)
              : undefined;
          if (failed && error && typeof error === "object")
            (error as { document?: unknown }).document = {
              ...sessionStatusDocument(failed),
              error: errorDocument(error, "integrate_failed").error,
            };
          throw error;
        }
        break;
      }
      case "commit": {
        const options = parseCommitOptions(args);
        await commitCommand(options.message, options.sessionId);
        break;
      }
      case "validate": {
        await validateCommand(parseSessionOption(args));
        break;
      }
      case "catch-up": {
        const caught = await catchUpCommand(parseCatchUpOptions(args));
        if (json) document = caught;
        break;
      }
      case "resume": {
        const acceptStagedResolution = args.includes(
          "--accept-staged-resolution",
        );
        const remaining = [...args];
        if (acceptStagedResolution)
          remaining.splice(remaining.indexOf("--accept-staged-resolution"), 1);
        const sessionId = parseSessionOption(remaining);
        try {
          const resumed = await resumeCommand(
            sessionId,
            acceptStagedResolution,
          );
          if (json) document = sessionStatusDocument(resumed);
        } catch (error) {
          // A failed resume of a named session still reports its record,
          // such as a rebuilt local target snapshot, with the error.
          const failed =
            json && sessionId ? await readSession(sessionId) : undefined;
          if (failed && error && typeof error === "object")
            (error as { document?: unknown }).document = {
              ...sessionStatusDocument(failed),
              error: errorDocument(error, "resume_failed").error,
            };
          throw error;
        }
        break;
      }
      case "queue":
        await queueCommand(args);
        break;
      case "status": {
        const sessionId = parseSessionOption(args);
        if (json) document = await sessionStatusJson(sessionId);
        else await statusCommand(sessionId);
        break;
      }
      case "progress":
        // Read-only: no runtime preflight, lock or build queue access, so it
        // can run at any time beside the command it reports on.
        await progressCommand(args);
        break;
      case "incident": {
        if (args.length !== 1 || !args[0])
          throw new Error("Usage: seshx incident <ticket-id>");
        await incidentCommand(args[0]);
        break;
      }
      case "restore-target": {
        const restored = await restoreTargetCommand(
          parseRestoreTargetOptions(args),
          json,
        );
        if (json) document = restored;
        break;
      }
      case "reconcile": {
        const options = parseReconcileOptions(args);
        await reconcileCommand(options.apply, options.path);
        break;
      }
      case "draft-checks":
        rejectArguments(args);
        process.stdout.write(
          JSON.stringify(await draftChecks(process.cwd()), null, 2) + "\n",
        );
        break;
      case "audit-legacy":
        rejectArguments(args);
        await auditLegacyCommand();
        break;
      case "cleanup-guidance":
        if (args.length > 1 || (args.length === 1 && args[0] !== "--apply"))
          throw new Error("Usage: seshx cleanup-guidance [--apply]");
        await cleanupGuidanceCommand(args[0] === "--apply");
        break;
      case "doctor":
        if (args.length === 1 && args[0] === "--installed") {
          await doctorInstalledCommand();
          break;
        }
        if (args.length && (args.length !== 2 || args[0] !== "--harness"))
          throw new Error(
            "Usage: seshx doctor [--installed | --harness codex|claude|antigravity|grok]",
          );
        await doctorCommand(process.cwd(), parseHarness(args[1] ?? "codex"));
        break;
      case "benchmark":
        await benchmarkCommand(parseBenchmarkOptions(args));
        break;
      case "help":
      case "--help":
      case "-h":
      case undefined:
        process.stdout.write(helpText);
        break;
      default:
        throw new Error(`Unknown command: ${command}\n\n${helpText}`);
    }
    if (tracked) await finishProgress("passed");
    if (instrument) await finishPerformance("succeeded");
    return document;
  } catch (error) {
    if (tracked) await finishProgress("failed", error);
    try {
      if (instrument) await finishPerformance("failed", error);
    } catch (cleanup) {
      error = new AggregateError(
        [error, cleanup],
        `${error instanceof Error ? error.message : String(error)}\nPerformance cleanup also failed: ${String(cleanup)}`,
        { cause: error },
      );
    }
    await reportExecutionFailure(error, command ?? "unknown");
    throw error;
  }
}

function parseBenchmarkOptions(args: string[]): {
  runs: number;
  json: boolean;
  check: boolean;
} {
  let runs = 5;
  let json = false;
  let check = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") json = true;
    else if (argument === "--check") {
      check = true;
      runs = Math.min(runs, 3);
    } else if (argument === "--runs") {
      const value = Number(args[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error("benchmark --runs must be an integer from 1 to 100");
      }
      runs = value;
      index += 1;
    } else {
      throw new Error(`Unknown benchmark option: ${argument}`);
    }
  }
  return { runs, json, check };
}

function parseOptions(
  args: string[],
  allowDependencies: boolean,
): {
  summary: string;
  dependsOn: string[];
  autoBranch: boolean;
  createWorktree: boolean;
  harness?: Harness;
  sessionId?: string;
  rolloutDisposition?: RolloutDisposition;
  rolloutFollowUps: string[];
  batchWith: string[];
  policyFile?: string;
  syncTarget: boolean;
} {
  let summary = "";
  let policyFile: string | undefined;
  let syncTarget = false;
  const dependsOn: string[] = [];
  let autoBranch = true;
  let createWorktree = false;
  let harness: Harness | undefined;
  let sessionId: string | undefined;
  let rolloutDisposition: RolloutDisposition | undefined;
  const rolloutFollowUps: string[] = [];
  const batchWith: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (argument === "--summary" && value !== undefined) {
      summary = value;
      index += 1;
    } else if (
      allowDependencies &&
      argument === "--depends-on" &&
      value !== undefined
    ) {
      dependsOn.push(value);
      index += 1;
    } else if (allowDependencies && argument === "--harness" && value) {
      if (harness) throw new Error("--harness may be specified only once");
      harness = parseHarness(value);
      index += 1;
    } else if (allowDependencies && argument === "--auto-branch") {
      autoBranch = true;
    } else if (allowDependencies && argument === "--no-auto-branch") {
      autoBranch = false;
    } else if (allowDependencies && argument === "--create-worktree") {
      createWorktree = true;
    } else if (allowDependencies && argument === "--sync-target") {
      syncTarget = true;
    } else if (allowDependencies && argument === "--policy-file" && value) {
      if (policyFile)
        throw new CodedError(
          "usage",
          "--policy-file may be specified only once",
        );
      policyFile = value;
      index += 1;
    } else if (!allowDependencies && argument === "--session" && value) {
      if (sessionId) throw new Error("--session may be specified only once");
      sessionId = value;
      index += 1;
    } else if (!allowDependencies && argument === "--rollout" && value) {
      if (rolloutDisposition)
        throw new Error("--rollout may be specified only once");
      if (!["none", "applied", "automated", "manual"].includes(value))
        throw new Error(
          "--rollout must be none, applied, automated, or manual",
        );
      rolloutDisposition = value as RolloutDisposition;
      index += 1;
    } else if (!allowDependencies && argument === "--follow-up" && value) {
      if (!value.trim()) throw new Error("--follow-up must not be empty");
      rolloutFollowUps.push(value.trim());
      index += 1;
    } else if (!allowDependencies && argument === "--batch-with" && value) {
      if (!/^[\w-]{1,128}$/.test(value))
        throw new CodedError("usage", "--batch-with needs a session ID");
      batchWith.push(value);
      index += 1;
    } else {
      throw new CodedError(
        "usage",
        `Unknown or incomplete option: ${argument}`,
      );
    }
  }
  return {
    summary,
    dependsOn,
    autoBranch,
    createWorktree,
    syncTarget,
    ...(policyFile ? { policyFile } : {}),
    ...(harness ? { harness } : {}),
    rolloutFollowUps,
    batchWith,
    ...(rolloutDisposition ? { rolloutDisposition } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function rejectArguments(args: string[]): void {
  if (args.length) throw new Error(`Unexpected arguments: ${args.join(" ")}`);
}

function parseCommitOptions(args: string[]): {
  message: string;
  sessionId?: string;
} {
  let message = "";
  let sessionId: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (
      (argument === "--message" || argument === "-m") &&
      value !== undefined
    ) {
      if (message) throw new Error("commit accepts exactly one message");
      message = value;
      index += 1;
    } else if (argument === "--session" && value !== undefined) {
      if (sessionId) throw new Error("--session may be specified only once");
      sessionId = value;
      index += 1;
    } else {
      throw new Error(`Unknown or incomplete commit option: ${argument}`);
    }
  }
  return { message, ...(sessionId ? { sessionId } : {}) };
}

/**
 * Takes `--retry "<what changed>"` out of the arguments. Values of other
 * options are skipped, so a summary that reads "--retry" stays a summary.
 */
function takeRetryOption(args: string[]): { args: string[]; reason?: string } {
  const valued = new Set([
    "--summary",
    "--session",
    "--rollout",
    "--follow-up",
    "--batch-with",
    "--harness",
    "--policy-file",
  ]);
  const rest: string[] = [];
  let reason: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--retry") {
      const value = args[index + 1]?.trim();
      if (!value || value.startsWith("--") || reason !== undefined)
        throw new CodedError(
          "usage",
          '--retry takes what changed since the failure, once: --retry "<what changed>"',
        );
      reason = value.slice(0, 500);
      index += 1;
      continue;
    }
    rest.push(argument);
    if (valued.has(argument) && index + 1 < args.length)
      rest.push(args[(index += 1)]!);
  }
  return { args: rest, ...(reason === undefined ? {} : { reason }) };
}

function parseSessionOption(args: string[]): string | undefined {
  if (args.length === 0) return undefined;
  if (args.length === 2 && args[0] === "--session" && args[1]) return args[1];
  throw new CodedError(
    "usage",
    "Expected at most one --session <session-id> option",
  );
}

function parseRegisterOptions(args: string[]): {
  path: string | undefined;
  autoConfig: boolean;
  setupCommands: [string, ...string[]][];
  movedFrom: string | undefined;
} {
  let path: string | undefined;
  let movedFrom: string | undefined;
  let autoConfig = false;
  const setupCommands: [string, ...string[]][] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--auto-config" && !autoConfig) {
      autoConfig = true;
    } else if (argument === "--setup-command") {
      const value = args[index + 1];
      if (value === undefined) throw registerUsageError();
      setupCommands.push(parseCommand(value));
      index += 1;
    } else if (argument === "--moved-from" && movedFrom === undefined) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--"))
        throw registerUsageError();
      movedFrom = value;
      index += 1;
    } else if (!argument.startsWith("--") && path === undefined) {
      path = argument;
    } else {
      throw registerUsageError();
    }
  }
  return { path, autoConfig, setupCommands, movedFrom };
}

function parseCommand(value: string): [string, ...string[]] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Invalid --setup-command JSON: ${value}`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((part) => typeof part === "string" && part.length > 0)
  ) {
    throw new Error(
      '--setup-command must be a JSON array of non-empty strings, for example \'["make","setup"]\'',
    );
  }
  return parsed as [string, ...string[]];
}

function registerUsageError(): Error {
  return new Error(
    "Usage: seshx register [repo-path] [--auto-config] [--setup-command '<json-array>']... [--moved-from <old-path>]",
  );
}

function parseReconcileOptions(args: string[]): {
  apply: boolean;
  path: string | undefined;
} {
  let apply = false;
  let path: string | undefined;
  for (const argument of args) {
    if (argument === "--apply" && !apply) apply = true;
    else if (!argument.startsWith("--") && path === undefined) path = argument;
    else throw new Error("Usage: seshx reconcile [repo-path] [--apply]");
  }
  return { apply, path };
}

const helpText = `seshx - one-shot Git integration (sesh-integrator)

Compatibility commands: sesh-integrator, pintx, parallel-integrator, codex-handoff

Usage:
  seshx setup [--detected | --harness <name>...] [--yes] [--replace-unmanaged] [--replace-edited] [--allow-downgrade]
  seshx uninstall [--harness <name>...] [--yes]
  seshx skill install [--replace-unmanaged] [--replace-edited] [--allow-downgrade]
  seshx skill status [--json]
  seshx skill remove
  seshx skill path
  seshx installation-check
  seshx installation-readiness
  seshx worktree-location [--directory <absolute-path> | --repo-local]
  seshx capabilities [--recheck | --mode manual|automatic]
  seshx version [--json]
  seshx init
  seshx config apply [--layer <file>]... [--var <name>=<value>]... [--drop-include <path>]... [--register <repo-path>]... [--check]
  seshx config check --layer <file>... [--var <name>=<value>]... [--portable] [--older-coordinators]
  seshx disable [repo-path]
  seshx enable [repo-path]
  seshx register [repo-path] [--auto-config] [--setup-command '<json-array>']... [--moved-from <old-path>]
  seshx begin --summary "..." [--harness codex|claude|antigravity|grok] [--create-worktree] [--no-auto-branch] [--depends-on <session-id>]... [--policy-file <path>] [--sync-target] [--json]
  seshx commit --message "..." [--session <session-id>]
  seshx validate [--session <session-id>] [--retry "<what changed>"] [--progress-json]
  seshx catch-up [--check | --continue | --abort] [--sync-target] [--session <session-id>] [--json]
  seshx integrate --summary "..." --rollout <none|applied|automated|manual> [--follow-up "<TASK-ID>: <action, destination, exact configuration names; no secret values>"]... [--session <session-id>] [--batch-with <session-id>]... [--retry "<what changed>"] [--json] [--progress-json]
  seshx resume [--session <session-id>] [--accept-staged-resolution] [--retry "<what changed>"] [--json] [--progress-json]
  seshx reopen --session <session-id> --reason "<what will change>" [--json]
  seshx progress --session <session-id> [--json] [--tail [<lines>]] [--no-progress-seconds <n>]
  seshx adopt <branch | pull-request-url> --rollout <none|applied|automated|manual> [--follow-up "<TASK-ID>: ..."]... [--summary "..."] [--harness codex|claude|antigravity|grok] [--policy-file <path>] [--sync-target] [--retry "<what changed>"] [--json]
  seshx guidance cloud-sandbox
  seshx queue [status | configure --concurrency <unlimited|auto|1-64> | configure --full-validations <unlimited|1-64> | configure --wait-seconds <1-86400> | recover <entry-id> --confirmed-stopped]
  seshx status [--session <session-id>]
  seshx status --session <session-id> --json
  seshx policy check --file <path> [--repository <owner/name>]
  seshx dashboard [--web [--no-open] [--port <port>]]
  seshx finish --no-changes --summary "..." [--session <session-id>] [--satisfied-by <session-id>]
  seshx tasks list [--session <session-id>]
  seshx tasks add --title "..." [--title "..."]... [--description "..."] [--session <session-id>]
  seshx tasks update <task-id> [--title "..."] [--description "..."] [--status pending|in_progress|completed|blocked|skipped] [--reason "..."] [--session <session-id>]
  seshx tasks move <task-id> --position <n> [--session <session-id>]
  seshx sessions audit [--repo <path>] [--idle-days <n>] [--json]
  seshx sessions idle --repo <path>
  seshx abandon --session <session-id> --reason "..." [--include-unsaved]
  seshx abandon --session <session-id> --superseded-by <session-id> [--reason "..."] [--include-unsaved]
  seshx abandon --session <session-id> --cancelled --reason "..."
  seshx abandon --all [--repo <path>] [--idle-days <n>] [--bucket <list>] [--include-unsaved] [--apply --reason "..."]
  seshx restore --session <session-id>
  seshx incident <ticket-id>
  seshx reconcile [repo-path] [--apply]
  seshx restore-target [--policy-file <path>] [--json]
  seshx draft-checks
  seshx audit-legacy
  seshx cleanup-guidance [--apply]
  seshx doctor [--installed | --harness codex|claude|antigravity|grok]
  seshx benchmark [--runs <n>] [--json] [--check]
`;

// Commands that manage the skill themselves, or promise to be read-only.
const noSkillHeal = new Set([
  "draft-checks",
  "skill",
  "setup",
  "uninstall",
  "doctor",
  "progress",
]);

if (isMainModule()) {
  if (!noSkillHeal.has(process.argv[2] ?? "")) healWorkflowSkill();
  main().catch((error: unknown) => {
    process.stderr.write(
      `seshx: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    // A command may document its own error exit code, such as `config apply`.
    const code = (error as { exitCode?: unknown } | undefined)?.exitCode;
    process.exitCode = typeof code === "number" && code > 1 ? code : 1;
  });
}

function isMainModule(): boolean {
  const argument = process.argv[1];
  if (!argument) return false;
  try {
    return (
      realpathSync(argument) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}
