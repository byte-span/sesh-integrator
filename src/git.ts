import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { run, runChecked } from "./process.js";
import type {
  GitCommandObservation,
  GitObservation,
  GitPathObservation,
} from "./types.js";

export interface GitContext {
  worktreePath: string;
  gitCommonDir: string;
  branch: string | null;
  head: string;
  linkedWorktree: boolean;
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  /** Set when Git marks the worktree locked: the lock reason, or "". */
  locked?: string;
}

/**
 * An absolute path Git printed, in this platform's form: Git for Windows
 * prints C:/x/y, while Node and recorded sessions use C:\x\y.
 */
export function gitPath(path: string): string {
  return process.platform === "win32" ? resolve(path) : path;
}

export async function git(args: string[], cwd: string): Promise<string> {
  return await runChecked("git", args, cwd);
}

export async function inspectGit(cwd: string): Promise<GitContext> {
  const worktreePath = await realpath(
    await git(["rev-parse", "--show-toplevel"], cwd),
  );
  const [rawGitDir, rawCommonDir, branchResult, head] = await Promise.all([
    git(["rev-parse", "--git-dir"], worktreePath),
    git(["rev-parse", "--git-common-dir"], worktreePath),
    run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: worktreePath,
    }),
    git(["rev-parse", "HEAD"], worktreePath),
  ]);
  const gitCommonDir = await realpath(
    isAbsolute(rawCommonDir)
      ? rawCommonDir
      : resolve(worktreePath, rawCommonDir),
  );
  const gitDir = await realpath(
    isAbsolute(rawGitDir) ? rawGitDir : resolve(worktreePath, rawGitDir),
  );
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : null;
  return {
    worktreePath,
    gitCommonDir,
    branch,
    head,
    linkedWorktree: gitDir !== gitCommonDir,
  };
}

export async function isClean(cwd: string): Promise<boolean> {
  return (
    (await git(
      ["status", "--porcelain=v1", "--untracked-files=normal"],
      cwd,
    )) === ""
  );
}

/**
 * `isClean` for a checked-out target worktree, except that untracked paths
 * under `.claude/worktrees/` (Claude Code desktop worktrees, local harness
 * state) do not count. Tracked changes there and every other untracked path
 * still make it dirty. `cwd` must be the worktree's top level.
 */
export async function isTargetClean(cwd: string): Promise<boolean> {
  const status = await git(
    ["status", "--porcelain=v1", "--untracked-files=normal"],
    cwd,
  );
  if (status === "") return true;
  // Git collapses a wholly untracked `.claude/` into one entry, so look
  // inside only when every entry is untracked and under `.claude/`.
  if (!status.split("\n").every((line) => line.startsWith("?? .claude/")))
    return false;
  const untracked = await git(
    [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--exclude=/.claude/worktrees/",
      "--directory",
      "--no-empty-directory",
    ],
    cwd,
  );
  return untracked === "";
}

export async function observeGitState(cwd: string): Promise<GitObservation> {
  const [head, status, worktreeDiff, stagedDiff, index] = await Promise.all([
    git(["rev-parse", "HEAD"], cwd),
    observeGitCommand(
      [
        "-c",
        "status.renames=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ],
      cwd,
    ),
    observeGitCommand(
      ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"],
      cwd,
    ),
    observeGitCommand(
      [
        "diff",
        "--cached",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "-z",
        "HEAD",
        "--",
      ],
      cwd,
    ),
    observeGitCommand(["ls-files", "--stage", "-z"], cwd),
  ]);

  const statuses = parseStatus(status.stdout);
  const worktreeRaw = parseRawDiff(worktreeDiff.stdout);
  const indexRaw = parseRawDiff(stagedDiff.stdout);
  const indexEntries = parseIndex(index.stdout);
  const scopedErrors = [status, worktreeDiff, stagedDiff, index].flatMap(
    (command) => parsePathErrors(command.stderr),
  );
  const paths = new Set([
    ...statuses.keys(),
    ...worktreeRaw.keys(),
    ...indexRaw.keys(),
  ]);
  const hashPaths = [...paths].filter((path) => {
    const statusCode = statuses.get(path) ?? null;
    const deleted =
      statusCode?.includes("D") || worktreeRaw.get(path)?.endsWith(" D");
    return (statusCode || worktreeRaw.has(path)) && !deleted;
  });
  const batchHashes = await hashPathsInBatch(hashPaths, cwd);
  const observations: GitPathObservation[] = [];
  for (const path of [...paths].sort()) {
    const errors = scopedErrors
      .filter(
        (error) =>
          error.path === path ||
          path.startsWith(`${error.path.replace(/\/$/, "")}/`),
      )
      .map((error) => error.message);
    let accessible = errors.length === 0;
    let contentHash: string | null = null;
    const statusCode = statuses.get(path) ?? null;
    const deleted =
      statusCode?.includes("D") || worktreeRaw.get(path)?.endsWith(" D");
    if (accessible && (statusCode || worktreeRaw.has(path)) && !deleted) {
      const hash = batchHashes.get(path);
      if (hash?.code === 0) contentHash = hash.stdout.trim() || null;
      else {
        accessible = false;
        errors.push(
          (hash?.stderr || hash?.stdout || "").trim() ||
            "git hash-object failed",
        );
      }
    }
    observations.push({
      path,
      tracked: indexEntries.has(path),
      accessible,
      status: statusCode,
      worktreeRaw: worktreeRaw.get(path) ?? null,
      indexRaw: indexRaw.get(path) ?? null,
      indexEntry: indexEntries.get(path) ?? null,
      contentHash,
      errors,
    });
  }
  const scopedLines = new Set(
    scopedErrors
      .filter((error) =>
        observations.some(
          (path) =>
            path.path === error.path ||
            path.path.startsWith(`${error.path.replace(/\/$/, "")}/`),
        ),
      )
      .map((error) => error.message),
  );
  const unscopedErrors = [status, worktreeDiff, stagedDiff, index]
    .flatMap((command) => command.stderr.split("\n"))
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !scopedLines.has(line));
  for (const command of [status, worktreeDiff, stagedDiff, index]) {
    if (command.code !== 0 && parsePathErrors(command.stderr).length === 0) {
      unscopedErrors.push(
        `git ${command.args.join(" ")} exited with status ${command.code}`,
      );
    }
  }
  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    head,
    commands: { status, worktreeDiff, stagedDiff, index },
    paths: observations,
    unscopedErrors: [...new Set(unscopedErrors)],
  };
}

async function hashPathsInBatch(
  paths: string[],
  cwd: string,
): Promise<Map<string, { code: number; stdout: string; stderr: string }>> {
  const result = new Map<
    string,
    { code: number; stdout: string; stderr: string }
  >();
  if (paths.length === 0) return result;
  const ordinary = paths.filter((path) => !path.includes("\n"));
  const unusual = paths.filter((path) => path.includes("\n"));
  if (ordinary.length > 0) {
    const batch = await run("git", ["hash-object", "--stdin-paths"], {
      cwd,
      input: `${ordinary.join("\n")}\n`,
    });
    const hashes = batch.stdout.split("\n").filter(Boolean);
    if (batch.code === 0 && hashes.length === ordinary.length) {
      ordinary.forEach((path, index) => {
        result.set(path, { code: 0, stdout: hashes[index]!, stderr: "" });
      });
    } else {
      unusual.push(...ordinary);
    }
  }
  await Promise.all(
    unusual.map(async (path) => {
      result.set(path, await run("git", ["hash-object", "--", path], { cwd }));
    }),
  );
  return result;
}

async function observeGitCommand(
  args: string[],
  cwd: string,
): Promise<GitCommandObservation> {
  return { args, ...(await run("git", args, { cwd })) };
}

function parseStatus(output: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const record of output.split("\0").filter(Boolean)) {
    if (record.length < 4) continue;
    result.set(record.slice(3), record.slice(0, 2));
  }
  return result;
}

function parseRawDiff(output: string): Map<string, string> {
  const result = new Map<string, string>();
  const records = output.split("\0").filter(Boolean);
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const tab = record.indexOf("\t");
    if (tab >= 0) {
      result.set(record.slice(tab + 1), record.slice(0, tab));
      continue;
    }
    if (!record.startsWith(":")) continue;
    const path = records[index + 1];
    if (!path) continue;
    result.set(path, record);
    index += 1;
  }
  return result;
}

function parseIndex(output: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const record of output.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    result.set(record.slice(tab + 1), record.slice(0, tab));
  }
  return result;
}

function parsePathErrors(stderr: string): { path: string; message: string }[] {
  const result: { path: string; message: string }[] = [];
  for (const rawLine of stderr.split("\n")) {
    const line = rawLine.trim();
    if (
      !/(Operation not permitted|Permission denied|could not open|unable to access)/i.test(
        line,
      )
    ) {
      continue;
    }
    const quoted = line.match(/["']([^"']+)["']/)?.[1];
    const plain = line.match(
      /^(?:error:\s*)?(.+?):\s*(?:Operation not permitted|Permission denied)$/i,
    )?.[1];
    const path = (quoted ?? plain)?.replace(/^\.\//, "");
    if (path) result.push({ path, message: line });
  }
  return result;
}

export async function refCommit(
  cwd: string,
  ref: string,
): Promise<string | null> {
  const result = await run(
    "git",
    ["rev-parse", "--verify", `${ref}^{commit}`],
    { cwd },
  );
  return result.code === 0 ? result.stdout.trim() : null;
}

let remoteTipFetches = 0;

export type RemoteBranchTip =
  { ok: true; commit: string } | { ok: false; detail: string };

/**
 * How {@link fetchRemoteBranchTip} read a tip, for errors that report it, so
 * a refusal shows the tip came from the remote branch itself (BYT-380).
 */
export function remoteTipSource(remote: string, branch: string): string {
  return `The ${remote}/${branch} tip was read from ${remote} refs/heads/${branch} through a private fetch ref, not FETCH_HEAD.`;
}

/**
 * Fetches one remote branch into a private, per-call ref and returns its tip.
 * It neither writes nor reads FETCH_HEAD: any other fetch in the same
 * repository (another tool, another process) can overwrite that file between
 * a fetch and its read, which once made main's tip pass for dev's (BYT-380).
 */
export async function fetchRemoteBranchTip(
  cwd: string,
  remote: string,
  branch: string,
): Promise<RemoteBranchTip> {
  return await fetchRemoteRefTip(cwd, remote, `refs/heads/${branch}`);
}

/** {@link fetchRemoteBranchTip} for any full remote ref name. */
export async function fetchRemoteRefTip(
  cwd: string,
  remote: string,
  remoteRef: string,
): Promise<RemoteBranchTip> {
  remoteTipFetches += 1;
  const ref = `refs/sesh-integrator/fetched/${process.pid}-${Date.now()}-${remoteTipFetches}`;
  try {
    const fetched = await run(
      "git",
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        remote,
        `+${remoteRef}:${ref}`,
      ],
      { cwd },
    );
    if (fetched.code !== 0)
      return {
        ok: false,
        detail: (fetched.stderr || fetched.stdout).trim(),
      };
    const commit = await refCommit(cwd, ref);
    return commit
      ? { ok: true, commit }
      : { ok: false, detail: `the fetched ref ${ref} did not resolve` };
  } finally {
    await run("git", ["update-ref", "-d", ref], { cwd });
  }
}

export async function detectDefaultBranch(cwd: string): Promise<string> {
  const remote = await run(
    "git",
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    { cwd },
  );
  if (remote.code === 0) return remote.stdout.trim().replace(/^origin\//, "");
  for (const name of ["main", "master"]) {
    if (await refCommit(cwd, `refs/heads/${name}`)) return name;
  }
  const current = await inspectGit(cwd);
  if (current.branch) return current.branch;
  throw new Error("Could not determine the repository default branch");
}

export async function listWorktrees(cwd: string): Promise<GitWorktree[]> {
  const output = await git(["worktree", "list", "--porcelain"], cwd);
  const result: GitWorktree[] = [];
  let current: GitWorktree | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) result.push(current);
      current = { path: gitPath(line.slice(9)), head: null, branch: null };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice(7);
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = line.slice(7);
    } else if (!line && current) {
      result.push(current);
      current = undefined;
    }
  }
  if (current) result.push(current);
  return result;
}

export async function unmergedFiles(cwd: string): Promise<string[]> {
  const output = await git(["diff", "--name-only", "--diff-filter=U"], cwd);
  return output ? output.split("\n").filter(Boolean) : [];
}

export async function hasMergeInProgress(cwd: string): Promise<boolean> {
  const result = await run("git", ["rev-parse", "--verify", "MERGE_HEAD"], {
    cwd,
  });
  return result.code === 0;
}

/**
 * Every file in `commit`, or tracked in the worktree at `cwd` without one.
 * Undefined when Git cannot list them.
 */
export async function repositoryFiles(
  cwd: string,
  commit?: string,
): Promise<string[] | undefined> {
  const args = commit
    ? ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit]
    : ["ls-files", "-z"];
  const result = await run("git", args, { cwd });
  return result.code === 0
    ? result.stdout.split("\0").filter(Boolean)
    : undefined;
}

export async function changedPaths(
  cwd: string,
  from: string,
  to?: string,
): Promise<string[]> {
  const args = [
    "diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=ACDMRTUXB",
    from,
  ];
  if (to) args.push(to);
  const tracked = await git(args, cwd);
  const paths = tracked ? tracked.split("\n").filter(Boolean) : [];
  if (!to) {
    const untracked = await git(
      ["ls-files", "--others", "--exclude-standard"],
      cwd,
    );
    if (untracked) paths.push(...untracked.split("\n").filter(Boolean));
  }
  return [...new Set(paths)].sort();
}
