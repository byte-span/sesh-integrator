import type { RolloutDisposition, Session } from "./types.js";
import { describeValidationFiles } from "./validation-files.js";
import { describeValidationRerun } from "./validation-output.js";

// Follow-ups are declarations, not inferred from error messages or task summaries.
// Recovery clears blockers; it does not prove external setup was performed.
export function writeCompletionSummary(session: Session): void {
  if (session.status === "abandoned") {
    // A closed session's own obligations are no longer reported; a
    // superseding session reports those of the work it delivered.
    const abandonment = session.abandonment;
    const superseding = abandonment?.supersededBy;
    process.stdout.write(
      `Completion summary:\n` +
        `  Session: ${session.id}\n` +
        `  Source commit: ${session.readyCommit ?? "Not recorded"}\n` +
        `  Outcome: Abandoned${abandonment ? ` at ${abandonment.abandonedAt} from ${abandonment.previousStatus}` : ""}${superseding ? `; superseded by ${superseding.sessionId}, promoted to ${superseding.targetBranch} at ${superseding.promotedCommit}` : ""}.\n` +
        (abandonment ? `  Reason: ${abandonment.reason}\n` : "") +
        `  Required manual actions: None reported for this closed session.${superseding ? ` Outstanding actions for the delivered work are reported by seshx status --session ${superseding.sessionId}.` : ""}\n` +
        `  Restore: seshx restore --session ${session.id}\n`,
    );
    return;
  }
  const followUps = [
    ...(session.pullRequestUrl
      ? [`Review and merge ${session.pullRequestUrl}.`]
      : []),
    ...(session.rolloutFollowUps ?? []),
  ];
  const noChanges = session.status === "no_changes";
  const succeeded = session.status === "succeeded" || noChanges;
  const unclassified = !session.rolloutDisposition;
  const missingActions =
    session.rolloutDisposition === "manual" &&
    !session.rolloutFollowUps?.length;
  process.stdout.write(
    `Completion summary:\n` +
      `  Session: ${session.id}\n` +
      `  Source commit: ${noChanges ? `No new commit (base ${session.startCommit})` : (session.readyCommit ?? "Not recorded")}\n` +
      `  Staging integration commit: ${noChanges ? "Not required" : (session.integratedCommit ?? "Not recorded")}\n` +
      (noChanges
        ? "  Target promotion: Not performed; no new changes.\n"
        : `  Target promotion: ${session.targetBranch ?? "Not recorded"} at ${session.promotedCommit ?? "Not promoted"}\n`) +
      (session.targetCatchUps?.length
        ? `  Target catch-ups: ${session.targetCatchUps.length} (target merged into the source branch while the task ran: ${session.targetCatchUps.map((item) => `${item.targetCommit}${item.overlap.length ? ` [overlap: ${item.overlap.join(", ")}]` : ""}`).join(", ")})\n`
        : "") +
      (session.targetReintegrations?.length
        ? `  Target re-integrations: ${session.targetReintegrations.length} (target moved before promotion; re-integrated onto ${session.targetReintegrations.map((item) => item.targetCommit).join(", ")})\n`
        : "") +
      (noChanges
        ? `  Outcome: Finished - no changes needed.\n  Summary: ${session.completionSummary ?? ""}\n`
        : "") +
      (session.satisfiedBySessionId
        ? `  Satisfied by session: ${session.satisfiedBySessionId}\n`
        : "") +
      `  Source integration: ${session.status}\n` +
      `  Pull request: ${session.pullRequestUrl ?? "None"}\n` +
      `  External rollout: ${formatRolloutDisposition(session.rolloutDisposition)}\n` +
      (session.setup?.retry
        ? `  Dependency install: retried before validation at ${session.setup.retry.at} (${session.setup.retry.reason}); retry ${session.setup.retry.state}\n`
        : "") +
      (session.validationReruns ?? [])
        .map((rerun) => `  ${describeValidationRerun(rerun)}\n`)
        .join("") +
      (session.adoption
        ? `  Adopted validation files: ${describeValidationFiles(session.adoption.validationFiles ?? [])}\n`
        : "") +
      (!succeeded
        ? `  Outstanding integration prerequisite: ${session.latestError ?? "Complete integration and its configured checks."}\n`
        : "") +
      `  Required manual actions (${followUps.length} recorded):\n` +
      followUps.map((item) => `  Manual follow-up: ${item}\n`).join("") +
      (unclassified || missingActions
        ? `  Manual follow-up: Establish the external rollout requirements and report every outstanding action; this session's rollout record is incomplete.\n`
        : !followUps.length && succeeded
          ? `  Manual follow-up: No manual follow-up required.\n`
          : "") +
      `  Final response: Preserve every outstanding action above with its destination and exact configuration names, even when concise. Links supplement steps; they do not replace them. Report resolved prerequisites as completed, not required. Never include secret values.\n`,
  );
}

function formatRolloutDisposition(
  disposition: RolloutDisposition | undefined,
): string {
  switch (disposition) {
    case "none":
      return "None required.";
    case "applied":
      return "Already applied (declared by agent).";
    case "automated":
      return "Delegated to trusted automation; completion not verified by sesh-integrator.";
    case "manual":
      return "Manual action required.";
    default:
      return "Unclassified.";
  }
}
