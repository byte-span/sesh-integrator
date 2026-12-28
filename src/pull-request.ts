import { assertDeliversOnlyOwnWork } from "./delivery-scope.js";
import { fetchRemoteBranchTip, remoteTipSource } from "./git.js";
import { run } from "./process.js";
import { targetBranch } from "./promotion.js";
import { TargetTurn } from "./target-turn.js";
import type { RepositoryConfig, Session } from "./types.js";

export interface PullRequestPromotion {
  mode: "shared-target" | "session-branch";
  productionBranch: string;
  remote: string;
  reviewers: string[];
  assignees: string[];
}

export function pullRequestPromotion(
  repository: RepositoryConfig,
): PullRequestPromotion | undefined {
  if (!repository.promotion || repository.promotion.type === "none") {
    return undefined;
  }
  return {
    mode: repository.promotion.mode ?? "shared-target",
    productionBranch:
      repository.promotion.productionBranch ?? repository.defaultBranch,
    remote: repository.promotion.remote ?? "origin",
    reviewers:
      repository.promotion.reviewers ??
      repository.globalDefaultPromotion?.reviewers ??
      [],
    assignees:
      repository.promotion.assignees ??
      repository.globalDefaultPromotion?.assignees ??
      [],
  };
}

export interface SharedTargetRecovery {
  /** Replays the validated commit on the moved target and revalidates it. */
  replay: (remoteCommit: string) => Promise<void>;
  /** Longest total time to wait for other deliveries' turns. */
  turnWaitMs: number;
}

/**
 * Replays one run makes for a remote target that keeps moving. The limit is
 * per run, never per session, so a resume can always catch up (BYT-552).
 */
const MAX_REMOTE_REPLAYS = 3;

export async function promoteByPullRequest(
  repository: RepositoryConfig,
  session: Session,
  recovery: SharedTargetRecovery,
): Promise<string | undefined> {
  const promotion = pullRequestPromotion(repository);
  if (!promotion) return undefined;
  const head =
    promotion.mode === "session-branch"
      ? session.branch
      : targetBranch(repository);
  const headCommit =
    promotion.mode === "session-branch"
      ? session.readyCommit
      : // A validated replay is pushed before the local target moves to it.
        (session.remoteReplayCommit ?? session.promotedCommit);
  if (!headCommit) {
    throw new Error(
      `Pull-request promotion is missing the ${promotion.mode === "session-branch" ? "ready" : "promoted"} commit`,
    );
  }
  await validateBranch(repository.path, head, "pull-request head");
  await validateBranch(
    repository.path,
    promotion.productionBranch,
    "pull-request base",
  );
  if (head === promotion.productionBranch) {
    throw new Error(
      `Pull-request promotion requires different target and production branches; both resolve to ${head}`,
    );
  }

  await checked(
    "git",
    ["remote", "get-url", promotion.remote],
    repository.path,
    `Pull-request promotion remote ${promotion.remote} is not configured`,
  );
  await checked(
    "gh",
    ["auth", "status"],
    repository.path,
    "GitHub authentication is unavailable",
  );
  await checked(
    "git",
    [
      "ls-remote",
      "--exit-code",
      "--heads",
      promotion.remote,
      promotion.productionBranch,
    ],
    repository.path,
    `Could not find base branch ${promotion.productionBranch} on ${promotion.remote}`,
  );
  // The tip must exist locally before any history check uses it (BYT-384).
  const fetchedBase = await fetchRemoteBranchTip(
    repository.path,
    promotion.remote,
    promotion.productionBranch,
  );
  if (!fetchedBase.ok) {
    throw new Error(
      `Could not fetch base branch ${promotion.remote}/${promotion.productionBranch}: ${fetchedBase.detail}`,
    );
  }
  const remoteBase = fetchedBase.commit;
  if (remoteBase === headCommit) {
    process.stdout.write(
      `Pull request not required: ${promotion.productionBranch} already equals ${headCommit}.\n`,
    );
    return undefined;
  }

  const alreadySatisfied = await run(
    "git",
    ["merge-base", "--is-ancestor", headCommit, remoteBase],
    { cwd: repository.path },
  );
  if (alreadySatisfied.code === 0) {
    process.stdout.write(
      `Pull request not required: ${promotion.productionBranch} already contains ${headCommit}.\n`,
    );
    return undefined;
  }

  if (promotion.mode === "shared-target") {
    await pushSharedTarget({
      repository,
      session,
      remote: promotion.remote,
      branch: head,
      remoteBase,
      headCommit,
      recovery,
    });
  } else {
    const failure = await pushCommit(
      repository.path,
      promotion.remote,
      head,
      headCommit,
    );
    if (failure !== undefined)
      throw new Error(
        `Could not push ${head} to ${promotion.remote}${failure ? `: ${failure}` : ""}`,
      );
  }

  const existing = await checked(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "open",
      "--base",
      promotion.productionBranch,
      "--head",
      head,
      "--json",
      "url,body",
      "--limit",
      "1",
    ],
    repository.path,
    "Could not inspect existing pull requests",
  );
  const pullRequests = parsePullRequests(existing);
  const marker = `codex-handoff-session:${session.id}`;
  let url =
    promotion.mode === "session-branch"
      ? pullRequests.find((pullRequest) => pullRequest.body.includes(marker))
          ?.url
      : pullRequests[0]?.url;
  if (promotion.mode === "session-branch" && pullRequests.length > 0 && !url) {
    throw new Error(
      `Open pull request for ${head} does not belong to session ${session.id}; refusing to reuse or modify it`,
    );
  }
  if (!url) {
    const args = [
      "pr",
      "create",
      "--base",
      promotion.productionBranch,
      "--head",
      head,
      "--title",
      `Promote ${head} to ${promotion.productionBranch}`,
      "--body",
      `${marker}\n\nAutomated promotion after sesh-integrator session ${session.id}.\n\n${session.completionSummary ?? session.taskSummary}\n\nExternal rollout: ${session.rolloutDisposition ?? "unclassified"}${session.rolloutFollowUps?.length ? `\n\nRequired follow-up:\n${session.rolloutFollowUps.map((item) => `- ${item}`).join("\n")}` : ""}`,
    ];
    if (promotion.reviewers.length > 0) {
      args.push("--reviewer", promotion.reviewers.join(","));
    }
    if (promotion.assignees.length > 0) {
      args.push("--assignee", promotion.assignees.join(","));
    }
    url = (
      await checked(
        "gh",
        args,
        repository.path,
        "Could not create promotion pull request",
      )
    ).trim();
  } else {
    if (promotion.reviewers.length > 0) {
      await checked(
        "gh",
        ["pr", "edit", url, "--add-reviewer", promotion.reviewers.join(",")],
        repository.path,
        "Could not request promotion reviewers",
      );
    }
    if (promotion.assignees.length > 0) {
      await checked(
        "gh",
        ["pr", "edit", url, "--add-assignee", promotion.assignees.join(",")],
        repository.path,
        "Could not assign promotion pull request",
      );
    }
  }
  if (!url) throw new Error("GitHub did not return a pull request URL");
  return url;
}

/**
 * Pushes a validated commit to the shared target, replaying and revalidating
 * it when the target moved. After the first rejection this delivery takes the
 * target's turn, so competing deliveries wait for it instead of moving the
 * target during every validation (BYT-552).
 */
async function pushSharedTarget(input: {
  repository: RepositoryConfig;
  session: Session;
  remote: string;
  branch: string;
  remoteBase: string;
  headCommit: string;
  recovery: SharedTargetRecovery;
}): Promise<void> {
  const { repository, session, remote, branch, remoteBase, recovery } = input;
  let headCommit = input.headCommit;
  const turn = new TargetTurn({
    cwd: repository.path,
    remote,
    branch,
    sessionId: session.id,
    knownCommit: remoteBase,
    waitMs: recovery.turnWaitMs,
  });
  try {
    for (let replays = 0; ; replays += 1) {
      await assertDeliversOnlyOwnWork({
        cwd: repository.path,
        session,
        tip: headCommit,
        onTarget: [
          remoteBase,
          session.targetCommitBeforeIntegration,
          session.remoteRecoveryCommit,
          session.remoteRecoveryBaseline,
        ],
        action: `push to ${remote}/${branch}`,
      });
      await turn.waitForOthers();
      const rejection = await pushCommit(
        repository.path,
        remote,
        branch,
        headCommit,
      );
      if (rejection === undefined) return;
      const moved = () =>
        movedRemoteTarget(
          repository,
          session,
          remote,
          branch,
          headCommit,
          rejection,
        );
      if (!(await moved())) return;
      if (replays >= MAX_REMOTE_REPLAYS)
        throw new Error(
          `Remote ${remote}/${branch} kept moving after ${MAX_REMOTE_REPLAYS} validated recovery attempts; refusing further automatic retries in this run. The validated work is kept: run seshx resume to catch up with the newest ${remote}/${branch}, revalidate and push again${rejection ? `. Last push: ${rejection}` : ""}`,
        );
      await turn.claim();
      // Another delivery may have landed while this one waited for its turn.
      const latest = await moved();
      if (!latest) return;
      await turn.during(() => recovery.replay(latest));
      headCommit = session.remoteReplayCommit ?? session.promotedCommit!;
    }
  } finally {
    await turn.release();
  }
}

/**
 * The remote target's tip after a rejected push, or undefined when it already
 * contains `headCommit`. Throws when the rejection has another cause than the
 * target moving forward.
 */
async function movedRemoteTarget(
  repository: RepositoryConfig,
  session: Session,
  remote: string,
  branch: string,
  headCommit: string,
  rejection: string,
): Promise<string | undefined> {
  const fetched = await fetchRemoteBranchTip(repository.path, remote, branch);
  if (!fetched.ok) {
    throw new Error(
      `Could not fetch moved remote target ${remote}/${branch}: ${fetched.detail}`,
    );
  }
  const remoteCommit = fetched.commit;
  const baseline =
    session.remoteRecoveryBaseline ?? session.targetCommitBeforeIntegration;
  if (!baseline) throw new Error("Session is missing target baseline metadata");
  const contains = async (ancestor: string, commit: string) =>
    (
      await run("git", ["merge-base", "--is-ancestor", ancestor, commit], {
        cwd: repository.path,
      })
    ).code === 0;
  if (!(await contains(baseline, remoteCommit))) {
    throw new Error(
      `Remote ${remote}/${branch} history was replaced: ${remoteCommit} is not descended from the locked baseline ${baseline}. Refusing recovery because force-pushed or rewritten history requires manual inspection; no force push was attempted. ${remoteTipSource(remote, branch)}`,
    );
  }
  if (await contains(remoteCommit, headCommit)) {
    throw new Error(
      `Could not push ${branch} to ${remote}; the remote target did not advance beyond the validated head${rejection ? `: ${rejection}` : ""}`,
    );
  }
  return (await contains(headCommit, remoteCommit)) ? undefined : remoteCommit;
}

/** A normal, never forced push. Returns git's message when it was refused. */
async function pushCommit(
  cwd: string,
  remote: string,
  branch: string,
  commit: string,
): Promise<string | undefined> {
  const pushed = await run(
    "git",
    ["push", remote, `${commit}:refs/heads/${branch}`],
    { cwd },
  );
  return pushed.code === 0
    ? undefined
    : (pushed.stderr || pushed.stdout).trim();
}

async function checked(
  command: string,
  args: string[],
  cwd: string,
  message: string,
): Promise<string> {
  const result = await run(command, args, { cwd });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`${message}${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

async function validateBranch(
  cwd: string,
  branch: string,
  label: string,
): Promise<void> {
  await checked(
    "git",
    ["check-ref-format", "--branch", branch],
    cwd,
    `Invalid ${label} branch ${branch}`,
  );
}

function parsePullRequests(
  value: string,
): Array<{ url: string; body: string }> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { url?: unknown }).url === "string" &&
          typeof (item as { body?: unknown }).body === "string",
      )
    ) {
      return parsed as Array<{ url: string; body: string }>;
    }
  } catch {
    // The actionable error below covers malformed CLI output.
  }
  throw new Error("Could not parse GitHub pull request response");
}
