import { run } from "./process.js";
import { readSession } from "./runtime.js";
import type { Session } from "./types.js";

/**
 * BYT-314: an integration delivers only its own session's work on top of the
 * target. Before a commit is promoted or pushed, every commit it would add
 * must be the session's own (its ready commit's history, or an integration
 * commit it made, which names its session ID), or already be on the target.
 * Anything else is another session's unpromoted or failed work riding along.
 */

export class ForeignDeliveryError extends Error {}

export interface DeliveryOwner {
  /** Sessions whose integration commits may go out: this one, plus batch members. */
  sessionIds: string[];
  /** Ready commits whose history is this delivery's own source work. */
  readyCommits: string[];
}

/** The session, plus the members it was validated and promoted with in a batch. */
export async function deliveryOwner(session: Session): Promise<DeliveryOwner> {
  const sessionIds = [session.id];
  const readyCommits = session.readyCommit ? [session.readyCommit] : [];
  const batch = session.integrationBatch;
  if (batch?.stagingCommit)
    for (const id of batch.members) {
      if (id === session.id) continue;
      const member = await readSession(id);
      sessionIds.push(id);
      if (member?.readyCommit) readyCommits.push(member.readyCommit);
    }
  return { sessionIds, readyCommits };
}

/**
 * Throws when `tip` would deliver commits that are neither the owner's nor
 * reachable from one of `onTarget` (commits already on the target).
 */
export async function assertDeliversOnlyOwnWork(options: {
  cwd: string;
  session: Session;
  /** Who owns the delivery, when not derived from `session` (batch members). */
  owner?: DeliveryOwner;
  tip: string;
  onTarget: Array<string | null | undefined>;
  action: string;
}): Promise<void> {
  const owner = options.owner ?? (await deliveryOwner(options.session));
  const exclude = [
    ...new Set(
      [...options.onTarget, ...owner.readyCommits].filter(
        (commit): commit is string => Boolean(commit),
      ),
    ),
  ];
  const listed = await run(
    "git",
    ["log", "--format=%H%x09%s", options.tip, "--not", ...exclude, "--"],
    { cwd: options.cwd },
  );
  if (listed.code !== 0)
    throw new ForeignDeliveryError(
      `Could not check which commits ${options.action} would deliver: ${(listed.stderr || listed.stdout).trim()}`,
    );
  const foreign = listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      return { commit: line.slice(0, tab), subject: line.slice(tab + 1) };
    })
    .filter(
      ({ subject }) => !owner.sessionIds.some((id) => subject.includes(id)),
    );
  if (!foreign.length) return;
  const others = [
    ...new Set(
      foreign.flatMap(
        ({ subject }) => subject.match(/session_[A-Za-z0-9_]+/g) ?? [],
      ),
    ),
  ].filter((id) => !owner.sessionIds.includes(id));
  const shown = foreign
    .slice(0, 5)
    .map(({ commit, subject }) => `${commit.slice(0, 12)} ${subject}`)
    .join("; ");
  throw new ForeignDeliveryError(
    `Refusing ${options.action} of ${options.tip}: it carries ${foreign.length} commit${foreign.length === 1 ? "" : "s"} that belong${foreign.length === 1 ? "s" : ""} neither to ${options.session.id} nor to the target (${shown}${foreign.length > 5 ? "; ..." : ""})` +
      `${others.length ? `, from ${others.join(", ")}` : ""}. Another session's unpromoted or failed integration would ride along in this delivery. ` +
      `Nothing was promoted or pushed. Run seshx reconcile to audit the staging branch, then seshx resume --session ${options.session.id} to re-integrate onto the target.`,
  );
}
