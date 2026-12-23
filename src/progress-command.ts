import { CodedError } from "./delivery-policy.js";
import {
  formatDuration,
  readProgress,
  type ProgressDocument,
  type ProgressReuse,
  type ProgressStep,
} from "./progress.js";

const DEFAULT_TAIL = 40;

/**
 * `seshx progress --session <id> [--json] [--tail [n]] [--no-progress-seconds n]`.
 * Reads the progress file only; it takes no session lock or build queue slot.
 */
export async function progressCommand(args: string[]): Promise<void> {
  let sessionId: string | undefined;
  let json = false;
  let tail: number | undefined;
  let noProgressSeconds: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const next = args[index + 1];
    if (argument === "--json") json = true;
    else if (argument === "--session" && next && !next.startsWith("--")) {
      sessionId = next;
      index += 1;
    } else if (argument === "--tail") {
      if (next !== undefined && /^\d+$/.test(next)) {
        tail = Number(next);
        index += 1;
      } else tail = DEFAULT_TAIL;
    } else if (
      argument === "--no-progress-seconds" &&
      next !== undefined &&
      /^\d+$/.test(next) &&
      Number(next) > 0
    ) {
      noProgressSeconds = Number(next);
      index += 1;
    } else
      throw new CodedError(
        "usage",
        "Usage: seshx progress --session <session-id> [--json] [--tail [<lines>]] [--no-progress-seconds <n>]",
      );
  }
  if (!sessionId)
    throw new CodedError(
      "usage",
      "Usage: seshx progress --session <session-id> [--json] [--tail [<lines>]] [--no-progress-seconds <n>]",
    );
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId))
    throw new CodedError("usage", "Invalid session ID");
  const document = await readProgress(sessionId, {
    ...(tail !== undefined ? { tail } : {}),
    ...(noProgressSeconds !== undefined ? { noProgressSeconds } : {}),
  });
  if (json) {
    process.stdout.write(
      `${JSON.stringify(document ?? { schema: "sesh-integrator/progress@1", sessionId, state: "none", steps: [], reuse: null, history: [] }, null, 2)}\n`,
    );
    return;
  }
  if (!document) {
    process.stdout.write(
      `No progress recorded for ${sessionId}: validate, integrate or resume has not run for it with this runtime.\n`,
    );
    return;
  }
  process.stdout.write(formatProgress(document));
}

export function formatProgress(document: ProgressDocument): string {
  const lines: string[] = [];
  for (const earlier of document.history ?? []) {
    lines.push(
      `earlier ${earlier.command} ${earlier.state} in ${formatDuration(earlier.elapsedSeconds)}, started ${earlier.startedAt}`,
    );
    if (earlier.reuse) lines.push(reuseLine(earlier.reuse));
    for (const step of earlier.steps) lines.push(...stepLines(step, document));
  }
  const running = document.state === "running";
  const recorder =
    running && document.recorderAlive === false
      ? " (its process has exited; this record is no longer updated)"
      : "";
  lines.push(
    `${document.command} ${running ? "running" : document.state} for ${formatDuration(document.elapsedSeconds)}${recorder}`,
  );
  lines.push(
    `  session ${document.sessionId} | pid ${document.pid} on ${document.hostname} | updated ${ago(document.updatedAt, document.readAt)}`,
  );
  if (document.reuse) lines.push(reuseLine(document.reuse));
  for (const step of document.steps) lines.push(...stepLines(step, document));
  return `${lines.join("\n")}\n`;
}

function reuseLine(reuse: ProgressReuse): string {
  const parts = [`  source validation reuse ${reuse.outcome}: ${reuse.reason}`];
  if (reuse.tier) parts.push(`tier ${reuse.tier}`);
  parts.push(`${reuse.differingPaths} differing path(s)`);
  if (reuse.reusedCommands)
    parts.push(
      reuse.reusedCommands.length
        ? `reused ${reuse.reusedCommands.join("; ")}`
        : "no source results reused",
    );
  return parts.join(" | ");
}

function stepLines(step: ProgressStep, document: ProgressDocument): string[] {
  const parts = [
    `${step.id} [${step.state}]`,
    `${step.label}: ${step.command.join(" ")}`,
  ];
  if (step.group !== null) parts.push(`group ${step.group}`);
  if (step.reused) parts.push(`reused ${step.reused}`);
  if (step.waitingFor) parts.push(`waiting for ${step.waitingFor}`);
  if (step.elapsedSeconds !== null)
    parts.push(formatDuration(step.elapsedSeconds));
  if (step.attempt > 1) parts.push(`attempt ${step.attempt}`);
  if (step.exitCode !== null) parts.push(`exit ${step.exitCode}`);
  if (step.tests)
    parts.push(
      `${step.tests.finished}${step.tests.total !== null ? `/${step.tests.total}` : ""} ${step.tests.unit === "files" ? "test files" : step.tests.unit === "packages" ? "packages" : "tests"} finished`,
    );
  if (step.usual)
    parts.push(
      `usually ~${formatDuration(step.usual.seconds)} on this worker (${step.usual.runs} run${step.usual.runs === 1 ? "" : "s"})`,
    );
  if (step.state === "running") {
    parts.push(
      step.lastOutputAt
        ? `last output ${ago(step.lastOutputAt, document.readAt)}`
        : "no output yet",
    );
    const live = step.liveness;
    if (live)
      parts.push(
        live.error
          ? `process sample failed: ${live.error}`
          : `${live.processCount} process(es), CPU ${live.cpuSeconds}s${live.cpuIncreasing === null ? "" : live.cpuIncreasing ? " rising" : " flat"}`,
      );
  }
  const lines = [`  ${parts.join(" | ")}`];
  if (step.error) lines.push(`    error: ${step.error}`);
  if (step.noProgress) {
    const waiting = step.noProgress.waitingOn
      .map(
        (entry) => `${entry.name} (pid ${entry.pid}, CPU ${entry.cpuSeconds}s)`,
      )
      .join(", ");
    lines.push(
      `    no progress for ${formatDuration(step.noProgress.seconds)}: no output${step.noProgress.basis === "output_and_cpu" ? " and no CPU growth" : ""}${waiting ? `; waiting on ${waiting}` : ""}`,
    );
  }
  for (const line of step.tail ?? []) lines.push(`    > ${line}`);
  return lines;
}

function ago(iso: string, now: string): string {
  return `${formatDuration((Date.parse(now) - Date.parse(iso)) / 1000)} ago`;
}
