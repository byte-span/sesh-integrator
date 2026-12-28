# sesh-integrator — One-Shot Integration Specification

The preferred executable is `seshx`. The npm package remains `sesh-integrator`;
`sesh-integrator`, `pintx`, `parallel-integrator`, and `codex-handoff` are compatibility executables pointing
to the same CLI. Existing runtime paths, configuration variables, and Git refs remain supported; fresh installations use the new defaults described in README.md.

## 1. Problem

Multiple Codex sessions can work concurrently in separate Git worktrees.

The difficult part is integrating their completed changes without repeatedly:

- switching branches
- manually merging
- resolving overlapping edits
- rerunning tests
- checking which session started first
- babysitting a long-running watcher/daemon

`sesh-integrator` removes the long-running daemon. Integration happens exactly when a Codex session finishes.

## 2. Architecture

```text
SESSION 1                         SESSION 2
   │                                 │
   ├─ seshx begin            ├─ seshx begin
   │                                 │
   ├─ work                            ├─ work
   │                                 │
   ├─ validate + commit              ├─ validate + commit
   │                                 │
   └─ seshx integrate        └─ seshx integrate
                 │                              │
                 └────────────┬─────────────────┘
                              │
                     per-repository lock
                              │
                              v
                dedicated integration worktree
                              │
                    merge exact ready commit
                              │
                    ┌─────────┴─────────┐
                    │                   │
                 clean              conflict
                    │                   │
                    │       current Codex session
                    │       + handoff resume
                    │                   │
                    └─────────┬─────────┘
                              │
                       integration tests
                              │
                      staging commit
                              │
                   atomic target promotion
                              │
             post-integration checks on target + exit
```

## 3. Key Design Choice

There is **no integration daemon or background watcher**.
The interactive dashboard watches saved session/configuration files only while
open, with a 30-second fallback refresh; it never triggers integration automatically.

`seshx dashboard --web` provides a foreground, loopback-only browser interface
using the same saved session data and CLI actions. It opens the system browser
unless `--no-open` is set; `--port` optionally selects a port. Live updates use
server-sent events fed by the existing file watcher. It serves bundled assets
without external dependencies, rejects cross-origin requests, and rechecks
session/configuration revisions before actions. Ctrl+C closes the server after
any dashboard-triggered command finishes. No persistent service is installed.

Each finished session starts its own one-shot integration process.

A per-repository lock serializes simultaneous completions.
Locks use exclusive files at the existing directory-lock paths. File and legacy
directory acquisition remain mutually exclusive, and legacy owner records remain
readable. Release verifies file identity and ownership and unlinks only the owned
file. Interrupted or stale locks require conservative manual inspection; the
only automatic stale-lock deletion is a resuming session reclaiming its own
dead-PID lock over a clean unfinished local target merge that exactly matches
its recorded commits. Cleanup failures retain the original action
error when both fail. No secret-file access is required for locking.

If an earlier integration preserves conflicts or failed validation in the
canonical integration worktree, later sessions use detached session-owned
integration worktrees, so preserved review state does not monopolize the
repository.

Staging holds only promoted work (BYT-314). A validated integration is kept as
the session's recovery-ref protected commit; staging advances to it only after
its target promotion succeeds (a clean canonical worktree is fast-forwarded in
place; staging held by preserved review state is left behind and
fast-forwards at the next integration). A promotion or recovery that fails
leaves staging where it was, so another session never integrates onto, and
delivers, unpromoted work. Every integration starts from the synced target;
staging ahead of or divergent from it is refused in shared and detached
worktrees alike. Before promoting to the target and before pushing it, the
integrator checks that every commit going out is in the session's ready
history, is an integration commit naming the session (or its batch members),
or is already on the target; anything else blocks with the offending commits.

This means integration has no idle background process or polling state to maintain.

## 4. Locations

Project source:

```text
~/Developer/tools/sesh-integrator/
```

Runtime data:

```text
~/.sesh-integrator/
```

Every integration attempt first creates a session-isolated recovery bundle in
`recovery-bundles/<session>/<attempt>/` and write-once Git refs below
`refs/codex-handoff/recovery/<session>/<attempt>/`. The manifest is hash chained
and records the base, exact source, target baseline, rollout contract, conflict
index snapshots, merged trees, validation outcomes, and validated staging
commit. Resume verifies these objects and reconstructs a fresh detached
`recovery-worktrees/<session>/<attempt>/` checkout; the shared integration
worktree and current source branch are never recovery authorities.

Open bundles are never removed by routine cleanup. Successful promotion marks
the bundle archived while retaining its immutable refs and evidence. Older
session files without bundle metadata are migrated on first resume by capturing
their preserved state before reconstruction. Explicit archival/deletion policy
may be added separately; age alone must never make a failed session
unrecoverable.

User skill, in every detected harness skill directory under the agent skill
install contract (`src/skill-contract.mjs`; see docs/harnesses.md), for example:

```text
~/.agents/skills/sesh-integrator-workflow/
~/.claude/skills/sesh-integrator-workflow/
```

Global Codex guidance:

```text
~/.codex/AGENTS.md
```

Installers synchronize only global guidance and the workflow skill. They must
not create or modify repository `AGENTS.md` files. Repository instructions are
optional, remain project-owned, and are read for conflict context. Doctor does
not require or compare repository-managed guidance blocks.

Existing old system remains separate:

```text
~/Developer/tools/codex-integrator/
~/.codex-integrator/
```

## 5. Configuration

Example `~/.sesh-integrator/config.json`:

```json
{
  "lockWaitSeconds": 900,
  "codexCommand": "codex",
  "conflictResolutionMode": "current-session",
  "defaultTargetBranch": "dev",
  "defaultPromotion": {
    "reviewers": ["example-user"],
    "assignees": ["example-user"]
  },
  "repositories": [
    {
      "path": "/Users/you/Developer/my-app",
      "defaultBranch": "main",
      "integrationBranch": "sesh-integrator/integration",
      "targetBranch": "main",
      "promotion": {
        "type": "pull-request",
        "productionBranch": "main",
        "remote": "origin",
        "reviewers": ["platform-team"],
        "assignees": ["release-owner"]
      },
      "gpgProgram": "/Users/you/.local/bin/codex-gpg",
      "setupCommands": [["corepack", "pnpm", "install", "--frozen-lockfile"]],
      "setupCommandPolicy": "advisory",
      "validationCache": "session",
      "sourceValidationCommands": [
        ["pnpm", "typecheck"],
        ["pnpm", "test"]
      ],
      "integrationValidationCommands": [
        ["pnpm", "typecheck"],
        ["pnpm", "test"],
        ["pnpm", "build"]
      ],
      "validationTiers": [
        {
          "name": "docs",
          "paths": ["**/*.md", "**/*.mdx", "LICENSE*", "NOTICE*"],
          "sourceValidationCommands": [],
          "integrationValidationCommands": [],
          "bypassIntegrationWorktree": true
        }
      ],
      "postIntegrationCommands": [],
      "conflictInstructions": "Preserve both task intents when compatible and follow repository AGENTS.md."
    }
  ]
}
```

A global `include` list can load shared top-level settings and further
registrations from other files, filling `{{name}}` placeholders in string
values from each entry's `vars`. Values in `config.json` override included
settings key by key (whole values, never deep-merged), local registrations
replace included ones with the same path or Git common directory, and a later
include replaces an earlier one. A failed include adds nothing and never blocks
local registrations; `register` and other configuration writes change only
`config.json` and never copy included values into it. `status` reports local
values that repeat or override included ones. See
[shared settings and registrations](docs/configuration.md#shared-settings-and-registrations-include).

Integrator-launched setup, preparation, validation and post-check commands share
a machine-local queue with a resource-aware default capacity limit, explicit
machine overrides including `unlimited`, and no-progress wait timeouts. Scheduling preserves required checks. A validation tier marked `bypassBuildQueue: true`, and setup when the repository sets `setupBypassBuildQueue: true`, run those lightweight commands without a slot; status and command output report the bypass. Repository cache reuse also keys on
the execution environment and coalesces identical concurrent validation plans. Directly launched builds remain outside the queue.
See [queue ownership, configuration and recovery](docs/build-queue.md).

Commands are argument arrays. Validation lists may also contain explicit
`{"parallel": [<command>, ...]}` groups whose members run concurrently.
Any validation command may instead use a declarative object:

```json
{
  "command": ["tool", "check"],
  "resources": {
    "shared": ["service:read-only"],
    "exclusive": ["workspace:mutable-fixture"]
  },
  "failure": {
    "classification": "transient",
    "maxAttempts": 3,
    "initialBackoffMs": 250,
    "maxBackoffMs": 2000
  }
}
```

Resource keys are opaque, tool-agnostic strings. Commands holding compatible
shared leases may overlap; an exclusive lease conflicts with every lease for
the same key. Keys are acquired in sorted order and held only for that command,
so conflicting source and integration validations serialize across repositories
and sessions without serializing unrelated work.

Failures default to unclassified and run once. A non-zero exit is preserved as
evidence, never promoted to a deterministic verdict. Explicitly transient
failures retry with bounded exponential backoff (three attempts by default).
Every integration validation failure preserves the exact merge and command
metadata in `validation_pending`. Legacy `deterministic` declarations remain
readable but are treated as unclassified.

A command that failed on an exact tree never runs again on that tree in the
same session (`session.failedValidations`): `validate`, `integrate`, `resume`
and `adopt` refuse with `validation_already_failed`, keep the session's state
and record no new incident. A new commit or a moved target makes another tree.
`--retry "<what changed>"` overrides the refusal for one invocation and is
recorded. A command that never reached a verdict (it could not start, timed out
waiting for a resource, or was killed) is not remembered.

`defaultTargetBranch` is an optional global policy. Target resolution uses an
explicit repository `targetBranch` first, then `defaultTargetBranch`, then the
registered `defaultBranch`. Changing the global value therefore migrates all
existing registrations that omit `targetBranch` without rewriting them, while
preserving explicit per-repository exceptions. Omitting the global setting
retains the backward-compatible default-branch behavior.

Optional global `deliveryPolicyFile` names a central delivery policy that
`begin` applies when `--policy-file` is not given; see
[Central delivery policy](#central-delivery-policy-and-machine-readable-output).

Remote promotion defaults to `{ "type": "none" }`. A repository may opt into
`pull-request` promotion after successful local promotion and post-integration
checks. The tool pushes the effective target to `origin` by default, then
creates or reuses an open PR into `productionBranch` (defaulting to
`defaultBranch`). Configured reviewers are requested and configured assignees
are assigned; CODEOWNERS review requests remain managed by GitHub. Global
`defaultPromotion.reviewers` and `defaultPromotion.assignees` apply to every
repository using pull-request promotion. A repository may override either list
independently, including with an empty list to disable that global default.

Pull-request promotion supports two modes. Omitted `mode` and explicit
`"shared-target"` preserve the original behavior: push the effective target and
reuse the open PR for that target/base pair. Explicit `"session-branch"` pushes
the exact session `readyCommit` to its recorded source branch and creates a PR
from that branch to `productionBranch`. Multiple session PRs may remain open.
Retries may reuse only a PR with the same head and persisted session marker and
must refuse an unrelated PR on that head.

Both modes validate Git branch names, configured remote existence, GitHub CLI
authentication, remote base existence, and distinct base/head commits. Neither
mode force-pushes, merges, closes, or deletes a remote branch or PR. The session
persists the PR URL for status and recovery output; doctor reports promotion
mode and readiness.

For shared-target promotion only, a rejected non-force push may recover when
the fetched remote target is provably descended from the session's recorded
target baseline. Merge that exact fetched commit into the validated integration
branch, preserve conflicts for current-session resolution, run full integration
validation again, and retry the non-force push at most three times per run. A
later resume gets three new attempts, starting from the newest fetched target.
After its first rejected push, a delivery takes the target's turn on the
append-only remote ref `refs/sesh-integrator/turns/<target>`; other deliveries
wait for it before pushing, for at most `lockWaitSeconds` per run. A turn is
renewed while its holder works, expires when renewal stops, is never forced or
deleted, and is best effort: without it, delivery continues unordered. Only after
the push succeeds, atomically advance the local target to the replay and run
post-integration checks. Before replaying, move the local target back from the
session's rejected, unpushed promotion to the commit the remote already holds,
preserving the withdrawn commit under a ref. Persist the fetched commit,
original remote baseline, attempt count, and recovery phase before merging so
interruption remains resumable.

Fetch the shared remote target under the repository lock immediately before
recording the integration baseline. Fast-forward local target state to a normal
remote advancement before merging the session. When the local target holds
only an unfinished session's unpushed integration, restore it to the fetched
tip, preserving that commit under a ref and naming the session. Treat any other
fetched tip that has replaced or diverged from the locked baseline as rewritten
history and stop without pushing. Hosting branch protection must prohibit force pushes and
deletion and require fast-forward-compatible shared-target updates.

## 6. `init`

Create:

```text
~/.sesh-integrator/
├── config.json
├── config-history/       # replaced config.json versions (newest 20)
├── state.json
├── codex-home/
├── sessions/
├── indexes/
├── performance/
├── cache/
├── recovery-bundles/
├── recovery-worktrees/
├── locks/
├── logs/
├── source-worktrees/
└── worktrees/
```

Do not overwrite an existing config.

Current-session conflict resolution is the default and requires no nested model
call. The optional `nested-codex` compatibility mode runs with `CODEX_HOME` set
to the isolated, writable `codex-home/` directory and uses
`codex exec --sandbox workspace-write -`. Copy newer `auth.json` and
`config.toml` files from the caller's Codex home with owner-only permissions
before invoking that resolver.

## 7. `register`

Usage:

```bash
cd <repo>
seshx register [--auto-config]
```

Add a repository entry using:

- real repository path
- registered default branch
- internal integration branch `sesh-integrator/integration`
- no explicit target override, so the effective target is the global
  `defaultTargetBranch` when configured, otherwise `defaultBranch`
- empty validation command arrays
- empty conflict instructions

If already registered, show current config instead of duplicating it.

When a global `defaultTargetBranch` applies, registration and the pre-session
readiness check must ensure that target exists locally without switching the
user's checkout: reuse the local branch, create a tracking branch from the
matching remote branch, or create it from the registered default branch. Refuse
with actionable guidance when the default branch is unborn or the target cannot
be created safely. Never push the created branch automatically.

An existing entry without `targetBranch` remains valid and follows the global
`defaultTargetBranch` when configured, otherwise `defaultBranch`, except when
its `integrationBranch` already equals `defaultBranch` or the effective global
target. That historical state is ambiguous and must be rejected with a
migration message rather than guessed.

The root [checks.json](docs/configuration.md#named-checks) takes precedence over
registered validation plans and tiers. Read it from each tree under validation,
including merged batches and recovery. Reject invalid files or missing checks
without a compatible registration. Report declared names for parallel and serial
steps. Only `seshx draft-checks` suggests a file, writing the proposal to stdout.

When `--auto-config` is present, detect setup commands without executing them.
Prefer an executable `scripts/bootstrap`, `scripts/setup`, or `bin/setup`, then detect common
language lockfiles. Also inspect root `package.json` scripts. Populate empty
command lists only, preserving every non-empty list:

- worktree setup: detected bootstrap or dependency setup commands
- source validation: `format:check`, `typecheck`, `lint`, `test`
- integration validation: the detected source commands followed by `build`
- post-integration: only the explicit `handoff:post-integration` script

If `handoff:source` or `handoff:integration` exists, use that explicit aggregate
script instead of the corresponding inferred list. Ignore deployment, release,
end-to-end, and other unrecognized scripts. The flag also applies safe detected
settings to an existing registration.

Registration initializes an empty post-integration command list.
Unknown ecosystems may supply repeatable JSON argument arrays with
`--setup-command` during registration.

### Repository enablement

`seshx disable [repo-path]` and `seshx enable [repo-path]` default to the
current directory, including subdirectories. Store canonical Git common-dir
paths in optional global `disabledRepositories: string[]`, independently of
registration; cover linked worktrees and unborn/unregistered repositories.
Registration preserves opt-outs and skips target creation while disabled.
Enablement changes preserve all repository settings, sessions, and Git state.
Serialize CLI config mutations so registration cannot overwrite an opt-out.

Reject begin, commit, validate, integrate, resume, and reconcile apply while
disabled. Keep inspection available and show registration and enablement
separately in status. The workflow checks status before automatic registration
or recovery and must not enable without a user request.

Enablement changes acquire the repository lock without waiting or stale-lock
reclamation, refusing any existing integration lock. Integrate/resume recheck
fresh enablement under that lock before mutating integration state. Source
commands already running are not cancelled.

## 8. `begin`

Usage:

```bash
seshx begin --create-worktree --summary "Implement comment editing"
```

Optional:

```bash
seshx begin \
  --summary "Add API endpoint" \
  --depends-on session_abc
```

Record:

```json
{
  "id": "session_...",
  "status": "active",
  "repositoryPath": "...",
  "worktreePath": "...",
  "branch": "codex/task-name",
  "startCommit": "...",
  "integrationCommitAtStart": "...",
  "startedAt": "...",
  "taskSummary": "...",
  "dependsOn": []
}
```

Requirements:

- repo registered
- `--create-worktree` creates a unique task branch and linked source worktree
  under the runtime when invoked from an ordinary checkout
- an already-linked checkout is reused rather than nested
- the launch checkout, including staged and unstaged user state, is not modified
- output identifies the source path that the Codex CLI session must use for all
  subsequent edits and lifecycle commands
- auto-configured setup failures warn but do not block branch or session creation
- explicitly configured setup commands must succeed before branch or session creation
- observable Git baseline captured before setup, including separate status,
  raw worktree diff, staged diff, index output, stderr, and exit status
- no staged baseline changes; pre-existing unstaged changes may remain only when
  later observably unchanged and outside the task diff
- a detached/default-branch worktree is switched to a unique
  `codex/session-...` branch before the session is recorded
- `--no-auto-branch` retains strict rejection when explicitly requested
- branch is not integration branch
- no active session already attached to the selected source worktree
- active sessions launched earlier from the same ordinary checkout do not block
  another `--create-worktree` task; each receives a unique branch and worktree

- optional `--policy-file <path>`, `--sync-target` and `--json` behave as in
  [Central delivery policy](#central-delivery-policy-and-machine-readable-output)

Source lifecycle commands infer the session from the current source worktree for
backward compatibility. `commit`, `validate`, `integrate`, and `resume` also
accept `--session <session-id>`. From a shared launch checkout, one matching
managed session may be inferred; multiple matches require explicit selection.

## 9. Skill Completion Behavior

The workflow is CLI-first and applies to most code-changing work in Git
repositories. It excludes read-only work, non-Git directories, this repository,
and the integration branch. It does not depend on application mode labels. It
automatically registers an unregistered repository with `--auto-config`,
continues an appropriate active session, or begins with `--create-worktree`.
After begin, the session performs every edit and lifecycle command from the
recorded source path.

Before integration, the skill:

1. Reads repository instructions.
2. Inspects `git status` and diff.
3. Stages only intended task paths and creates a focused source-branch commit
   with `seshx commit --message "..."` if task changes remain
   uncommitted. When signing is enabled, this performs a real OpenPGP preflight
   immediately before the commit and scopes the configured GPG program to Git.
4. Runs `seshx validate` to compare the source against its recorded
   baseline and select a path-based tier for the exact task commit range.
5. Stops if validation fails.
6. Requires no newly introduced working-tree changes; observably unchanged,
   unstaged baseline paths outside the task diff are preserved and excluded.
7. Calls:

```bash
seshx validate
seshx integrate --summary "Implemented edit flow and tests" --rollout none
```

The CLI itself should not broadly stage arbitrary user files.

Completion output preserves every recorded follow-up in full, with a count and
an instruction to retain each action, destination, and exact configuration name
in the final response. Follow-ups remain backward-compatible strings, never
credential values. The agent verifies actionability and completeness; the CLI
cannot inspect the final assistant response. Links may supplement but not
replace known steps. Integration failures and `status --session` report current
prerequisites separately from external follow-ups. Successful recovery removes
resolved blockers without treating external actions as completed. Missing legacy
rollout metadata cannot justify “No manual follow-up required.” Automated rollout
means delegated, not verified applied.

### 9.1 Tiered validation and direct trivial integration

Validation tiers are ordered and path-based. A tier matches only if every path
changed since session start matches one of that tier's patterns. No match uses
the repository's full validation commands.

A tier may explicitly request `bypassIntegrationWorktree`. The bypass requires
the exact ready commit to have passed `seshx validate`, zero integration
commands for the tier, and zero post-integration commands. It still acquires the
repository lock, merges against the current integration HEAD using Git plumbing,
and then uses the same safe target-promotion path, after which staging advances
to the promoted commit. Conflicts or an unsafe tool-owned worktree fall back to
normal integration. It never removes a user worktree or pushes.

A tier may explicitly request `bypassBuildQueue` for quick checks. Its source
and integration commands, including a batch that runs it as the shared tier,
then run without waiting for or holding a build queue slot. The full fallback,
mixed changes, inferred preparation, recovery revalidation and post-integration
commands still queue. Non-boolean values are configuration errors; older
coordinators ignore the key and queue.

A tier may explicitly set `reuseSourceValidationOnTargetMove` (boolean; other
values are configuration errors, and older coordinators ignore it). It asserts
that changes confined to the tier's paths cannot change other validation
commands' results beyond what the tier's own integration commands check. See
10.6 for when integration applies it. When reuse adds the tier's commands to a
plan that bypasses the build queue, the plan keeps the bypass only if that tier
also sets `bypassBuildQueue` or adds no commands.

Auto-configuration may add conservative documentation-only and test-only tiers
and may group independent inferred checks in explicit parallel groups.
Before a non-empty validation plan, the tool also inspects package manifests
throughout the worktree and runs conventionally safe, disposable framework
preparation when the repository's validation scripts do not already do so.
Initial conventions cover Next.js type generation, SvelteKit sync, Nuxt
prepare, Astro sync, and React Router type generation. Detection uses declared
dependencies and supported versions, works for nested monorepo packages, and
requires no repository configuration. Preparation failure stops validation;
deployment, migration, release, and generators that normally rewrite tracked
source remain excluded.
Successful validation commands are fingerprinted by exact Git tree, command,
platform, architecture, and Node version. Session-local reuse is the default;
repository-wide reuse is an explicit configuration choice. Required setup is
never cached, while auto-detected advisory JavaScript setup may be reused only
for an unchanged manifest/lockfile fingerprint and an extant dependency marker.

## 10. `integrate`

### 10.1 Capture Ready Snapshot

Find the active session for the current source worktree, or use the explicitly
selected session. A command from a launch checkout must reject multiple matching
sessions unless `--session <session-id>` is supplied.

Capture:

- ready commit = current HEAD
- ready time
- completion summary
- external-state rollout classification (`none`, `applied`, `automated`, or
  `manual`) and explicit follow-up actions for `manual`

Persist this before attempting integration.

### 10.2 Dependencies

If `dependsOn` is non-empty:

- all referenced sessions must have succeeded integration
- otherwise wait/stop with a clear message
- a failed dependency blocks integration

Dependencies override timing.

### 10.3 Lock

Acquire:

```text
~/.sesh-integrator/locks/<repo-id>.lock/
```

Use atomic directory creation.

Write lock metadata:

```json
{
  "pid": 12345,
  "hostname": "macbook",
  "sessionId": "session_...",
  "acquiredAt": "..."
}
```

If lock exists:

1. print who owns it
2. wait/retry until timeout
3. do not spin aggressively
4. after acquiring it, refresh integration branch state before merging
5. capture the current target commit as the exact expected promotion baseline

### 10.3.1 Integration batches

Validation runs while the lock is held, so the next lock holder batches the
sessions that wait for the same lock. A waiting batching-aware process records
its PID and host on its session. The holder (leader) claims live waiting
sessions with the same target and promotion, succeeded dependencies and no
earlier integration attempt, oldest ready first, up to the configured cap
(`integrationBatching.maxSessions`, default 8; `enabled: false` disables
batching per repository or globally). Claims are atomic under the session
record lock; a waiter that reaches its deadline withdraws atomically unless
already claimed, and never times out while claimed.

The leader merges each member's exact ready commit in ready-time order with
`git merge-tree --write-tree` and one `Integrate <session>` merge commit each.
A conflicting member is left out and integrates alone through the normal
conflict-resume flow. The combined commit is validated once in a detached,
tool-owned batch worktree with the strictest selection any member needs (a
shared tier, otherwise full), without cache or source-result reuse (including
`reuseSourceValidationOnTargetMove`). Staging
advances with an expected-old check (fast-forwarding a clean canonical
integration worktree in place), and the target is promoted with the
expected-previous-target check, post-integration commands and configured PR
promotion. Every member gets its own recovery bundle and records the shared
staging and promoted commits with its own summary, rollout and follow-ups.

A failing combined validation promotes nothing: the members are split in
halves and each half is processed the same way; a single session goes through
the normal single-session path, so only sessions that fail alone become
`validation_pending`. A combined tree that already failed in the batch is not
rerun. Blocked promotion leaves every member of that candidate
`promotion_pending` for its own `resume`. Incident investigations run only
after the lock is released: a live waiter records its own incident.

The waiting process exits with its session's completion summary once the
leader resolves it. Older coordinators never advertise themselves or lead
batches; member records keep single-session fields, so the state contract is
unchanged.

### 10.4 Integration Worktree

Use one dedicated worktree:

```text
~/.sesh-integrator/worktrees/<repo-id>/
```

Rules:

- never use source worktree for integration
- worktree must be clean
- integration branch must be checked out only there
- create the staging branch from the current target if it does not exist
- fast-forward a clean staging branch to the current target when staging is behind
- refuse staging-ahead or divergent historical state and require reconciliation
- never reset an existing integration branch automatically

### 10.5 Merge

Merge exact SHA:

```bash
git merge --no-ff --no-commit <readyCommit>
```

Do not merge the mutable branch ref.

### 10.6 Clean Merge

If merge is clean:

1. run setup commands
2. run integration validation
3. if successful, create merge commit
4. record the validated staging commit and timestamp
5. promote the exact validated staging commit to the configured target
6. run post-integration commands in order from its clean checked-out target worktree
7. mark the session succeeded only after post-integration checks pass
8. when configured, push the target and create or update its promotion PR
9. release the lock and exit 0

If the staged merge tree is identical to the source-validated tree, reuse only
matching successful command fingerprints and run every integration-only or
otherwise unmatched command. A retry may reuse a successful command only while
the exact tree and fingerprint remain unchanged.

If the trees differ, list every differing path with `git diff-tree -r -z
--no-renames` between the source-validated tree and the staged merge tree.
When the exact ready commit passed `seshx validate`, `validationCache` is not
`off`, the session is not in `local_target` recovery, and the first tier (in
configuration order) matching every differing path sets
`reuseSourceValidationOnTargetMove: true`, run that tier's integration
commands on the merged tree, reuse source-tree results for the session's other
selected integration commands, and run commands without a source result (for
example `build`). Otherwise run the full selection. Reused results are never
recorded for the merged tree. Output, the performance record and the live
progress record (`reuse`, docs/progress.md) name the outcome (`exact-tree`,
`applied`, `skipped`), reason, tier, differing path count and reused commands. Batch candidates never use this reuse.

### 10.6.1 Performance records

Measure total lifecycle time and named phases for source state, setup,
validation, lock wait, worktree preparation, merge, commit, promotion, and
post-integration checks. Persist one aggregate JSON record per session with
subprocess counts, tier/path metrics, and cache hits. Console output remains a
concise total plus the slowest phases.

The `benchmark` command uses disposable small, large, dirty, conflicting, and
concurrent repositories. It reports median, p95, and maximum tool overhead,
excluding configured project commands, and supports CI regression budgets.

Target promotion uses the target commit captured under the repository lock as
an expected-old value. If the target is not checked out and no post-integration
commands are configured, use atomic `update-ref`. If it is checked out in one accessible, clean worktree at the
expected commit, use a verified fast-forward in that worktree so its ref,
index, and files remain synchronized. Dirty, inaccessible, multiply checked
out, or rewritten targets produce `promotion_pending`; they never
discard user changes. `resume` retries only the preserved validated commit.

Integration worktrees are built on the newest target: the target ref is re-read
once the worktree exists, and a detached session-owned worktree starts from the
target (staging is behind it or equal; anything else is refused). When the target still moves forward
before promotion (or the validated commit is otherwise not a fast-forward of
it), `integrate` and `resume` re-integrate automatically through the local
target reconciliation `resume` uses, with full revalidation, at most 3 times per
run. Each attempt is recorded in `session.targetReintegrations`, printed, and
summarized. Exhausting the bound leaves `promotion_pending` with a "kept
moving" message; conflicts stop for review as on `resume`. Remote replays and
multi-session batch promotions keep their own recovery.
An explicit configuration where target and staging names are equal is supported
as a legacy-style opt-in; the validated staging ref is already the target and
must not be checked out by another worktree.

Configured post-integration commands require exactly one accessible, clean
worktree checking out the target branch. If none exists, preserve the validated
staging commit as `promotion_pending`; `resume` retries after the target is
checked out. If a post-integration command fails, preserve the already-promoted
target and command output, mark the session `needs_review`, release the lock,
and exit non-zero. `resume` reruns the checks on the target worktree. Do not run
them when the ready commit was already present and the staging branch did not
advance.

If validation or integration commit creation fails after a clean merge, `resume`
may retry only when the source snapshot and merge target still match and the
staged tree equals Git's reconstructed clean merge tree.

### 10.7 Conflict

Collect:

```bash
git diff --name-only --diff-filter=U
```

Build a conflict prompt containing:

- incoming session metadata
- conflicted files
- integration HEAD
- repository `AGENTS.md`
- repository conflict instructions
- all same-repo sessions integrated after this session's `startedAt`
- explicit dependencies

Persist the prompt and merge metadata, release the lock, and instruct the
current Codex session to resolve and stage the integration worktree. The skill
then invokes `seshx resume` from the source worktree. `resume` reacquires
the lock and verifies the source snapshot, integration branch and HEAD,
`MERGE_HEAD`, and absence of unmerged paths before continuing.

Optional `nested-agent` mode invokes the session's non-interactive harness in the
integration worktree instead.

After resolution:

1. verify there are zero unmerged paths
2. run integration validation
3. commit only on success

If unresolved or validation fails:

- preserve integration worktree
- preserve all validation failures as resumable `validation_pending`
- let the agent assess preserved evidence before choosing retry or escalation
- keep enough state/logs to diagnose: a failed validation command's record
  keeps its exit code, a bounded secret-redacted output tail, the path of a
  full redacted log under the runtime `logs/validation/` directory, its failing
  test names or first error line, and the build queue load at failure time
- release lock only after state is persisted
- exit non-zero
- create an immutable incident ticket with a stable failure fingerprint
  (including failing test names or the first error line for validation failures),
  concise diagnosis, proposed fix, scope, confidence, and preserved evidence
- print the ticket in the failure summary and offer to implement its fix in a
  separate user-approved session

Incident proposals may improve the workflow skill or global instructions, but
a failed session never edits its own policy. `seshx incident <ticket>`
is read-only and exposes the stored diagnosis for a later session. Release the
repository lock before invoking a read-only investigation with the session's harness.
Validate its response against a narrow schema; deterministic code captures
evidence, fingerprints recurrence, and enforces safety, but does not maintain a
failure-classification rule tree. A close but invalid answer is shortened or
unwrapped, and an unusable answer is requested once more. An unavailable or
invalid investigation stores a fallback built only from recorded evidence:
failing tests and their `file:line` locations, the first error line, whether
the session changed the failing files, other validations on the machine, and
the investigation's own failure reason.

## 11. Out-of-Order Sessions

Example:

```text
12:00 Session A starts
12:05 Session B starts
12:10 Session B integrates successfully
12:15 Session A finishes and conflicts
```

Session A's conflict prompt should mention that Session B was integrated after Session A began.

This is useful context.

It must **not** say Session A wins because it started first.

## 12. `status`

Show:

- active sessions
- waiting integrations
- succeeded integrations
- validated integrations awaiting target promotion
- `needs_review`
- lock owner
- integration worktree path
- start time / ready time / integrated time
- latest error
- target branch, expected target commit, promoted commit, and recovery phase
- the recorded delivery rule, when present

Keep it simple. `status --session <id> --json` prints the session's
machine-readable status document instead.

## 13. `doctor`

Run one read-only readiness check from the intended project worktree.

Check:

- Node.js, Git, and the configured Codex executable
- runtime and configuration integrity
- installed workflow skill and global guidance synchronized with the bundled
  policy and free of stale detached/default-branch prohibitions
- current repository registration
- separate staging and effective target branches, including missing or divergent refs
- configured source and integration validation commands
- active integration locks
- likely active legacy automation

Print `READY`, `READY WITH ... WARNINGS`, or `NOT READY`. Exit nonzero for
missing required readiness conditions. Do not mutate runtime, configuration,
Git state, or legacy components.

### Explicit repository guidance cleanup

`seshx cleanup-guidance` previews removal of recognized historical
managed repository blocks across registered checkout roots. `--apply` performs
the cleanup with original-file backups under the selected runtime. Preserve
all text outside the block and remove generated-only files. Skip staged files,
symlinks, hard links, malformed or ambiguous blocks, code examples, and detected
concurrent modifications. Continue processing other repositories and exit
nonzero when any are skipped. Do not alter the Git index or refs, commit, push,
or run this operation from installers or automatic hooks.

## 14. `audit-legacy`

Read-only by default.

Check for likely old-system components:

```text
~/Developer/tools/codex-integrator
~/.codex-integrator
~/.agents/skills/codex-integrator-workflow
~/.codex/AGENTS.md references to codex-integrator
~/.codex/config.toml disabled/enabled old skills
~/Library/LaunchAgents/*codex*integrator*.plist
launchctl jobs containing codex/integrator
Git hooks or core.hooksPath references to codex-integrator
existing codex/integration worktrees/branches
```

Print:

```text
FOUND / NOT FOUND / UNKNOWN
```

For each found component, explain whether it can conflict with `sesh-integrator`.

Do not disable anything automatically.

### 14.1 `reconcile`

`seshx reconcile` is read-only by default. For each selected registered
repository it compares staging and target ancestry and finds recorded
`succeeded` integrations absent from the target. It offers a fast-forward only
when the target is an ancestor of staging, the staging head is an exact recorded
successful integration commit, and every missing recorded integration is in
that history. Divergence, staging-behind ambiguity, and unrecorded staging heads
are refused. `--apply` uses the normal checked-out-target synchronization and
atomic expected-old promotion path. It never merges, resets, deletes, or pushes.

## 15. Failure / Sleep Behavior

The tool is intentionally one-shot.

If the Mac sleeps while a one-shot integration is running, the process may pause and resume after wake.

If the process dies:

- session and ready metadata were already persisted
- the lock metadata identifies the interrupted process
- `status` should surface the state
- a later retry must inspect Git merge state before taking action

Do not blindly restart a merge over an existing unresolved merge state.

## 16. Acceptance Criteria

The MVP is ready when disposable repo tests prove:

1. `begin` records a clean session snapshot.
2. Source validation can block integration.
3. `integrate` captures exact ready commit.
4. A clean merge succeeds.
5. Two simultaneous integrations serialize via the lock.
6. Later integration sees the first integration's changes.
7. Session timing appears in conflict context.
8. Start time never automatically decides precedence.
9. A conflict can be resolved through a fake Codex executable.
10. Failed conflict resolution becomes `needs_review`.
11. Integration validation failure is not committed.
12. Source worktrees are untouched.
13. Old daemon components are only audited, never silently removed.
14. Post-integration commands run from the checked-out target worktree only after promotion.
15. A post-integration failure preserves the promoted commit and command result.
16. `doctor` reports both ready and actionable not-ready states without mutation.
17. Setup runs before session creation and before integration validation.
18. Auto-configured setup failure does not block `begin`; explicit setup failure does.
19. A preserved conflict can be resolved by the current session and completed with `resume`.
20. A tracked baseline-inaccessible path remains safely excluded when sandboxed
    Git reports only a scoped permission warning plus a raw deletion and omits
    the path from porcelain status.
21. The bundled workflow and global guidance are CLI-first and create a managed
    source worktree from an ordinary checkout without relying on application
    mode metadata.
22. Without a global target policy, the effective target defaults to
    `defaultBranch` and supports a per-repo override.
23. Success is recorded only after exact validated-commit promotion.
24. Clean checked-out targets synchronize; dirty, inaccessible, or rewritten
    targets preserve `promotion_pending` state, and a target that moved forward
    is re-integrated with bounded retries.
25. Historical missing promotions are audited and only explicit safe
    fast-forwards are applied.
26. A configured global target applies automatically to existing and new
    registrations without overriding explicit repository targets, switching a
    user checkout, or pushing a branch.
27. Shared/exclusive validation resources serialize only conflicting commands
    across concurrent sessions.
28. Transient validation failures use bounded retry, preserve exhausted state,
    and resume against the unchanged integration snapshot.
29. Sessions waiting together are validated once as a batch; conflicting
    members integrate alone, failing members are isolated so passing members
    still promote, the cap and per-repository disable are honored, and
    coordinators without batching keep integrating one session at a time.

## Session task tracking

A session may have an ordered `tasks` array and `tasksUpdatedAt`. Each task has a
stable positive numeric ID, title, optional description, status, optional reason,
and `createdAt`/`updatedAt` timestamps. Missing tasks means an empty checklist;
legacy sessions require no migration. New tasks default to `pending`. Other
states are `in_progress`, `completed`, `blocked`, and `skipped`. At most one task
may be in progress. Blocked/skipped states require a non-empty reason. Agents
explicitly maintain the checklist through `tasks list/add/update/move`; no
background observer infers activity. Reordering never changes IDs and removal
is represented by skipping with a reason, preserving completed/skipped entries.

Task changes atomically update the session JSON under a short per-session record
lock. Lifecycle writes share the lock and retain the latest checklist rather
than overwriting it with a stale snapshot. The lock waits at most five seconds
and never reclaims unknown owners. Task state does not change integration status,
Git contents, validation evidence, promotion gates, or rollout requirements.

The dashboard shows current task and completed/total count in session rows. Its
selected pane keeps the title and status pinned, shows the next action first,
and places the full checklist after session details. It provides wrapping,
independent keyboard scrolling, and a separate footer labeling the visible line
range and remaining content above or below.
Tab changes pane focus; arrows, Page Up/Down, and Home/End navigate the focused
area. Narrow terminals open full details with Tab/Enter. Refresh and selection
changes preserve per-session detail offsets, clamped to the available content.

### No-change completion

`finish --no-changes --summary "..." [--session <id>] [--satisfied-by <id>]`
closes an active session as `no_changes` only when its source branch and commit
still match begin, its observable working-tree baseline is unchanged, no merge
or integration/recovery state exists, and every recorded task is completed or
skipped. Persist `closedAt`, `completionSummary`, and optional
`satisfiedBySessionId`. The referenced session must be successfully promoted in
the same repository and its exact source commit must be an ancestor of the
current source. Preserve its PR/rollout obligations without copying commit
promotion claims into the new session. Serialize final verification and storage
with task edits and reject stale lifecycle writes that would reopen it.

The dashboard treats `no_changes` as finished for filters and action gating.
Skipped progress is explicit; all-skipped tasks alone are not session completion.
No Git or source-file changes occur. Dependencies continue to require a
successfully integrated session. Guidance requires explicit no-change completion
before the agent's final response; finishing a terminal conversation is not a
session-state event.

### Session activity heartbeat

A session may have an optional `lastActivityAt` timestamp. Lifecycle saves
(`begin`, `commit`, `validate`, `integrate`, `resume`, `finish`, `restore`,
`reconcile --apply`) and checklist mutations set it under the per-session
record lock. A lifecycle save from a stale snapshot records new activity, while
bookkeeping saves keep the stored value rather than the snapshot's. Read-only
commands (`status`, `tasks list`, `sessions audit`, `dashboard`, `incident`,
`doctor`) and lazy indexing of legacy records never set it, so the field reflects
work rather than observation.

Idle calculations use the later of `lastActivityAt` and `tasksUpdatedAt`, then
`startedAt`, then the source worktree modification time. Legacy records are not
backfilled. The field does not change the state contract: older coordinators
parse records without field validation and rewrite them whole, so they keep the
heartbeat without refreshing it.

### Abandoning sessions

`abandon --session <id> --reason "..." [--include-unsaved]` prints the
session's audit bucket and evidence, then closes an `active` session as the
terminal status `abandoned`. It refuses lifecycle statuses, recorded
integration or recovery state (ready/staging/promoted commits, lock wait,
conflict, recovery phase or bundle, local target recovery), the `lifecycle`
audit bucket, a held repository lock or present session record lock, and,
without `--include-unsaved`, the `unsaved` bucket or an incomplete inspection.
Under the session record lock it re-reads and re-audits the record (ignoring
the lock it holds itself) and refuses when the status, heartbeat, checklist
time, lifecycle state, bucket, worktree/branch heads, uncommitted paths, commit
counts or lock facts differ from the shown audit. It persists `abandonment`
(`abandonedAt`, non-empty single-line `reason` of at most 500 characters,
`previousStatus`, `bucket`, `evidence`, optional `includedUnsaved`) and leaves
`lastActivityAt` unchanged. Only the session record and its indexes change.

`abandon --all [--repo <path>] [--idle-days <n>] [--bucket <list>]
[--include-unsaved] [--apply --reason "..."]` audits the matching unfinished
sessions read-only and previews which it would close: the `empty`, `delivered`
and `corrupt` buckets by default, `--bucket` choosing among those and
`unsaved`. `unsaved` requires `--include-unsaved`, which must not contradict an
explicit `--bucket` list; `lifecycle` and `other` are never selectable.
Sessions in a selected bucket that the single-session form would refuse, or
whose coordinator contract is incompatible, are listed as left alone. Without
`--apply` nothing is written. With `--apply` and a required reason, each
selected session is abandoned in turn with its shown record and audit as the
preview, so the same record-lock recheck applies, and `--include-unsaved` is
granted only to sessions the shown audit required it for. A present session
record lock is skipped without waiting. Refusals and errors skip that session
and the batch continues; the command reports closed and skipped sessions and
exits 1 when any were skipped. The batch form performs no runtime-wide
compatibility preflight; compatibility is checked per session.

`restore --session <id>` returns an abandoned session to its `previousStatus`
(only `active` is supported), appends the abandonment with `restoredAt` to
`abandonmentHistory`, and records activity. It refuses when another unfinished
session uses the same worktree path.

Abandoned sessions are excluded from `unfinished` (uninstall deferral,
compatibility preflight, worktree-location changes, adoption reports) and from
`sessions audit`. Stale lifecycle saves, heartbeats and checklist edits never
reopen or modify them, and nothing but `abandon` sets the status. `status` lists
them in a separate section; both dashboards show them only under an Abandoned
filter with actions disabled. The status needs no state-contract change: older
coordinators treat it as an unknown unfinished status, display it, defer
uninstall for it, and match only their known statuses for mutation, so they
neither crash on nor reopen it.

## Central delivery policy and machine-readable output

General features for automation that runs many repositories through `seshx`.
The canonical formats are in
[docs/configuration.md](docs/configuration.md#central-delivery-policy) (policy
file and recorded rule) and
[docs/commands.md](docs/commands.md#machine-readable-output) (status and error
documents); this section states the requirements.

Policy file `sesh-integrator/delivery-policy@1`: required `defaults` with
`targetBranch`, `promotion` (the existing `PromotionConfig`, normalized with
`mode` `shared-target`, `productionBranch` `main` and `remote` `origin`) and
`completion` (`local`, `target-pushed`, `production-merged`); optional
`version`; optional `repositories` keyed by lowercase GitHub `owner/name`,
whose entries replace whole top-level fields (no deep merge). Unknown fields
are errors. Every resolved rule must be consistent: `promotion.type: none`
requires `completion: local`; `session-branch` mode forbids `target-pushed`;
`productionBranch` differs from `targetBranch`. Validation is a small strict
validator without new dependencies.

`begin`:

- selects `--policy-file`, else global `deliveryPolicyFile`, else no policy;
  a selected file that is missing/unreadable (`policy_missing`) or invalid
  (`policy_invalid`) fails before any change
- identifies the repository from the configured fetch URL of the default
  promotion remote, else `origin` (GitHub https, `git@` or `ssh://` forms);
  otherwise fails with `repository_unidentified`; entries fall back to
  `defaults`
- records the resolved rule as `delivery` (`version`, `sha256`, `repository`,
  `targetBranch`, `promotion`, `completion`, `source`) with the SHA-256 of the
  file bytes read, and sets the session target; a target equal to the staging
  branch fails with `policy_conflict`
- creates a missing policy target like a global default target
- marks delivery sessions with coordinator state contract 2 so earlier
  coordinators refuse them; this build accepts contracts 1 and 2

`integrate`, `resume` and the other source lifecycle commands replace the
repository's `targetBranch` and `promotion` with the recorded rule. Omitted
reviewers and assignees fall back to global `defaultPromotion`. Policy changes
affect new sessions only. sesh-integrator records `completion` but does not
evaluate it.

`begin --sync-target`, before the worktree is created and under the repository
integration lock, fetches `<remote>/<targetBranch>` (remote from the effective
pull-request promotion, else `origin`) and moves the local target only by
fast-forward: an unchecked-out ref by an atomic expected-old `update-ref`
(creating it when absent), a clean checked-out target worktree by
`merge --ff-only` in place. Results `fast-forwarded`, `up-to-date`,
`local-ahead` and `no-remote-branch` (also when the remote is not configured)
continue. `target_diverged`, `target_dirty` (only when the target must move)
and `fetch_failed` fail with nothing changed. It never resets or forces.

`seshx restore-target [--policy-file <path>] [--json]` (BYT-417) puts a
diverged local target back on its remote tip only when nothing would be lost.
It refuses while any process holds the repository lock, fetches the tip
through a private ref, and refuses unless every local-only commit is on the
remote by patch ID, reachable from a session branch or a `refs/codex-handoff/`
or `refs/sesh-integrator/` recovery ref, or a two-parent merge of such commits
whose tree is exactly their clean merge. It writes
`backup/<branch>-<short-sha>` first, then moves the ref with an expected-old
`update-ref`; a clean worktree holding the target is detached and checked back
out, a dirty one is refused. It never resets, forces or deletes. Its
`sesh-integrator/restore-target@1` document lists the local-only commits and
where each is kept, and the sessions whose promoted or integrated commit is no
longer on the target. Withdrawing a rejected promotion before a replay uses the
same clean-checkout move.

`begin --json` and `status --session <id> --json` print exactly one
`sesh-integrator/session-status@1` document on stdout and send human and
relayed child output to stderr; `begin` adds `sync` only with `--sync-target`.
`resumeCommand` is `["seshx", "resume", "--session", "<id>"]` for
`needs_review`, `validation_pending` and `promotion_pending`, else `null`.
Failures print `sesh-integrator/error@1` (`{ error: { code, message } }`) with
a non-zero exit. `seshx policy check --file <path> [--repository owner/name]`
prints the normalized policy or resolved rule with the same error document.
Within `@1`, fields may be added but never removed or retyped.

## Adopting externally written branches

`seshx adopt <branch | pull-request-url>` turns a branch pushed by an agent
that does not run seshx, such as one in a hosted cloud sandbox, into a normal
session. Canonical description: [docs/commands.md](docs/commands.md#adopt).

- It fetches the branch from the effective pull-request remote, else `origin`,
  pins the head commit, and never pushes, deletes or prunes branches. A
  pull-request URL must name an open, same-repository (not fork) pull request
  on that remote's GitHub repository.
- Before creating anything it refuses a missing or protected (target,
  staging, default, production) branch, no shared history, a root commit or a
  merge whose non-first parent the local target lacks, a merge base with
  `<remote>/<target>` or `<remote>/<production>` that the local target lacks,
  and an empty net diff.
- The session starts at the merge base with the target in a new managed
  source worktree and records `adoption` provenance (remote, branch, head,
  optional pull request, base, commit count, adopted commit). The head tree
  becomes one commit through the normal commit path with `Adopted-*`
  trailers.
- Net-diff files that can change what validation runs are flagged, never
  refused: built-in manifest, lockfile, workspace, test/build/lint/typecheck
  configuration, `.claude/settings*.json`, CI workflow and toolchain-pin
  patterns; files named by the registration's setup, source and integration
  validation commands or the root package scripts they run; and the
  registration's optional `validationFilePaths` patterns. The sorted list is
  `adoption.validationFiles` and `adopt.validationFiles` (`[]` when none), is
  shown by human output, `status` and the completion summary, and is counted
  (and, for 10 or fewer, listed) in `Adopted-Validation-Files` and
  `Adopted-Validation-File` trailers.
- Setup, `validate` and `integrate` then run locally as for any session.
  Source validation may narrow or reuse integration checks only when this
  runtime's `validate` passed the exact ready commit; for adopted sessions that
  commit is never the remote head. External validation evidence is never
  read.
- Reruns key on the head commit: an existing non-abandoned session is reported
  or continued, never duplicated, and a newer head of a branch with an
  unfinished adoption is refused. Exit 0 means promoted, 1 refused before a
  session, 2 usage, 3 a session that is not promoted. `--json` prints the
  session status document with `adopt` (`outcome`, `reusedSession`, `error`,
  `validationFiles`),
  or the error document when no session exists.

sesh-integrator owns the cloud-sandbox agent guidance in
`CLOUD_SANDBOX_SNIPPET.md`, one `sesh-integrator-cloud` managed block printed by
`seshx guidance cloud-sandbox`. It is packaged but never installed into local
harness instructions, and it is not a coordinator snapshot asset, so existing
snapshot digests stay valid.

## Coding harness support

`begin --harness codex|claude|antigravity|grok` records the originating harness. Omitted
flags and legacy session records mean Codex. Installation and `doctor --harness`
select the native user skill and global instruction paths documented in README.
All harnesses share the Git lifecycle and nested resolution. Antigravity uses
the neutral incident fallback because plan mode is not enforced read-only.
`nested-agent` selects the session's harness; `nested-codex` is a compatibility
alias. Optional `harnessCommands` overrides executable paths. Shared response
validation and failure preservation apply to every adapter. Installation metadata
lives in `harnesses.json`; bulk refresh and `doctor --installed` cover every
installed workflow. Harness-specific differences must reflect documented CLI
behavior, not exclusive features. Current-session support requires no provider
credentials in seshx.

## Installation continuity and local target recovery

Repository-scoped adoption diagnoses observable dirty work and managed sessions;
Git cannot discover or enroll older conversations. Global setup makes no such
claim. Dirty launch checkout state remains excluded from isolated tasks.

Contract 1 sessions retain coordinator content identity, version, state/recovery
contracts and independent executable/resources under runtime `coordinators/`.
Compatible builds may recover legacy or contract 1 records; unknown contracts
block mutation. Setup/uninstall serialize with enrollment, preserve customized
harness content, and reuse runtime data. Uninstall stops new enrollment but
defers removal while selected harnesses have unfinished sessions. Direct package
removal is outside the tool's control. Recovery assets are not automatically
pruned; reinstall cannot recreate separately deleted runtime or Git data.

Under the repository lock, resume reconciles a normally advanced local target
with the preserved exact integration result in a detached worktree. It preserves
original source/target snapshots, appends immutable local recovery evidence,
uses current-agent conflict resolution, runs full uncached integration validation,
and promotes with expected-old checks and safe target synchronization. One
attempt per resume bounds repeated target movement. Failed validation, conflicts,
and interrupted evidence publication retain recoverable state. Rewritten target
or non-descendant staging history requires ancestry review. Historical reconcile
remains a separate conservative fast-forward audit/apply command.

Other sessions can move staging while a recovery waits, so resume re-reads it
before trusting the recorded staging commit. When the target already contains
the validated result, the session is recorded as integrated through that
promotion without a new commit, the bundle is archived and the stale attempt
stays in recovery history. Staging that moved forward and still contains the
recorded commit restarts reconciliation with full validation. Reconciliation
merges only the target into the validated result, never staging, so work an
older coordinator left unpromoted on staging does not ride along.
Other staging stops for ancestry review.

Promotion recovery also checks ancestry when the live target still equals the
recorded expectation: isolated staging may have omitted a target refreshed
before integration. Resume reconciles the preserved validated result with that
exact target through the same local recovery path, including full uncached
validation and configured PR publication. Rewritten target history and staging
that no longer contains the validated result remain review stops.

After local reconciliation validation fails, an operator may correct and stage
the preserved merge, then run `resume --accept-staged-resolution`. The explicit
option records another immutable resolution snapshot with the original parents,
preserves failed snapshots and evidence, and reruns full uncached validation. It
is restricted to a failed local resolution without a committed result; ordinary
resume still rejects changed trees. Unstaged edits, unresolved conflicts, changed
merge parents, and missing recovery worktrees remain stops.

When the local target has advanced past the target commit of a local
reconciliation snapshot that failed validation, ordinary resume rebuilds rather
than replaying that snapshot: the stale attempt moves to recovery history, a new
detached recovery worktree merges the current target into the preserved
validated result, and full uncached validation runs. The attempt records
`rebuild` (`previousTargetCommit`, `targetCommit`, `rebuiltAt`), reported in
resume output and as `session.localTargetRebuild` in JSON status. Rebuild
conflicts stop for current-agent resolution with the previous worktree kept. An
unchanged or rewritten target, a committed result, or
`--accept-staged-resolution` keeps the existing snapshot behaviour.
