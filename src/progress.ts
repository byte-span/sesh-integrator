import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  processSnapshot,
  processTree,
  withCommandLines,
} from "./process-tree.js";
import {
  checkRepository,
  recordCheckDuration,
  usualCheckDuration,
  type UsualDuration,
} from "./check-durations.js";
import { redactSecrets } from "./redaction.js";
import { runtimePaths, writeJsonAtomic } from "./runtime.js";
import {
  TestCounter,
  type ProgressDeclaration,
  type TestCounts,
} from "./test-counter.js";

/**
 * Live progress of a running lifecycle command (validate, integrate, resume).
 * The running command writes `<runtime>/progress/<session-id>.json`; any other
 * process reads it without locks through `seshx progress`. Progress is only
 * reported: nothing here stops, kills or times out work.
 * Canonical description: docs/progress.md.
 */
export const PROGRESS_SCHEMA = "sesh-integrator/progress@1";
export const PROGRESS_EVENT_SCHEMA = "sesh-integrator/progress-event@1";

export type StepState = "pending" | "running" | "passed" | "failed" | "skipped";

export interface ProgressProcess {
  pid: number;
  ppid: number;
  name: string;
  cpuSeconds: number;
  /** Command line, secrets redacted, cut to 300 characters; when known. */
  commandLine?: string;
}

export interface StepLiveness {
  sampledAt: string;
  /** Any process of the step's tree still exists. */
  alive: boolean;
  processCount: number;
  /** Processes in the tree other than the command's own process. */
  childCount: number;
  cpuSeconds: number;
  /** null until a second sample can be compared. */
  cpuIncreasing: boolean | null;
  /** Last sample showing CPU growth or a new process; null if none yet. */
  lastCpuGrowthAt: string | null;
  /** Up to 20 processes of the tree. */
  processes: ProgressProcess[];
  /** Why the process table could not be read; other fields are then stale. */
  error?: string;
}

export interface NoProgressMark {
  since: string;
  seconds: number;
  /** `output_and_cpu` when CPU sampling works, else `output_only`. */
  basis: "output_and_cpu" | "output_only";
  waitingOn: ProgressProcess[];
}

export { TestCounter, type TestCounts } from "./test-counter.js";
export type { UsualDuration } from "./check-durations.js";

export interface ProgressStep {
  id: string;
  label: string;
  command: string[];
  cwd: string;
  /** Validation step group; steps sharing a group run in parallel. */
  group: number | null;
  state: StepState;
  /** Set when a passed step reused an earlier result instead of running. */
  reused: string | null;
  attempt: number;
  /** What a pending step waits for, such as a build queue slot. */
  waitingFor: string | null;
  pid: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedSeconds: number | null;
  exitCode: number | null;
  error: string | null;
  lastOutputAt: string | null;
  outputLines: number;
  tests: TestCounts | null;
  /** The checks.json check name; null for unnamed commands. */
  check: string | null;
  /** How long the check's recent passed runs took on this worker. */
  usual: UsualDuration | null;
  liveness: StepLiveness | null;
  noProgress: NoProgressMark | null;
  /** Last output lines; present in the file and with `seshx progress --tail`. */
  tail?: string[];
}

/**
 * Integration validation's source reuse decision (SPEC 10.6): the same
 * outcome, reason, tier and path count the performance record keeps.
 */
export interface ProgressReuse {
  outcome: "exact-tree" | "applied" | "skipped";
  reason: string;
  tier: string | null;
  /** Paths that differ between the validated source and merged trees. */
  differingPaths: number;
  /** Commands that reused a source result; null until validation ends. */
  reusedCommands: string[] | null;
}

/** An earlier lifecycle command of the session, kept when a new one starts. */
export interface ProgressHistoryEntry {
  command: string;
  /** `interrupted`: its process ended before it recorded an end. */
  state: "passed" | "failed" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  elapsedSeconds: number;
  error: string | null;
  reuse: ProgressReuse | null;
  /** Its steps, without output tails or process samples. */
  steps: ProgressStep[];
}

/** Earlier commands kept per session, oldest first. */
export const HISTORY_LIMIT = 20;

export interface ProgressRecord {
  schema: typeof PROGRESS_SCHEMA;
  sessionId: string | null;
  command: string;
  pid: number;
  hostname: string;
  platform: NodeJS.Platform;
  state: "running" | "passed" | "failed";
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** Why the command failed, secrets redacted; null otherwise. */
  error: string | null;
  elapsedSeconds: number;
  settings: {
    noProgressSeconds: number;
    sampleSeconds: number;
    tailLines: number;
  };
  steps: ProgressStep[];
  /** Integration validation's source reuse decision; null when none ran. */
  reuse: ProgressReuse | null;
  /** The session's earlier lifecycle commands, oldest first. */
  history: ProgressHistoryEntry[];
}

export interface StepHandle {
  readonly id: string;
  waiting(reason: string): void;
  running(pid: number | undefined): void;
  output(text: string): void;
  finish(exitCode: number): void;
  fail(error: unknown): void;
}

export const DEFAULT_NO_PROGRESS_SECONDS = 600;
const DEFAULT_SAMPLE_SECONDS = 15;
const DEFAULT_STREAM_SECONDS = 30;
const TAIL_LINES = 200;
const MAX_LINE_LENGTH = 2_000;
const MAX_PROCESSES = 20;
const WRITE_DELAY_MS = 1_000;

interface StepState_ {
  record: ProgressStep;
  tail: string[];
  partial: string;
  counter: TestCounter;
  previousCpu: Map<number, number> | undefined;
  noProgressReported: boolean;
}

interface Tracker {
  record: ProgressRecord;
  steps: StepState_[];
  sessionIds: string[];
  /** Each bound session's earlier commands, read from its previous record. */
  history: Map<string, ProgressHistoryEntry[]>;
  dirty: boolean;
  writeTimer: NodeJS.Timeout | undefined;
  writing: Promise<void>;
  sampleTimer: NodeJS.Timeout | undefined;
  streamTimer: NodeJS.Timeout | undefined;
  sampling: boolean;
  /** Usual-duration reads and writes; awaited before the record ends. */
  durations: Promise<unknown>[];
  stream: ((event: Record<string, unknown>) => void) | undefined;
  writeWarned: boolean;
}

let active: Tracker | undefined;

export function progressDirectory(): string {
  return join(runtimePaths().root, "progress");
}

export function progressPath(sessionId: string): string {
  return join(progressDirectory(), `${sessionId}.json`);
}

function positiveSeconds(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Start recording progress for one lifecycle command in this process. */
export function startProgress(
  command: string,
  options: { stream?: (event: Record<string, unknown>) => void } = {},
): void {
  stopTimers(active);
  const now = new Date().toISOString();
  const settings = {
    noProgressSeconds: positiveSeconds(
      "SESHX_NO_PROGRESS_SECONDS",
      DEFAULT_NO_PROGRESS_SECONDS,
    ),
    sampleSeconds: positiveSeconds(
      "SESHX_PROGRESS_SAMPLE_SECONDS",
      DEFAULT_SAMPLE_SECONDS,
    ),
    tailLines: TAIL_LINES,
  };
  const tracker: Tracker = {
    record: {
      schema: PROGRESS_SCHEMA,
      sessionId: null,
      command,
      pid: process.pid,
      hostname: hostname(),
      platform: process.platform,
      state: "running",
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      error: null,
      elapsedSeconds: 0,
      settings,
      steps: [],
      reuse: null,
      history: [],
    },
    steps: [],
    sessionIds: [],
    history: new Map(),
    dirty: false,
    writeTimer: undefined,
    writing: Promise.resolve(),
    sampleTimer: undefined,
    streamTimer: undefined,
    sampling: false,
    durations: [],
    stream: options.stream,
    writeWarned: false,
  };
  active = tracker;
  tracker.sampleTimer = setInterval(
    () => void sample(tracker).catch(() => undefined),
    settings.sampleSeconds * 1_000,
  );
  tracker.sampleTimer.unref();
  if (tracker.stream) {
    tracker.streamTimer = setInterval(
      () => emit(tracker, "heartbeat"),
      positiveSeconds("SESHX_PROGRESS_STREAM_SECONDS", DEFAULT_STREAM_SECONDS) *
        1_000,
    );
    tracker.streamTimer.unref();
    emit(tracker, "started");
  }
}

/** Attach the running command to a session so its record can be read. */
export function bindProgressSession(sessionId: string): void {
  const tracker = active;
  if (!tracker || tracker.sessionIds.includes(sessionId)) return;
  tracker.sessionIds.push(sessionId);
  tracker.record.sessionId ??= sessionId;
  // Writes queue behind this read, so the previous record is never lost.
  tracker.writing = tracker.writing.then(() =>
    loadHistory(tracker, sessionId).catch(() => undefined),
  );
  scheduleWrite(tracker, 0);
}

/** Keep the session's previous record and its history as earlier commands. */
async function loadHistory(tracker: Tracker, sessionId: string): Promise<void> {
  let previous: Partial<ProgressRecord>;
  try {
    previous = JSON.parse(
      await readFile(progressPath(sessionId), "utf8"),
    ) as Partial<ProgressRecord>;
  } catch {
    return;
  }
  if (previous.schema !== PROGRESS_SCHEMA || !previous.command) return;
  const earlier = Array.isArray(previous.history) ? previous.history : [];
  tracker.history.set(
    sessionId,
    [...earlier, historyEntry(previous as ProgressRecord)].slice(
      -HISTORY_LIMIT,
    ),
  );
}

function historyEntry(record: ProgressRecord): ProgressHistoryEntry {
  const interrupted = record.state === "running";
  const end = record.finishedAt ?? record.updatedAt ?? null;
  return {
    command: record.command,
    state: record.state === "running" ? "interrupted" : record.state,
    startedAt: record.startedAt,
    finishedAt: interrupted ? null : end,
    elapsedSeconds: record.elapsedSeconds ?? 0,
    error: record.error ?? null,
    reuse: record.reuse ?? null,
    steps: (Array.isArray(record.steps) ? record.steps : []).map((step) => {
      const { tail: _tail, ...rest } = step;
      const copy: ProgressStep = { ...rest, liveness: null, noProgress: null };
      if (interrupted && copy.state === "running") {
        copy.state = "failed";
        copy.error ??= "Command stopped while the step was running";
      } else if (interrupted && copy.state === "pending")
        copy.state = "skipped";
      return copy;
    }),
  };
}

/**
 * Record integration validation's source reuse decision; `reusedCommands`
 * fills in once validation ends. Does nothing when no command is recorded.
 */
export function recordProgressReuse(
  reuse: Omit<ProgressReuse, "reusedCommands">,
): void {
  const tracker = active;
  if (!tracker) return;
  tracker.record.reuse = { ...reuse, reusedCommands: null };
  scheduleWrite(tracker, 0);
}

export function recordProgressReusedCommands(commands: string[]): void {
  const tracker = active;
  if (!tracker?.record.reuse) return;
  tracker.record.reuse.reusedCommands = [...commands];
  scheduleWrite(tracker, 0);
}

/** Finish the command's record. Never throws. */
export async function finishProgress(
  status: "passed" | "failed",
  error?: unknown,
): Promise<void> {
  const tracker = active;
  if (!tracker) return;
  active = undefined;
  stopTimers(tracker);
  const now = new Date().toISOString();
  for (const step of tracker.steps)
    if (step.record.state === "pending") {
      step.record.state = "skipped";
      step.record.waitingFor = null;
    } else if (step.record.state === "running") {
      // The command ended without reporting this step's end.
      step.record.state = "failed";
      step.record.finishedAt = now;
      step.record.error ??= "Command ended while the step was running";
    }
  tracker.record.state = status;
  tracker.record.finishedAt = now;
  if (error !== undefined)
    tracker.record.error = redactSecrets(
      error instanceof Error ? error.message : String(error),
    );
  emit(tracker, "finished");
  await Promise.allSettled(tracker.durations);
  await tracker.writing;
  tracker.dirty = true;
  await writeRecord(tracker);
}

/**
 * Register steps known before they run, so readers see the whole plan.
 * Returns undefined handles when no command is being recorded.
 */
export function planProgressStep(
  label: string,
  command: string[],
  cwd: string,
  options: {
    group?: number;
    reused?: string;
    /** The checks.json check name; its usual duration is read and kept. */
    check?: string;
    /** The check's checks.json progress declaration. */
    progress?: ProgressDeclaration;
  } = {},
): StepHandle | undefined {
  const tracker = active;
  if (!tracker) return undefined;
  const state: StepState_ = {
    record: {
      id: `s${tracker.steps.length + 1}`,
      label,
      command: [...command],
      cwd,
      group: options.group ?? null,
      state: options.reused ? "passed" : "pending",
      reused: options.reused ?? null,
      attempt: 0,
      waitingFor: null,
      pid: null,
      startedAt: null,
      finishedAt: null,
      elapsedSeconds: null,
      exitCode: null,
      error: null,
      lastOutputAt: null,
      outputLines: 0,
      tests: null,
      check: options.check ?? null,
      usual: null,
      liveness: null,
      noProgress: null,
    },
    tail: [],
    partial: "",
    counter: new TestCounter(options.progress),
    previousCpu: undefined,
    noProgressReported: false,
  };
  tracker.steps.push(state);
  scheduleWrite(tracker);
  if (options.check) {
    const check = options.check;
    tracker.durations.push(
      (async () => {
        const repository = await checkRepository(cwd);
        if (!repository) return;
        const usual = await usualCheckDuration(
          repository,
          check,
          tracker.record.hostname,
          tracker.record.platform,
        );
        if (!usual) return;
        state.record.usual = usual;
        scheduleWrite(tracker, 0);
      })().catch(() => undefined),
    );
  }
  return handleFor(tracker, state);
}

/** Keep a passed, executed check's duration for its usual duration. */
function keepDuration(tracker: Tracker, step: StepState_): void {
  const record = step.record;
  if (!record.check || record.reused || !record.startedAt || !record.finishedAt)
    return;
  const seconds = stepElapsed(record, Date.now());
  if (seconds === null) return;
  const check = record.check;
  tracker.durations.push(
    (async () => {
      const repository = await checkRepository(record.cwd);
      if (!repository) return;
      await recordCheckDuration(
        repository,
        check,
        seconds,
        tracker.record.hostname,
        tracker.record.platform,
        record.finishedAt!,
      );
    })().catch(() => undefined),
  );
}

function handleFor(tracker: Tracker, step: StepState_): StepHandle {
  const record = step.record;
  return {
    id: record.id,
    waiting(reason) {
      if (record.state !== "pending") return;
      record.waitingFor = reason;
      scheduleWrite(tracker, 0);
    },
    running(pid) {
      const now = new Date().toISOString();
      record.state = "running";
      record.attempt += 1;
      record.waitingFor = null;
      record.pid = pid ?? null;
      record.startedAt = now;
      record.finishedAt = null;
      record.exitCode = null;
      record.error = null;
      record.liveness = null;
      record.noProgress = null;
      step.previousCpu = undefined;
      step.noProgressReported = false;
      scheduleWrite(tracker, 0);
      emit(tracker, "step_started", record.id);
    },
    output(text) {
      if (record.state !== "running") return;
      record.lastOutputAt = new Date().toISOString();
      addOutput(step, text);
      if (record.noProgress) {
        record.noProgress = null;
        step.noProgressReported = false;
      }
      scheduleWrite(tracker);
    },
    finish(exitCode) {
      if (record.state !== "running") return;
      end(tracker, step, exitCode === 0 ? "passed" : "failed", exitCode);
    },
    fail(error) {
      if (record.state === "passed" || record.state === "failed") return;
      end(
        tracker,
        step,
        "failed",
        null,
        error instanceof Error ? error.message : String(error),
      );
    },
  };
}

function end(
  tracker: Tracker,
  step: StepState_,
  state: "passed" | "failed",
  exitCode: number | null,
  error?: string,
): void {
  const record = step.record;
  if (step.partial) flushPartial(step);
  record.state = state;
  record.waitingFor = null;
  record.finishedAt = new Date().toISOString();
  record.exitCode = exitCode;
  if (error) record.error = redactSecrets(error);
  record.noProgress = null;
  if (state === "passed") keepDuration(tracker, step);
  scheduleWrite(tracker, 0);
  emit(tracker, "step_finished", record.id);
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function cleanLine(line: string): string {
  const withoutAnsi = line.replace(ANSI, "");
  // A carriage return redraws the line; keep what is finally shown.
  const shown = withoutAnsi.split("\r").filter(Boolean).pop() ?? "";
  return shown.length > MAX_LINE_LENGTH
    ? `${shown.slice(0, MAX_LINE_LENGTH)}…`
    : shown;
}

function addOutput(step: StepState_, text: string): void {
  const lines = (step.partial + text).split("\n");
  step.partial = lines.pop() ?? "";
  if (step.partial.length > MAX_LINE_LENGTH * 4)
    step.partial = step.partial.slice(-MAX_LINE_LENGTH * 4);
  for (const line of lines) pushLine(step, line);
}

function flushPartial(step: StepState_): void {
  pushLine(step, step.partial);
  step.partial = "";
}

function pushLine(step: StepState_, raw: string): void {
  const line = cleanLine(raw);
  step.record.outputLines += 1;
  step.tail.push(line);
  if (step.tail.length > TAIL_LINES) step.tail.shift();
  if (step.counter.line(line)) step.record.tests = step.counter.counts();
}

function scheduleWrite(tracker: Tracker, delayMs = WRITE_DELAY_MS): void {
  tracker.dirty = true;
  if (tracker !== active) return;
  if (tracker.writeTimer) {
    if (delayMs > 0) return;
    clearTimeout(tracker.writeTimer);
  }
  tracker.writeTimer = setTimeout(() => {
    tracker.writeTimer = undefined;
    tracker.writing = tracker.writing.then(() => writeRecord(tracker));
  }, delayMs);
  tracker.writeTimer.unref();
}

function snapshot(tracker: Tracker, withTail: boolean): ProgressRecord {
  const now = Date.now();
  const record = tracker.record;
  record.updatedAt = new Date(now).toISOString();
  record.elapsedSeconds = seconds(now - Date.parse(record.startedAt));
  record.history = record.sessionId
    ? (tracker.history.get(record.sessionId) ?? [])
    : [];
  record.steps = tracker.steps.map((step) => {
    const copy: ProgressStep = { ...step.record };
    copy.elapsedSeconds = stepElapsed(copy, now);
    if (withTail)
      copy.tail = redactSecrets(
        [...step.tail, ...(step.partial ? [cleanLine(step.partial)] : [])].join(
          "\n",
        ),
      )
        .split("\n")
        .slice(-TAIL_LINES);
    return copy;
  });
  return structuredClone(record);
}

async function writeRecord(tracker: Tracker): Promise<void> {
  if (!tracker.dirty || tracker.sessionIds.length === 0) return;
  tracker.dirty = false;
  const document = snapshot(tracker, true);
  for (const sessionId of tracker.sessionIds) {
    try {
      await writeJsonAtomic(progressPath(sessionId), {
        ...document,
        sessionId,
        history: tracker.history.get(sessionId) ?? [],
      });
    } catch (error) {
      // Progress is advisory; a failed write must never fail the command.
      if (!tracker.writeWarned) {
        tracker.writeWarned = true;
        process.stderr.write(
          `Progress record not written (${error instanceof Error ? error.message : String(error)}); the command continues.\n`,
        );
      }
    }
  }
}

function emit(tracker: Tracker, event: string, stepId?: string): void {
  if (!tracker.stream) return;
  try {
    tracker.stream({
      schema: PROGRESS_EVENT_SCHEMA,
      event,
      ...(stepId ? { stepId } : {}),
      progress: snapshot(tracker, false),
    });
  } catch {
    // A closed stream must not fail the command.
  }
}

function stopTimers(tracker: Tracker | undefined): void {
  if (!tracker) return;
  for (const timer of [
    tracker.writeTimer,
    tracker.sampleTimer,
    tracker.streamTimer,
  ])
    if (timer) {
      clearTimeout(timer);
      clearInterval(timer);
    }
  tracker.writeTimer = tracker.sampleTimer = tracker.streamTimer = undefined;
}

/** Sample every running step's process tree once. Exported for tests. */
export async function sampleProgressNow(): Promise<void> {
  if (active) await sample(active, true);
}

async function sample(tracker: Tracker, force = false): Promise<void> {
  if (tracker.sampling && !force) return;
  const running = tracker.steps.filter(
    (step) => step.record.state === "running" && step.record.pid !== null,
  );
  if (running.length === 0) return;
  tracker.sampling = true;
  try {
    const sampledAt = new Date().toISOString();
    let table: Awaited<ReturnType<typeof processSnapshot>> | undefined;
    let failure: string | undefined;
    try {
      table = await processSnapshot();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    for (const step of running) {
      // The step may have finished while the table was read.
      if (step.record.state !== "running") continue;
      await updateLiveness(step, sampledAt, table, failure);
      if (step.record.state !== "running") continue;
      const mark = noProgressMark(
        step.record,
        Date.parse(sampledAt),
        tracker.record.settings.noProgressSeconds,
      );
      step.record.noProgress = mark;
      if (mark && !step.noProgressReported) {
        step.noProgressReported = true;
        reportNoProgress(step.record, mark);
        emit(tracker, "no_progress", step.record.id);
      }
    }
    scheduleWrite(tracker, 0);
  } finally {
    tracker.sampling = false;
  }
}

async function updateLiveness(
  step: StepState_,
  sampledAt: string,
  table: Awaited<ReturnType<typeof processSnapshot>> | undefined,
  failure: string | undefined,
): Promise<void> {
  const record = step.record;
  if (!table) {
    record.liveness = {
      ...(record.liveness ?? {
        alive: true,
        processCount: 0,
        childCount: 0,
        cpuSeconds: 0,
        cpuIncreasing: null,
        lastCpuGrowthAt: null,
        processes: [],
      }),
      sampledAt,
      error: failure ?? "Process table unavailable",
    };
    return;
  }
  const tree = processTree(record.pid!, table);
  const cpu = new Map(tree.map((entry) => [entry.pid, entry.cpuSeconds]));
  const previous = step.previousCpu;
  let grew: boolean | null = null;
  if (previous) {
    grew = tree.some(
      (entry) =>
        !previous.has(entry.pid) ||
        entry.cpuSeconds > (previous.get(entry.pid) ?? 0),
    );
  }
  step.previousCpu = cpu;
  const lastGrowth = grew
    ? sampledAt
    : (record.liveness?.lastCpuGrowthAt ?? record.startedAt);
  record.liveness = {
    sampledAt,
    alive: tree.length > 0,
    processCount: tree.length,
    childCount: tree.filter((entry) => entry.pid !== record.pid).length,
    cpuSeconds: round(tree.reduce((sum, entry) => sum + entry.cpuSeconds, 0)),
    cpuIncreasing: grew,
    lastCpuGrowthAt: lastGrowth,
    processes: (await withCommandLines(tree.slice(0, MAX_PROCESSES))).map(
      (entry) => ({
        pid: entry.pid,
        ppid: entry.ppid,
        name: entry.name,
        cpuSeconds: round(entry.cpuSeconds),
        ...(entry.commandLine
          ? { commandLine: shorten(redactSecrets(entry.commandLine), 300) }
          : {}),
      }),
    ),
  };
}

function shorten(text: string, length: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

/**
 * Whether a running step has had neither output nor CPU growth for
 * `thresholdSeconds`. Reported only; never used to stop anything.
 */
export function noProgressMark(
  step: Pick<ProgressStep, "state" | "startedAt" | "lastOutputAt" | "liveness">,
  nowMs: number,
  thresholdSeconds: number,
): NoProgressMark | null {
  if (step.state !== "running" || !step.startedAt) return null;
  const cpuKnown =
    step.liveness !== null &&
    step.liveness.error === undefined &&
    step.liveness.lastCpuGrowthAt !== null;
  const times = [
    Date.parse(step.startedAt),
    step.lastOutputAt ? Date.parse(step.lastOutputAt) : 0,
    cpuKnown ? Date.parse(step.liveness!.lastCpuGrowthAt!) : 0,
  ];
  const since = Math.max(...times);
  const quiet = nowMs - since;
  if (quiet < thresholdSeconds * 1_000) return null;
  return {
    since: new Date(since).toISOString(),
    seconds: seconds(quiet),
    basis: cpuKnown ? "output_and_cpu" : "output_only",
    waitingOn: [...(step.liveness?.processes ?? [])],
  };
}

function reportNoProgress(step: ProgressStep, mark: NoProgressMark): void {
  const waiting = mark.waitingOn.length
    ? `; waiting on ${mark.waitingOn
        .map((entry) => `${entry.name} (pid ${entry.pid})`)
        .join(", ")}`
    : "";
  process.stderr.write(
    `No progress for ${formatDuration(mark.seconds)} in ${step.label}: ${shorten(step.command.join(" "), 120)} (no output${mark.basis === "output_and_cpu" ? " and no CPU growth" : ""}${waiting}). Reported only; the step keeps running.\n`,
  );
}

function stepElapsed(step: ProgressStep, nowMs: number): number | null {
  if (!step.startedAt) return null;
  const end = step.finishedAt ? Date.parse(step.finishedAt) : nowMs;
  return seconds(end - Date.parse(step.startedAt));
}

function seconds(ms: number): number {
  return Math.max(0, Math.round(ms / 100) / 10);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatDuration(totalSeconds: number): string {
  const whole = Math.floor(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

export interface ReadProgressOptions {
  /** Include up to this many tail lines per step (max 200). */
  tail?: number;
  noProgressSeconds?: number;
}

export interface ProgressDocument extends ProgressRecord {
  readAt: string;
  /** Whether the recording process still runs; null when on another host. */
  recorderAlive: boolean | null;
}

/**
 * Read a session's progress record without locks. Running steps' elapsed
 * time and no-progress marks are recomputed at read time.
 */
export async function readProgress(
  sessionId: string,
  options: ReadProgressOptions = {},
): Promise<ProgressDocument | undefined> {
  let text: string;
  try {
    text = await readFile(progressPath(sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const record = JSON.parse(text) as ProgressRecord;
  const now = Date.now();
  const recorderAlive =
    record.hostname === hostname() ? processAlive(record.pid) : null;
  const threshold =
    options.noProgressSeconds ?? record.settings.noProgressSeconds;
  const finished = record.finishedAt !== null;
  return {
    ...record,
    elapsedSeconds: finished
      ? record.elapsedSeconds
      : seconds(now - Date.parse(record.startedAt)),
    steps: record.steps.map((step) => {
      const { tail, ...rest } = step;
      // Records written before these fields existed read them as null.
      const copy: ProgressStep = {
        ...rest,
        check: rest.check ?? null,
        usual: rest.usual ?? null,
      };
      if (step.state === "running" && !finished) {
        copy.elapsedSeconds = stepElapsed(copy, now);
        copy.noProgress = noProgressMark(copy, now, threshold);
      }
      if (options.tail !== undefined) {
        const lines = Math.min(options.tail, TAIL_LINES);
        copy.tail = lines > 0 ? (tail ?? []).slice(-lines) : [];
      }
      return copy;
    }),
    // Records written before these fields existed read as empty.
    reuse: record.reuse ?? null,
    history: record.history ?? [],
    readAt: new Date(now).toISOString(),
    recorderAlive,
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
