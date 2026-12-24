import { join } from "node:path";
import { branchHolder, moveBranch } from "./branch-move.js";
import { requireCapabilities } from "./capabilities.js";
import {
  CodedError,
  deliveryPolicyPath,
  resolveSessionDelivery,
  syncRemote,
  withDelivery,
} from "./delivery-policy.js";
import { withCleanup } from "./file-lock.js";
import {
  fetchRemoteBranchTip,
  inspectGit,
  refCommit,
  remoteTipSource,
} from "./git.js";
import { findRepository } from "./handoff.js";
import {
  acquireRepoLock,
  readLockMetadata,
  releaseRepoLock,
  TICKET,
  type LockHandle,
} from "./lock.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { readConfig, readSessions, repoId, runtimePaths } from "./runtime.js";
import type { RepositoryConfig, Session } from "./types.js";
import { worktreePaths } from "./worktree-location.js";

/**
 * BYT-417: `seshx restore-target` puts a worker's local target branch that
 * diverged from its remote back on the remote tip, but only when nothing
 * would be lost: every local-only commit must already be on the remote (by
 * patch ID), reachable from a kept session branch or recovery ref, or be a
 * merge whose tree is exactly the clean merge of such parents (the unpushed
 * "Replay … on remote" merge older coordinators left behind). It writes a
 * backup branch first, moves the ref atomically against its old value, and
 * never resets, forces or deletes anything.
 */

export const RESTORE_TARGET_SCHEMA = "sesh-integrator/restore-target@1";

export const RESTORE_TARGET_USAGE =
  "Usage: seshx restore-target [--policy-file <path>] [--json]";

export type RestoreTargetOutcome =
  "restored" | "up-to-date" | "not-diverged" | "refused";

/** Where a local-only commit is kept, so restoring the target loses nothing. */
export type KeptBy =
  "remote" | "session-branch" | "recovery-ref" | "merge-of-kept";

export interface LocalOnlyCommit {
  commit: string;
  subject: string;
  /** null: kept nowhere, so the command refuses. */
  keptBy: KeptBy | null;
  /** The ref that keeps it (`session-branch`, `recovery-ref`). */
  ref: string | null;
  /** The session whose branch keeps it (`session-branch`). */
  session: string | null;
}

export interface AffectedSession {
  id: string;
  ticket: string | null;
  summary: string;
  status: string;
  /** The session's recorded commits that were on the target and are not on the restored one. */
  promotedCommit: string | null;
  integratedCommit: string | null;
}

export interface RestoreTargetDocument {
  schema: typeof RESTORE_TARGET_SCHEMA;
  outcome: RestoreTargetOutcome;
  repositoryPath: string;
  branch: string;
  remote: string;
  before: string | null;
  after: string | null;
  backupRef: string | null;
  /** The worktree that had the target checked out and was moved with it. */
  checkout: string | null;
  localOnly: LocalOnlyCommit[];
  affectedSessions: AffectedSession[];
  message: string;
  error?: { code: string; message: string };
}

/** A refusal; `document` is printed by `--json` and nothing was changed. */
export class RestoreTargetRefused extends CodedError {
  constructor(
    code: string,
    message: string,
    readonly document: RestoreTargetDocument,
  ) {
    super(code, message);
  }
}

export function parseRestoreTargetOptions(args: string[]): {
  policyFile?: string;
} {
  let policyFile: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (
      argument === "--policy-file" &&
      value &&
      !value.startsWith("--") &&
      !policyFile
    ) {
      policyFile = value;
      index += 1;
    } else throw new CodedError("usage", RESTORE_TARGET_USAGE);
  }
  return policyFile ? { policyFile } : {};
}

export async function restoreTargetCommand(
  options: { policyFile?: string },
  json: boolean,
): Promise<RestoreTargetDocument> {
  const config = await readConfig();
  const registered = findRepository(
    config,
    (await inspectGit(process.cwd())).gitCommonDir,
  );
  await requireCapabilities(registered.path);
  const policyPath = deliveryPolicyPath(
    options.policyFile,
    config,
    runtimePaths().config,
  );
  const repository = withDelivery(
    registered,
    policyPath
      ? await resolveSessionDelivery(policyPath, registered)
      : undefined,
  );
  const branch = targetBranch(repository);
  const remote = syncRemote(repository);
  const blank: RestoreTargetDocument = {
    schema: RESTORE_TARGET_SCHEMA,
    outcome: "refused",
    repositoryPath: repository.path,
    branch,
    remote,
    before: null,
    after: null,
    backupRef: null,
    checkout: null,
    localOnly: [],
    affectedSessions: [],
    message: "",
  };
  const repositoryId = repoId(repository.gitCommonDir);
  let lock: LockHandle;
  try {
    lock = await acquireRepoLock(
      repositoryId,
      `restore-target-${process.pid}`,
      0,
      join((await worktreePaths(repository.path)).worktrees, repositoryId),
      true,
      `restore ${branch}`,
    );
  } catch (error) {
    const owner = await readLockMetadata(
      join(runtimePaths().locks, `${repositoryId}.lock`),
    );
    throw refusal(
      blank,
      "lock_held",
      `The repository lock is held by ${owner ? `${owner.sessionId} (pid ${owner.pid} on ${owner.hostname}, since ${owner.acquiredAt})` : "an unknown owner"}, so ${branch} was not restored and nothing was changed. Retry once that session's integration finishes. ${error instanceof Error ? error.message : ""}`.trim(),
    );
  }
  const document = await withCleanup(
    () => restoreLocked(repository, branch, remote, blank),
    () => releaseRepoLock(lock),
  );
  if (!json) printDocument(document);
  return document;
}

async function restoreLocked(
  repository: RepositoryConfig,
  branch: string,
  remote: string,
  blank: RestoreTargetDocument,
): Promise<RestoreTargetDocument> {
  const cwd = repository.path;
  const ref = `refs/heads/${branch}`;
  const before = await refCommit(cwd, ref);
  const base = { ...blank, before, after: before };
  if (!before)
    throw refusal(
      base,
      "target_missing",
      `Local ${branch} does not exist, so there is nothing to restore; begin --sync-target creates it from ${remote}/${branch}.`,
    );
  const configured = await run(
    "git",
    ["config", "--get-all", `remote.${remote}.url`],
    { cwd },
  );
  if (configured.code !== 0 || !configured.stdout.trim())
    throw refusal(
      base,
      "fetch_failed",
      `Remote ${remote} is not configured, so ${branch} was not restored.`,
    );
  const fetched = await fetchRemoteBranchTip(cwd, remote, branch);
  if (!fetched.ok)
    throw refusal(
      base,
      "fetch_failed",
      `Could not fetch ${remote}/${branch}, so ${branch} was not restored: ${fetched.detail}`,
    );
  const tip = fetched.commit;
  if (before === tip)
    return {
      ...base,
      outcome: "up-to-date",
      message: `Local ${branch} already equals ${remote}/${branch} at ${tip}; nothing was changed.`,
    };
  if (await isAncestor(cwd, before, tip))
    return {
      ...base,
      outcome: "not-diverged",
      message: `Local ${branch} at ${before} is behind ${remote}/${branch} at ${tip}, not diverged; begin --sync-target fast-forwards it. Nothing was changed.`,
    };
  if (await isAncestor(cwd, tip, before))
    return {
      ...base,
      outcome: "not-diverged",
      message: `Local ${branch} at ${before} is ahead of ${remote}/${branch} at ${tip}, not diverged; it was left unchanged.`,
    };

  const sessions = (await readSessions(true)).filter(
    (session) =>
      session.repositoryId === repoId(repository.gitCommonDir) &&
      (session.targetBranch ?? branch) === branch,
  );
  const localOnly = await classifyLocalOnly(repository, sessions, tip, before);
  const onlyLocal = new Set(localOnly.map((item) => item.commit));
  const affectedSessions: AffectedSession[] = [];
  for (const session of sessions) {
    const promoted =
      session.promotedCommit && onlyLocal.has(session.promotedCommit)
        ? session.promotedCommit
        : null;
    const integrated =
      session.integratedCommit && onlyLocal.has(session.integratedCommit)
        ? session.integratedCommit
        : null;
    if (promoted || integrated)
      affectedSessions.push({
        id: session.id,
        ticket: TICKET.exec(session.taskSummary ?? "")?.[1] ?? null,
        summary: session.taskSummary ?? "",
        status: session.status,
        promotedCommit: promoted,
        integratedCommit: integrated,
      });
  }
  const assessed = { ...base, localOnly, affectedSessions };
  const unkept = localOnly.filter((item) => !item.keptBy);
  if (unkept.length)
    throw refusal(
      assessed,
      "commits_not_kept",
      `Local ${branch} has ${unkept.length} commit(s) that are neither on ${remote}/${branch} nor kept by a session branch or recovery ref (${unkept.map((item) => `${item.commit.slice(0, 12)} ${item.subject}`).join("; ")}), so it was not restored and nothing was changed. Deliver or keep those commits on a branch first, then retry.`,
    );
  const holder = await branchHolder(cwd, branch, before);
  if ("blocked" in holder)
    throw refusal(
      assessed,
      "target_dirty",
      `${holder.blocked}, so it was not restored and nothing was changed. Commit or clean that checkout without discarding work, then retry.`,
    );

  const backupRef = await writeBackup(cwd, branch, before);
  const moved = await moveBranch(cwd, branch, before, tip);
  if ("blocked" in moved)
    throw refusal(
      { ...assessed, backupRef },
      "target_moved",
      `${moved.blocked}; ${branch} was left at its current commit and its old tip is kept as ${backupRef}.`,
    );
  const keptNote = affectedSessions.length
    ? ` Sessions whose work is no longer on ${branch} and must be delivered again: ${affectedSessions.map((item) => (item.ticket ? `${item.id} (${item.ticket})` : item.id)).join(", ")}.`
    : "";
  return {
    ...assessed,
    outcome: "restored",
    after: tip,
    backupRef,
    checkout: moved.checkout,
    message: `Restored ${branch} from ${before} to ${remote}/${branch} at ${tip}; the old tip is kept as ${backupRef} and each of its ${localOnly.length} local-only commit(s) is kept.${keptNote} ${remoteTipSource(remote, branch)}`,
  };
}

/**
 * Every commit on `local` that `remote` lacks, oldest first, with where it is
 * kept. Merges qualify as `merge-of-kept` only when both parents are kept or
 * on the remote and the merge records nothing beyond their clean merge.
 */
async function classifyLocalOnly(
  repository: RepositoryConfig,
  sessions: Session[],
  remote: string,
  local: string,
): Promise<LocalOnlyCommit[]> {
  const cwd = repository.path;
  const log = await run(
    "git",
    [
      "log",
      "--topo-order",
      "--reverse",
      "--format=%H%x1f%P%x1f%T%x1f%s",
      `${remote}..${local}`,
    ],
    { cwd },
  );
  if (log.code !== 0)
    throw new Error(
      `Could not list the commits of ${local} missing from ${remote}: ${(log.stderr || log.stdout).trim()}`,
    );
  const cherry = await run("git", ["cherry", remote, local], { cwd });
  const onRemote = new Set(
    cherry.code === 0
      ? cherry.stdout
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .map((line) => line.slice(2).trim())
      : [],
  );
  const target = `refs/heads/${targetBranch(repository)}`;
  const staging = `refs/heads/${repository.integrationBranch}`;
  const sessionBranches = new Map<string, string>();
  for (const session of sessions) {
    const ref = `refs/heads/${session.branch}`;
    if (session.branch && ref !== target && ref !== staging)
      sessionBranches.set(ref, session.id);
  }
  const result: LocalOnlyCommit[] = [];
  const kept = new Map<string, boolean>();
  for (const line of log.stdout.split("\n").filter(Boolean)) {
    const [commit = "", parents = "", tree = "", subject = ""] =
      line.split("\x1f");
    const entry: LocalOnlyCommit = {
      commit,
      subject,
      keptBy: null,
      ref: null,
      session: null,
    };
    if (onRemote.has(commit)) entry.keptBy = "remote";
    else {
      const refs = await containingRefs(cwd, commit);
      const sessionRef = refs.find((ref) => sessionBranches.has(ref));
      const recoveryRef = refs.find(
        (ref) =>
          ref.startsWith("refs/codex-handoff/") ||
          (ref.startsWith("refs/sesh-integrator/") &&
            !ref.startsWith("refs/sesh-integrator/fetched/")),
      );
      if (sessionRef) {
        entry.keptBy = "session-branch";
        entry.ref = sessionRef;
        entry.session = sessionBranches.get(sessionRef)!;
      } else if (recoveryRef) {
        entry.keptBy = "recovery-ref";
        entry.ref = recoveryRef;
      } else {
        const parentList = parents.split(" ").filter(Boolean);
        if (
          parentList.length === 2 &&
          parentList.every((parent) => kept.get(parent) ?? true) &&
          (await cleanMergeTree(cwd, parentList[0]!, parentList[1]!)) === tree
        )
          entry.keptBy = "merge-of-kept";
      }
    }
    // Parents outside this list are on the remote; `kept` covers the rest.
    kept.set(commit, entry.keptBy !== null);
    result.push(entry);
  }
  return result;
}

async function containingRefs(cwd: string, commit: string): Promise<string[]> {
  const result = await run(
    "git",
    [
      "for-each-ref",
      "--contains",
      commit,
      "--format=%(refname)",
      "refs/heads/",
      "refs/codex-handoff/",
      "refs/sesh-integrator/",
    ],
    { cwd },
  );
  return result.code === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}

/** The tree of a clean merge of two commits, or null when it conflicts. */
async function cleanMergeTree(
  cwd: string,
  first: string,
  second: string,
): Promise<string | null> {
  const merged = await run(
    "git",
    ["merge-tree", "--write-tree", "--no-messages", first, second],
    { cwd },
  );
  return merged.code === 0
    ? (merged.stdout.split("\n")[0]?.trim() ?? null)
    : null;
}

/** Creates `backup/<branch>-<short-sha>` at `commit`, never overwriting a different one. */
async function writeBackup(
  cwd: string,
  branch: string,
  commit: string,
): Promise<string> {
  const stem = `refs/heads/backup/${branch}-${commit.slice(0, 12)}`;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const ref = attempt === 1 ? stem : `${stem}-${attempt}`;
    const existing = await refCommit(cwd, ref);
    if (existing === commit) return ref;
    if (existing) continue;
    const created = await run("git", ["update-ref", ref, commit, ""], { cwd });
    if (created.code === 0) return ref;
    throw new Error(
      `Could not write the backup branch ${ref} for ${commit}, so ${branch} was not restored: ${(created.stderr || created.stdout).trim()}`,
    );
  }
  throw new Error(
    `Could not choose a free backup branch name under ${stem}, so ${branch} was not restored`,
  );
}

async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await run(
    "git",
    ["merge-base", "--is-ancestor", ancestor, descendant],
    { cwd },
  );
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(
    `Could not compare ${ancestor} with ${descendant}: ${(result.stderr || result.stdout).trim()}`,
  );
}

function refusal(
  document: RestoreTargetDocument,
  code: string,
  message: string,
): RestoreTargetRefused {
  return new RestoreTargetRefused(code, message, {
    ...document,
    outcome: "refused",
    after: document.before,
    message,
    error: { code, message },
  });
}

function printDocument(document: RestoreTargetDocument): void {
  process.stdout.write(`${document.message}\n`);
  for (const item of document.localOnly)
    process.stdout.write(
      `  ${item.commit.slice(0, 12)} ${item.subject}: ${item.keptBy ? `kept by ${item.keptBy}${item.ref ? ` ${item.ref}` : ""}` : "NOT KEPT"}\n`,
    );
}
