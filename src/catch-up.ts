import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { requireCapabilities } from "./capabilities.js";
import { CodedError, syncRemote } from "./delivery-policy.js";
import {
  changedPaths,
  git,
  hasMergeInProgress,
  refCommit,
  unmergedFiles,
} from "./git.js";
import { resolveSourceSession, withGpgProgram } from "./handoff.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { readConfig, writeSession } from "./runtime.js";
import { sessionBase } from "./session-base.js";
import { preflightCommitSigning } from "./signing.js";
import { syncTargetBranch, type TargetSync } from "./sync-target.js";
import type { RepositoryConfig, Session, TargetCatchUp } from "./types.js";

/**
 * BYT-277: `seshx catch-up` keeps a running session close to its target.
 *
 * - `--check` reports whether the target moved past the session's base, which
 *   new commits arrived, which files they change and which of those the
 *   session changed too (`overlap`). It changes nothing but the optional
 *   `--sync-target` fast-forward of the local target.
 * - Without a mode it merges the target tip into the session's source branch.
 *   The source worktree must have no uncommitted tracked changes. On conflicts
 *   the merge stays in the source worktree for the agent to resolve; stage the
 *   result and run `--continue` to commit it, or `--abort` to drop it.
 *
 * Which moment to merge (now on overlap, else before final validation) is the
 * caller's choice; final validation always runs in full on the merged code.
 */

export const CATCH_UP_SCHEMA = "sesh-integrator/catch-up@1";
const MAX_LISTED_COMMITS = 50;

export type CatchUpMode = "check" | "merge" | "continue" | "abort";

export interface CatchUpOptions {
  mode: CatchUpMode;
  sessionId?: string;
  syncTarget: boolean;
}

export interface CatchUpReport {
  targetBranch: string;
  /** Commit the session's own changes are measured from. */
  base: string;
  head: string;
  /** Local target tip; null when the branch does not exist. */
  targetCommit: string | null;
  moved: boolean;
  commitCount: number;
  commits: { sha: string; subject: string }[];
  /** Files the new target commits change. */
  targetFiles: string[];
  /** Files the session changed since its base, including uncommitted work. */
  sessionFiles: string[];
  overlap: string[];
  recommendation: "none" | "merge-now" | "merge-before-validation";
}

export type CatchUpResult =
  "checked" | "up-to-date" | "merged" | "conflicted" | "continued" | "aborted";

export interface CatchUpDocument extends CatchUpReport {
  schema: typeof CATCH_UP_SCHEMA;
  session: string;
  result: CatchUpResult;
  sync: TargetSync | null;
  mergeCommit: string | null;
  conflictedFiles: string[];
  pending: TargetCatchUp | null;
  catchUps: TargetCatchUp[];
}

export const CATCH_UP_USAGE =
  "Usage: seshx catch-up [--check | --continue | --abort] [--sync-target] [--session <id>] [--json]";

export function parseCatchUpOptions(args: string[]): CatchUpOptions {
  let mode: CatchUpMode = "merge";
  let modes = 0;
  let sessionId: string | undefined;
  let syncTarget = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (
      argument === "--check" ||
      argument === "--continue" ||
      argument === "--abort"
    ) {
      mode = argument.slice(2) as CatchUpMode;
      modes += 1;
    } else if (argument === "--sync-target") syncTarget = true;
    else if (argument === "--session") {
      const value = args[index + 1];
      if (!value || !/^[a-zA-Z0-9_-]+$/.test(value))
        throw new CodedError("usage", "Invalid session ID");
      sessionId = value;
      index += 1;
    } else
      throw new CodedError(
        "usage",
        `Unknown catch-up option: ${argument}\n${CATCH_UP_USAGE}`,
      );
  }
  if (modes > 1) throw new CodedError("usage", CATCH_UP_USAGE);
  if (syncTarget && (mode === "continue" || mode === "abort"))
    throw new CodedError(
      "usage",
      `--sync-target works with --check or a merge only\n${CATCH_UP_USAGE}`,
    );
  return { mode, syncTarget, ...(sessionId ? { sessionId } : {}) };
}

function lines(output: string): string[] {
  return output ? output.split("\n").filter(Boolean) : [];
}

/** What moved on the target since the session's base, and where it meets the session's work. */
export async function inspectCatchUp(
  session: Session,
  repository: RepositoryConfig,
  worktree: string,
): Promise<CatchUpReport> {
  const branch = targetBranch(repository);
  const base = sessionBase(session);
  const head = await git(["rev-parse", "HEAD"], worktree);
  const targetCommit = await refCommit(worktree, `refs/heads/${branch}`);
  const sessionFiles = [...new Set(await changedPaths(worktree, base))].sort();
  const empty = {
    targetBranch: branch,
    base,
    head,
    targetCommit,
    moved: false,
    commitCount: 0,
    commits: [],
    targetFiles: [],
    sessionFiles,
    overlap: [],
    recommendation: "none" as const,
  };
  if (!targetCommit) return empty;
  const commitCount = Number(
    await git(["rev-list", "--count", targetCommit, `^${head}`], worktree),
  );
  if (!commitCount) return empty;
  const commits = lines(
    await git(
      [
        "log",
        `--max-count=${MAX_LISTED_COMMITS}`,
        "--format=%H%x09%s",
        targetCommit,
        `^${head}`,
      ],
      worktree,
    ),
  ).map((line) => {
    const [sha, ...subject] = line.split("\t");
    return { sha: sha!, subject: subject.join("\t") };
  });
  // Changes on the target since it last met the session's history.
  const targetFiles = lines(
    await git(
      ["diff", "--no-renames", "--name-only", `${head}...${targetCommit}`],
      worktree,
    ),
  ).sort();
  const touched = new Set(targetFiles);
  const overlap = sessionFiles.filter((path) => touched.has(path));
  return {
    ...empty,
    moved: true,
    commitCount,
    commits,
    targetFiles,
    overlap,
    recommendation: overlap.length ? "merge-now" : "merge-before-validation",
  };
}

async function hasTrackedChanges(worktree: string): Promise<boolean> {
  return (
    (await git(
      ["status", "--porcelain=v1", "--untracked-files=no"],
      worktree,
    )) !== ""
  );
}

async function mergeHead(worktree: string): Promise<string | null> {
  const result = await run(
    "git",
    ["rev-parse", "--verify", "-q", "MERGE_HEAD"],
    {
      cwd: worktree,
    },
  );
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Files among `paths` that still hold conflict markers. */
async function withConflictMarkers(
  worktree: string,
  paths: string[],
): Promise<string[]> {
  const left: string[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = await readFile(join(worktree, path), "utf8");
    } catch {
      continue; // Resolved by deletion.
    }
    if (/^(<{7}|>{7})( |$)/m.test(text)) left.push(path);
  }
  return left;
}

export async function catchUpCommand(
  options: CatchUpOptions,
): Promise<CatchUpDocument> {
  const { source, repository, session } = await resolveSourceSession(
    ["active"],
    options.sessionId,
  );
  const worktree = source.worktreePath;
  if (source.branch !== session.branch)
    throw new Error(
      `Source branch changed since begin (expected ${session.branch}, found ${source.branch ?? "detached"})`,
    );
  if (options.mode !== "check") await requireCapabilities(worktree);

  let sync: TargetSync | null = null;
  if (options.syncTarget) {
    sync = await syncTargetBranch(
      repository,
      syncRemote(repository),
      session.id,
      (await readConfig()).lockWaitSeconds,
    );
    process.stdout.write(
      `Target sync: ${sync.branch} ${sync.result}${sync.remote ? ` from ${sync.remote}` : " (no remote configured)"}${sync.before !== sync.after ? ` (${sync.before ?? "absent"} -> ${sync.after})` : ""}\n`,
    );
  }

  const document = async (
    result: CatchUpResult,
    extra: {
      mergeCommit?: string;
      conflictedFiles?: string[];
      report?: CatchUpReport;
    } = {},
  ): Promise<CatchUpDocument> => ({
    schema: CATCH_UP_SCHEMA,
    session: session.id,
    result,
    sync,
    // A merge reports what triggered it: the target as it was before merging.
    ...(extra.report ?? (await inspectCatchUp(session, repository, worktree))),
    mergeCommit: extra.mergeCommit ?? null,
    conflictedFiles: extra.conflictedFiles ?? [],
    pending: session.pendingTargetCatchUp ?? null,
    catchUps: session.targetCatchUps ?? [],
  });

  if (options.mode === "continue")
    return continueCatchUp(session, repository, worktree, document);
  if (options.mode === "abort")
    return abortCatchUp(session, worktree, document);

  if (session.pendingTargetCatchUp) {
    if (options.mode === "check") {
      process.stdout.write(
        `Catch-up merge of ${session.pendingTargetCatchUp.targetCommit} is unfinished${session.pendingTargetCatchUp.conflictedFiles.length ? ` (conflicts in ${session.pendingTargetCatchUp.conflictedFiles.join(", ")})` : ""}.\n`,
      );
      return document("checked");
    }
    throw new Error(
      `Session ${session.id} already has an unfinished catch-up merge of ${session.pendingTargetCatchUp.targetCommit}; finish it with seshx catch-up --continue or drop it with seshx catch-up --abort`,
    );
  }
  const report = await inspectCatchUp(session, repository, worktree);
  if (options.mode === "check") {
    process.stdout.write(describeReport(report));
    return document("checked");
  }
  if (!report.moved) {
    process.stdout.write(
      `Up to date: ${report.targetBranch} has nothing the session lacks.\n`,
    );
    return document("up-to-date");
  }
  if (await hasMergeInProgress(worktree))
    throw new Error(
      `A merge is already in progress in ${worktree}; finish or abort it first`,
    );
  if (await hasTrackedChanges(worktree))
    throw new Error(
      `Source worktree ${worktree} has uncommitted changes; commit the session's work (seshx commit) before catching up with ${report.targetBranch}`,
    );
  await preflightCommitSigning(repository, worktree, "catch-up merge");

  const pending: TargetCatchUp = {
    targetBranch: report.targetBranch,
    targetCommit: report.targetCommit!,
    previousBase: report.base,
    commitCount: report.commitCount,
    overlap: report.overlap,
    conflictedFiles: [],
    startedAt: new Date().toISOString(),
  };
  // Recorded before the merge, so an interruption leaves a known merge to finish.
  session.pendingTargetCatchUp = pending;
  await writeSession(session);
  process.stdout.write(describeReport(report));
  const merged = await run(
    "git",
    withGpgProgram(repository.gpgProgram, [
      "merge",
      "--no-ff",
      "-m",
      `Merge ${report.targetBranch} (${report.targetCommit!.slice(0, 12)}) into ${session.branch}: target moved during the session`,
      report.targetCommit!,
    ]),
    { cwd: worktree },
  );
  if (merged.code === 0) {
    const commit = await git(["rev-parse", "HEAD"], worktree);
    await recordMerged(session, pending, commit);
    process.stdout.write(
      `Merged ${report.targetBranch} at ${report.targetCommit} into ${session.branch}: ${commit}\n`,
    );
    return document("merged", { mergeCommit: commit, report });
  }
  const conflicted = (await mergeHead(worktree))
    ? await unmergedFiles(worktree)
    : [];
  if (!conflicted.length) {
    if (await mergeHead(worktree))
      await run("git", ["merge", "--abort"], { cwd: worktree });
    delete session.pendingTargetCatchUp;
    await writeSession(session);
    throw new Error(
      `Could not merge ${report.targetBranch} into ${session.branch}; nothing was changed: ${(merged.stderr || merged.stdout).trim()}`,
    );
  }
  pending.conflictedFiles = conflicted;
  await writeSession(session);
  process.stdout.write(
    `Merge of ${report.targetBranch} stopped on conflicts in ${conflicted.join(", ")}. Resolve them in ${worktree}, stage the result, then run seshx catch-up --continue --session ${session.id}\n`,
  );
  return document("conflicted", { conflictedFiles: conflicted, report });
}

async function recordMerged(
  session: Session,
  pending: TargetCatchUp,
  commit: string,
): Promise<void> {
  (session.targetCatchUps ??= []).push({
    ...pending,
    mergeCommit: commit,
    mergedAt: new Date().toISOString(),
  });
  delete session.pendingTargetCatchUp;
  // Recorded validation and changed paths described the pre-merge code.
  delete session.changedPaths;
  await writeSession(session);
}

type DocumentBuilder = (
  result: CatchUpResult,
  extra?: {
    mergeCommit?: string;
    conflictedFiles?: string[];
    report?: CatchUpReport;
  },
) => Promise<CatchUpDocument>;

async function continueCatchUp(
  session: Session,
  repository: RepositoryConfig,
  worktree: string,
  document: DocumentBuilder,
): Promise<CatchUpDocument> {
  const pending = session.pendingTargetCatchUp;
  if (!pending)
    throw new Error(`Session ${session.id} has no unfinished catch-up merge`);
  const head = await mergeHead(worktree);
  if (!head) {
    // Someone finished the merge by hand: record it when HEAD contains it.
    const contained = await run(
      "git",
      ["merge-base", "--is-ancestor", pending.targetCommit, "HEAD"],
      { cwd: worktree },
    );
    if (contained.code !== 0)
      throw new Error(
        `The catch-up merge of ${pending.targetCommit} is no longer in progress in ${worktree}; run seshx catch-up --abort --session ${session.id} to clear it`,
      );
    const commit = await git(["rev-parse", "HEAD"], worktree);
    await recordMerged(session, pending, commit);
    return document("continued", {
      mergeCommit: commit,
      conflictedFiles: pending.conflictedFiles,
    });
  }
  if (head !== pending.targetCommit)
    throw new Error(
      `The merge in progress in ${worktree} is of ${head}, not the recorded catch-up target ${pending.targetCommit}`,
    );
  const unmerged = await unmergedFiles(worktree);
  if (unmerged.length)
    throw new Error(
      `Unresolved conflicts remain in ${unmerged.join(", ")}; resolve and stage them first`,
    );
  const markers = await withConflictMarkers(worktree, pending.conflictedFiles);
  if (markers.length)
    throw new Error(`Conflict markers remain in ${markers.join(", ")}`);
  const unstaged = await run("git", ["diff", "--quiet"], { cwd: worktree });
  if (unstaged.code !== 0)
    throw new Error(
      `Source worktree ${worktree} has unstaged changes; stage the resolution before seshx catch-up --continue`,
    );
  await preflightCommitSigning(repository, worktree, "catch-up merge");
  await git(
    withGpgProgram(repository.gpgProgram, ["commit", "--no-edit"]),
    worktree,
  );
  const commit = await git(["rev-parse", "HEAD"], worktree);
  await recordMerged(session, pending, commit);
  process.stdout.write(
    `Finished the catch-up merge of ${pending.targetBranch} at ${pending.targetCommit}: ${commit}\n`,
  );
  return document("continued", {
    mergeCommit: commit,
    conflictedFiles: pending.conflictedFiles,
  });
}

async function abortCatchUp(
  session: Session,
  worktree: string,
  document: DocumentBuilder,
): Promise<CatchUpDocument> {
  const pending = session.pendingTargetCatchUp;
  if (!pending)
    throw new Error(`Session ${session.id} has no unfinished catch-up merge`);
  const head = await mergeHead(worktree);
  if (head && head !== pending.targetCommit)
    throw new Error(
      `The merge in progress in ${worktree} is of ${head}, not the recorded catch-up target ${pending.targetCommit}; nothing was changed`,
    );
  if (head) await git(["merge", "--abort"], worktree);
  delete session.pendingTargetCatchUp;
  await writeSession(session);
  process.stdout.write(
    `Dropped the catch-up merge of ${pending.targetCommit}.\n`,
  );
  return document("aborted");
}

function describeReport(report: CatchUpReport): string {
  if (!report.moved)
    return `Target ${report.targetBranch} has not moved past the session's base ${report.base}.\n`;
  return (
    `Target ${report.targetBranch} moved: ${report.commitCount} new commit(s) up to ${report.targetCommit}.\n` +
    report.commits
      .slice(0, 10)
      .map((commit) => `  ${commit.sha.slice(0, 12)} ${commit.subject}\n`)
      .join("") +
    (report.overlap.length
      ? `They change files this session changed: ${report.overlap.join(", ")}. Merge now.\n`
      : "They change no file this session changed. Merge before final validation.\n")
  );
}
