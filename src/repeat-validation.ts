import { CodedError } from "./delivery-policy.js";
import { commandFingerprint } from "./process.js";
import type {
  FailedValidation,
  Session,
  ValidationFailureRecord,
  ValidationStep,
} from "./types.js";
import { validationCommandValue } from "./validation.js";

/**
 * BYT-392: a validation command that failed on a tree is never run again on
 * that same tree by the same session, whichever command asks (`validate`,
 * `integrate`, `resume`, `adopt`). A new commit or a moved target makes
 * another tree. `--retry "<what changed>"` overrides it for one invocation,
 * for an owner's request or a fix outside the code.
 */

const MAX_FAILED_VALIDATIONS = 20;

/** Why this process may repeat a failed validation (`--retry`). */
let retryReason: string | undefined;
export function allowRepeatedValidation(reason: string | undefined): void {
  retryReason = reason;
}

export class ValidationAlreadyFailed extends CodedError {
  constructor(readonly failure: FailedValidation) {
    super(
      "validation_already_failed",
      `Validation already failed on this exact code; nothing changed, so it was not run again. ` +
        `It failed at ${failure.failedAt} on tree ${failure.tree.slice(0, 12)}` +
        `${failure.logPath ? ` (full output: ${failure.logPath})` : ""}: ${failure.message}. ` +
        `Change the code and commit it first. Only when the owner asked for a retry, or something outside the code that caused this failure was fixed, run the same command with --retry "<what changed>".`,
    );
  }
}

/** The recorded failure that running these steps on `tree` would repeat. */
export function repeatedFailure(
  session: Session,
  tree: string,
  steps: ValidationStep[],
  /** Fingerprints of commands whose earlier success is reused. */
  reused: ReadonlySet<string> = new Set(),
): FailedValidation | undefined {
  const failed = (session.failedValidations ?? []).filter(
    (item) => item.tree === tree,
  );
  if (failed.length === 0) return undefined;
  const planned = new Set(
    steps
      .flatMap((step) =>
        Array.isArray(step) || "command" in step ? [step] : step.parallel,
      )
      .map((entry) => commandFingerprint(validationCommandValue(entry)))
      .filter((fingerprint) => !reused.has(fingerprint)),
  );
  return failed.find((item) => planned.has(item.fingerprint));
}

/** Refuse to repeat a failed validation, unless `--retry` was given. */
export function assertValidationNotRepeated(
  session: Session,
  tree: string,
  steps: ValidationStep[],
  reused?: ReadonlySet<string>,
): void {
  const failure = repeatedFailure(session, tree, steps, reused);
  if (!failure) return;
  if (retryReason === undefined) throw new ValidationAlreadyFailed(failure);
  if (failure.retryReason !== retryReason)
    process.stdout.write(
      `Validation already failed on this exact code at ${failure.failedAt}; running it again (--retry: ${retryReason}).\n`,
    );
  failure.retryReason = retryReason;
}

/**
 * Remember what failed on `tree`. A command that never reached a verdict (it
 * could not start, waited too long for a resource, or was killed) says
 * nothing about the code and is not remembered.
 */
export function rememberFailedValidation(
  session: Session,
  tree: string,
  record: ValidationFailureRecord,
): void {
  if (record.exitCode === undefined || record.interrupted) return;
  const fingerprint = commandFingerprint(record.command);
  session.failedValidations = [
    ...(session.failedValidations ?? []).filter(
      (item) => item.tree !== tree || item.fingerprint !== fingerprint,
    ),
    {
      tree,
      command: record.command,
      fingerprint,
      phase: record.phase,
      failedAt: record.failedAt,
      message: record.message,
      ...(record.logPath ? { logPath: record.logPath } : {}),
      ...(retryReason === undefined ? {} : { retryReason }),
    },
  ].slice(-MAX_FAILED_VALIDATIONS);
}

/** A passed validation clears what failed earlier on the same tree. */
export function forgetFailedValidation(session: Session, tree: string): void {
  const kept = (session.failedValidations ?? []).filter(
    (item) => item.tree !== tree,
  );
  if (kept.length) session.failedValidations = kept;
  else delete session.failedValidations;
}
