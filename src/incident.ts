import { AgentAnswerError, runAgent } from "./agent.js";
import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { changedPaths, repositoryFiles } from "./git.js";
import {
  ensureRuntime,
  readConfig,
  runtimePaths,
  writeSession,
} from "./runtime.js";
import type { Incident, Session, ValidationFailureRecord } from "./types.js";
import {
  failureFiles,
  fileChange,
  listSome,
  locationFile,
  otherValidations,
  validationFailureEvidence,
} from "./validation-output.js";

type Diagnosis = Pick<
  Incident,
  "category" | "confidence" | "diagnosis" | "proposedFix" | "fixScope"
>;
type FailingFiles = NonNullable<Incident["failingFiles"]>;

const diagnosisTimeoutMs = 120_000;

export async function recordIncident(
  session: Session,
  error: string,
): Promise<Incident> {
  const paths = await ensureRuntime();
  const now = new Date();
  const id = `CH-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(3).toString("hex").toUpperCase()}`;
  const fingerprint = incidentFingerprint(session, error);
  const failure = currentValidationFailure(session.validationFailure, error);
  const failingFiles = failure
    ? await sessionFailingFiles(session, failure)
    : undefined;
  const investigation = await investigateFailure(
    session,
    error,
    fingerprint,
    failure,
    failingFiles,
  );
  const incident: Incident = {
    version: 1,
    id,
    sessionId: session.id,
    repositoryId: session.repositoryId,
    createdAt: now.toISOString(),
    status: session.status,
    ...(session.recoveryPhase ? { phase: session.recoveryPhase } : {}),
    fingerprint,
    ...investigation,
    ...(failingFiles ? { failingFiles } : {}),
    error,
    evidence: {
      ...(session.readyCommit ? { readyCommit: session.readyCommit } : {}),
      ...(session.integratedCommit
        ? { integratedCommit: session.integratedCommit }
        : {}),
      ...(session.integrationWorktreePath
        ? { integrationWorktreePath: session.integrationWorktreePath }
        : {}),
      ...(session.conflictPromptPath
        ? { conflictPromptPath: session.conflictPromptPath }
        : {}),
      ...(session.validationFailure
        ? { validationFailure: session.validationFailure }
        : {}),
    },
  };
  const path = join(paths.incidents, `${id}.json`);
  await writeFile(path, `${JSON.stringify(incident, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  session.latestIncidentId = id;
  await writeSession(session);
  return incident;
}

function normalizeForFingerprint(value: string): string {
  return value.replace(/[0-9a-f]{7,40}/gi, "<sha>").replace(/\d+/g, "<n>");
}

/**
 * Group incidents by what failed, not only by the command and exit code. A
 * validation failure adds its failing test names, or else its first error line,
 * so unrelated failures of one broad command (such as `pnpm test`) stay
 * separate. Other errors keep their previous fingerprints.
 */
export function incidentFingerprint(session: Session, error: string): string {
  const current = currentValidationFailure(session.validationFailure, error);
  const signature = current?.failingTests?.length
    ? `tests:${current.failingTests.join("\n")}`
    : current?.firstErrorLine
      ? `error:${current.firstErrorLine}`
      : "";
  return createHash("sha256")
    .update(
      `${session.status}\0${session.recoveryPhase ?? "none"}\0${normalizeForFingerprint(error)}${signature ? `\0${normalizeForFingerprint(signature)}` : ""}`,
    )
    .digest("hex")
    .slice(0, 12);
}

/** The validation failure behind `error`, not one from an earlier attempt. */
function currentValidationFailure(
  failure: ValidationFailureRecord | undefined,
  error: string,
): ValidationFailureRecord | undefined {
  return failure && error.includes(failure.message) ? failure : undefined;
}

async function isDirectory(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Split the files a failure names by whether this session's commits changed
 * them, so an owner can tell a regression from a test that broke elsewhere.
 */
async function sessionFailingFiles(
  session: Session,
  failure: ValidationFailureRecord,
): Promise<FailingFiles | undefined> {
  const files = failureFiles(failure);
  if (files.length === 0) return undefined;
  let changed: string[];
  let existing: string[] | undefined;
  try {
    // Source validation runs on the worktree's HEAD, later phases on the
    // ready commit.
    const inWorktree = await isDirectory(session.worktreePath);
    const to = session.readyCommit ?? (inWorktree ? "HEAD" : undefined);
    if (!to) return undefined;
    const cwd = inWorktree ? session.worktreePath : session.repositoryPath;
    changed = await changedPaths(cwd, session.startCommit, to);
    existing = await repositoryFiles(cwd, to);
  } catch {
    return undefined;
  }
  const having = (change: ReturnType<typeof fileChange>) =>
    files.filter((file) => fileChange(file, changed, existing) === change);
  const unknown = having("unknown");
  return {
    changedBySession: having("changed"),
    notChangedBySession: having("unchanged"),
    ...(unknown.length ? { unknown } : {}),
  };
}

/** One short line: the investigation's own failure reason, for example. */
function oneLine(text: string, max = 240): string {
  return shorten(text.replace(/\s+/g, " ").trim(), max);
}

/** Cut at a word boundary within `max` characters, marking the cut. */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  if (space > max * 0.6) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Whether a failure points at files this session changed, in words. Readers
 * take "none (...)" as proof that the failure is outside the session, so it is
 * said only when every file is known to be unchanged.
 */
function describeFailingFiles(files: FailingFiles): string {
  const unknown = files.unknown ?? [];
  const unchanged = files.notChangedBySession.length
    ? `; not changed: ${listSome(files.notChangedBySession, 3, ", ")}`
    : "";
  if (files.changedBySession.length)
    return `${listSome(files.changedBySession, 3, ", ")}${unchanged}${unknown.length ? `; could not tell: ${listSome(unknown, 3, ", ")}` : ""}`;
  if (unknown.length)
    return `could not tell (${listSome(unknown, 3, ", ")} may be changed by this session${unchanged})`;
  return `none (${listSome(files.notChangedBySession, 3, ", ")} unchanged by this session)`;
}

/**
 * A concrete report built only from recorded evidence, used when the agent
 * investigation is unavailable: what failed, where, whether this session
 * touched it, whether the machine was busy, and why diagnosis failed.
 */
function fallbackDiagnosis(
  session: Session,
  error: string,
  failure: ValidationFailureRecord | undefined,
  failingFiles: FailingFiles | undefined,
  investigationError: string,
): Diagnosis {
  const unavailable = `Automated diagnosis failed: ${investigationError}`;
  const base = {
    category: "unclassified",
    confidence: "low" as const,
    fixScope: "project" as const,
  };
  if (!failure)
    return {
      ...base,
      diagnosis: `${sentence(oneLine(error, 400))} ${sentence(unavailable)}`,
      proposedFix: session.awaitingConflictResolution
        ? `Resolve the conflicted files${session.integrationWorktreePath ? ` in ${session.integrationWorktreePath}` : ""}, stage them without committing, then run seshx resume.`
        : "Correct the condition named in the error, then rerun the command that failed or resume this session.",
    };
  const cause = [sentence(failure.message)];
  const tests = failure.failingTests ?? [];
  if (tests.length) cause.push(`Failing tests: ${listSome(tests, 3)}.`);
  if (failure.firstErrorLine)
    cause.push(sentence(`First error: ${failure.firstErrorLine}`));
  cause.push(sentence(unavailable));
  const locations = failure.failureLocations ?? [];
  const fix: string[] = [];
  if (failingFiles?.changedBySession.length) {
    const inChanged = locations.filter((location) =>
      failingFiles.changedBySession.includes(locationFile(location)),
    );
    fix.push(
      `Fix the failure in files this session changed (${listSome(inChanged.length ? inChanged : failingFiles.changedBySession, 3, ", ")}), then validate again.`,
    );
  } else if (failingFiles?.unknown?.length)
    fix.push(
      `Check which files the failure names (${listSome(failingFiles.unknown, 3, ", ")}): each fits a file this session changed, but could be another. Fix the failure where this session changed them, then validate again.`,
    );
  else if (failingFiles?.notChangedBySession.length)
    fix.push(
      `This session did not change the failing files (${listSome(locations.length ? locations : failingFiles.notChangedBySession, 3, ", ")}); check whether they also fail on the target branch, or depend on this session's changes, before editing them.`,
    );
  else if (locations.length)
    fix.push(`Start at ${listSome(locations, 3, ", ")}.`);
  else if (failure.firstErrorLine)
    fix.push("Start from the first error line in the output.");
  const others = otherValidations(failure);
  if (others && others.running + others.waiting > 0)
    fix.push(
      `${others.running} other validation(s) were running and ${others.waiting} waiting on this machine when it failed; if the failures are timeouts, rerun once the machine is quieter.`,
    );
  else if (others)
    fix.push(
      "No other validation was running on this machine when it failed, so contention is unlikely.",
    );
  if (failure.logPath) fix.push(`Full output: ${failure.logPath}`);
  else if (fix.length === 0)
    fix.push("Read the output tail kept in the failure record.");
  return { ...base, diagnosis: cause.join(" "), proposedFix: fix.join(" ") };
}

/**
 * A build-queue wait that timed out has a known cause: another session held
 * the slot or turn and showed no progress. Neither this session's code nor
 * its workflow instructions caused it, so no agent guesses at one.
 */
export function queueWaitDiagnosis(error: string): Diagnosis | undefined {
  const turn =
    /Timed out after (\d+)s waiting for a full validation turn without progress \(#\d+; held by (.+?)\): (.+?), no validation finished/.exec(
      error,
    );
  if (turn)
    return {
      category: "build-queue-wait",
      confidence: "high",
      fixScope: "environment",
      diagnosis: oneLine(
        `This session waited ${turn[1]}s for the machine's full validation turn, held by ${turn[2]}, which made no progress: ${turn[3]}. This session's own work did not fail.`,
        300,
      ),
      proposedFix: oneLine(
        `Check the holder with seshx progress --session <its session>; if it is hung, stop it, then resume this session. If it is only slow, resume this session (or raise seshx queue configure --wait-seconds).`,
        500,
      ),
    };
  const slot =
    /Timed out after (\d+)s without build queue progress \(([^)]*)\)/.exec(
      error,
    );
  if (slot)
    return {
      category: "build-queue-wait",
      confidence: "high",
      fixScope: "environment",
      diagnosis: oneLine(
        `This session waited ${slot[1]}s for a build queue slot (${slot[2]}) while no running command finished. This session's own work did not fail.`,
        300,
      ),
      proposedFix:
        "Check the running commands with seshx queue status; stop one that is hung, then resume this session. If they are only slow, resume this session (or raise seshx queue configure --wait-seconds).",
    };
  return undefined;
}

async function investigateFailure(
  session: Session,
  error: string,
  fingerprint: string,
  failure: ValidationFailureRecord | undefined,
  failingFiles: FailingFiles | undefined,
): Promise<
  Diagnosis & Pick<Incident, "investigationSource" | "investigationError">
> {
  const fallback = (reason: string) => {
    const investigationError = oneLine(reason);
    return {
      ...fallbackDiagnosis(
        session,
        error,
        failure,
        failingFiles,
        investigationError,
      ),
      investigationSource: "fallback" as const,
      investigationError,
    };
  };
  const queued = queueWaitDiagnosis(error);
  if (queued) return { ...queued, investigationSource: "known" };
  if (process.env.PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK === "1")
    return fallback("Agent investigation disabled by test harness");
  let retried = false;
  try {
    const priorCount = (await readPriorIncidents(fingerprint)).length;
    // Read where the failure happened, not the launch checkout, and let the
    // agent open the full validation log kept outside the repository.
    let cwd = session.repositoryPath;
    for (const candidate of [
      failure?.phase === "integration"
        ? session.integrationWorktreePath
        : undefined,
      session.worktreePath,
    ])
      if (await isDirectory(candidate)) {
        cwd = candidate!;
        break;
      }
    const logDirectory = failure?.logPath ? dirname(failure.logPath) : "";
    const readDirectories = (await isDirectory(logDirectory))
      ? [logDirectory]
      : [];
    const prompt = buildInvestigationPrompt(
      session,
      error,
      fingerprint,
      priorCount,
      failure,
      failingFiles,
    );
    const config = await readConfig();
    const timeoutMs =
      Number(process.env.PARALLEL_INTEGRATOR_TEST_DIAGNOSIS_TIMEOUT_MS) ||
      diagnosisTimeoutMs;
    const ask = async (text: string) =>
      normalizeDiagnosis(
        await runAgent({
          config,
          harness: session.harness ?? "codex",
          purpose: "diagnose",
          cwd,
          prompt: text,
          schema: investigationSchema,
          readDirectories,
          timeoutMs,
        }),
      );
    let diagnosis: Diagnosis;
    try {
      diagnosis = await ask(prompt);
    } catch (first) {
      // Only a decoded-but-unusable answer is worth one more request; a
      // timeout or failed run would fail the same way again.
      if (!(first instanceof AgentAnswerError)) throw first;
      retried = true;
      diagnosis = await ask(
        `${prompt}\n\nYour previous answer was rejected (${first.message}). Answer again with only the JSON object: no code fence, no other text, every field within its length limit.`,
      );
    }
    return { ...diagnosis, investigationSource: "agent" };
  } catch (errorValue) {
    const message = oneLine(
      errorValue instanceof Error ? errorValue.message : String(errorValue),
      220,
    );
    return fallback(retried ? `${message} (after one retry)` : message);
  }
}

const investigationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["category", "confidence", "diagnosis", "proposedFix", "fixScope"],
  properties: {
    category: { type: "string", minLength: 1, maxLength: 60 },
    confidence: { enum: ["high", "medium", "low"] },
    diagnosis: { type: "string", minLength: 1, maxLength: 300 },
    proposedFix: { type: "string", minLength: 1, maxLength: 500 },
    fixScope: {
      enum: ["instructions", "project", "environment", "user-state"],
    },
  },
} as const;

function buildInvestigationPrompt(
  session: Session,
  error: string,
  fingerprint: string,
  priorCount: number,
  failure: ValidationFailureRecord | undefined,
  failingFiles: FailingFiles | undefined,
): string {
  const others = failure ? otherValidations(failure) : undefined;
  return `Investigate why this sesh-integrator session did not complete. This is read-only analysis: do not modify files, Git state, runtime state, instructions, or external systems. Base conclusions on the supplied evidence and repository structure; avoid inventing facts. Prefer a systemic instruction fix when workflow behavior caused the failure, and a code fix only when evidence identifies a tool defect. Name the failing tests and their file:line when the evidence has them. Keep category within 60 characters, diagnosis within 300 and proposedFix within 500. Return only the requested JSON object, without a code fence.\n\nThe working directory is the checkout where the failure happened.${failure?.logPath ? ` The full validation output is in ${failure.logPath}; read it when the output tail is not enough.` : ""}\n\nFingerprint: ${fingerprint}\nPrior incidents with fingerprint: ${priorCount}\nSession evidence:\n${JSON.stringify({ sessionId: session.id, status: session.status, phase: session.recoveryPhase, taskSummary: session.taskSummary, completionSummary: session.completionSummary, readyCommit: session.readyCommit, integratedCommit: session.integratedCommit, awaitingConflictResolution: session.awaitingConflictResolution, validationFailure: session.validationFailure, failingFiles, otherValidationsAtFailure: others, error }, null, 2)}`;
}

/**
 * Accept a diagnosis that is close to valid: surrounding whitespace, enum
 * case and over-long text are fixed here; anything missing is rejected as an
 * answer worth asking for once more.
 */
function normalizeDiagnosis(value: unknown): Diagnosis {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AgentAnswerError("investigation response is not an object");
  const item = value as Record<string, unknown>;
  const text = (key: string, max: number): string => {
    const raw = item[key];
    if (typeof raw !== "string" || !raw.trim())
      throw new AgentAnswerError(`investigation response has no ${key}`);
    return shorten(raw.replace(/\s+/g, " ").trim(), max);
  };
  const choice = <T extends string>(key: string, allowed: readonly T[]): T => {
    const raw = String(item[key] ?? "")
      .trim()
      .toLowerCase();
    if (!allowed.includes(raw as T))
      throw new AgentAnswerError(
        `investigation response has an invalid ${key}: ${oneLine(String(item[key]), 40)}`,
      );
    return raw as T;
  };
  return {
    category: text("category", 60),
    confidence: choice("confidence", confidences),
    diagnosis: text("diagnosis", 300),
    proposedFix: text("proposedFix", 500),
    fixScope: choice("fixScope", fixScopes),
  };
}

const confidences = ["high", "medium", "low"] as const;
const fixScopes = [
  "instructions",
  "project",
  "environment",
  "user-state",
] as const;

async function readPriorIncidents(fingerprint: string): Promise<Incident[]> {
  const directory = runtimePaths().incidents;
  const names = (await readdir(directory)).filter((name) =>
    name.endsWith(".json"),
  );
  const incidents = await Promise.all(
    names.map(async (name) => {
      try {
        return JSON.parse(
          await readFile(join(directory, name), "utf8"),
        ) as Incident;
      } catch {
        return undefined;
      }
    }),
  );
  return incidents.filter(
    (item): item is Incident => item?.fingerprint === fingerprint,
  );
}

/**
 * The recorded facts behind an incident as label/value pairs: failing tests,
 * locations, first error, build queue, whether this session changed the
 * failing files, the full log, and why automated diagnosis failed.
 */
function incidentEvidence(incident: Incident): Array<[string, string]> {
  const failure = currentValidationFailure(
    incident.evidence.validationFailure,
    incident.error,
  );
  const lines: Array<[string, string]> = [];
  for (const line of failure ? validationFailureEvidence(failure) : [])
    if (line[0] !== "output tail") lines.push(line);
  if (incident.failingFiles)
    lines.push([
      "failing files changed by this session",
      describeFailingFiles(incident.failingFiles),
    ]);
  if (incident.investigationError)
    lines.push(["automated diagnosis failed", incident.investigationError]);
  return lines;
}

const capitalized = (label: string) =>
  `${label[0]!.toUpperCase()}${label.slice(1)}`;

export function writeIncidentSummary(incident: Incident): void {
  process.stderr.write(`\nHandoff incomplete — ${incident.id}\n`);
  process.stderr.write(`Cause: ${incident.diagnosis}\n`);
  process.stderr.write(`Fix: ${incident.proposedFix}\n`);
  // Right after Fix, so a reader of the summary can tell an instruction (systemic) fix from a code or environment one.
  process.stderr.write(`Fix scope: ${incident.fixScope}\n`);
  for (const [label, value] of incidentEvidence(incident))
    process.stderr.write(`${capitalized(label)}: ${value}\n`);
  process.stderr.write(
    incident.status === "validation_pending"
      ? "Next: inspect the preserved evidence and resume this session when retrying is safe.\n"
      : "Next: follow the preserved recovery guidance for this session.\n",
  );
}

export async function incidentCommand(id: string): Promise<void> {
  if (!/^CH-\d{8}-[0-9A-F]{6}$/.test(id))
    throw new Error(`Invalid incident ticket: ${id}`);
  let incident: Incident;
  try {
    incident = JSON.parse(
      await readFile(join(runtimePaths().incidents, `${id}.json`), "utf8"),
    ) as Incident;
  } catch {
    throw new Error(`Unknown incident ticket: ${id}`);
  }
  process.stdout.write(
    `${incident.id} — ${incident.category} (${incident.confidence} confidence)\n`,
  );
  process.stdout.write(`Session: ${incident.sessionId}\n`);
  process.stdout.write(`Diagnosis: ${incident.diagnosis}\n`);
  process.stdout.write(`Proposed fix: ${incident.proposedFix}\n`);
  process.stdout.write(`Fix scope: ${incident.fixScope}\n`);
  process.stdout.write(`Investigation: ${incident.investigationSource}\n`);
  if (incident.investigationError)
    process.stdout.write(
      `Investigation fallback: ${incident.investigationError}\n`,
    );
  process.stdout.write(`Fingerprint: ${incident.fingerprint}\n`);
  process.stdout.write(`Recorded error: ${incident.error}\n`);
  const failure = incident.evidence.validationFailure;
  for (const [label, value] of failure
    ? validationFailureEvidence(failure)
    : [])
    process.stdout.write(`${capitalized(label)}: ${value}\n`);
  if (incident.failingFiles)
    process.stdout.write(
      `Failing files changed by this session: ${describeFailingFiles(incident.failingFiles)}\n`,
    );
}
