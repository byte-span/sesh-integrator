# Repository configuration

[Back to the README](../README.md)

Commands below run from the repository root unless stated otherwise.

- [Named checks](#named-checks)
- [`register`](#register)
- [Moved checkouts](#moved-checkouts)
- [Integration batching](#integration-batching)
- [Optional pull-request promotion](#optional-pull-request-promotion)
- [Stable default branch with a development target](#stable-default-branch-with-a-development-target)
- [Reusing source validation when the target moves](#reusing-source-validation-when-the-target-moves)
- [Shared settings and registrations (`include`)](#shared-settings-and-registrations-include)
- [Layered configuration (`config apply`)](#layered-configuration)
  - [Checking layer files (`config check`)](#checking-layer-files)
- [Central delivery policy](#central-delivery-policy)

### Named checks

Commit `checks.json` at the repository root. Run `seshx draft-checks` there to
print a proposal from Node scripts, Python manifests, Cargo.toml, go.mod or
Makefile targets. Review the tools and arguments before saving. The command
doesn't run checks or write a file. Validation never runs detection.

Source validation reads `checks.json` from the source worktree. Integration
reads it from the merged tree. A separate delivery step that reads the base
branch will use the old plan until the change merges. If the logged command
differs from the proposed mapping, check which tree and coordinator supplied
the plan before retrying against the updated base.

For Node, run two independent checks together and build after both pass at integration.

```json
{
  "checks": {
    "lint": ["npm", "run", "lint"],
    "test": ["npm", "test"],
    "build": ["npm", "run", "build"]
  },
  "source": [["lint", "test"]],
  "integration": [["lint", "test"], "build"]
}
```

For Python, run the formatter first and then tests.

```json
{
  "checks": {
    "format": ["python", "-m", "ruff", "format", "--check", "."],
    "test": ["python", "-m", "pytest"]
  },
  "source": ["format", "test"],
  "integration": ["test"]
}
```

For Make, give a target a descriptive progress label.

```json
{
  "checks": { "verify": ["make", "check"] },
  "source": ["verify"],
  "integration": ["verify"]
}
```

Use a nonempty name for each executable and argument list. Each string is one
argument, with no implicit shell. Included registrations can use their layer's
`{{variable}}` placeholders in arguments. Both phase lists are required.
At least one must contain a check. Each name can appear once per phase.
Groups run in order. Only nest names together when concurrent execution is safe.
Existing preparation, queue and cache rules still apply.

Optional `linux` lists check names that need POSIX APIs. On Windows hosts each
runs as `wsl.exe --cd <tree> --exec <command>` in the default WSL2 distribution,
which needs the tools and a checkout it can read. Other platforms run them
unchanged. Each name must be a defined check.

#### Test progress

Every test check should report a test count while it runs, so live progress
can say how far it is ("118/240 tests finished"). seshx recognises common
runners from their output by itself. Add a `progress` entry for a check when
its command doesn't show the runner (a wrapper script, `make test`) or the
output can't tell. A declaration wins over detection. `seshx draft-checks`
fills it in for runners it can see, and `seshx doctor` and `seshx validate`
warn about test checks with no way to report counts.

```json
{
  "checks": {
    "test": ["make", "test"],
    "lint": ["make", "lint"]
  },
  "progress": {
    "test": { "runner": "unittest" },
    "lint": { "runner": "none" }
  },
  "source": ["lint", "test"],
  "integration": ["test"]
}
```

Fields of a `progress` entry, keyed by check name:

- `runner`: one of the runners below, or `none` for a check without tests
  (it also silences the warning).
- `total`: a regular expression whose first group is the total, for output
  that prints it up front, such as `"^Found (\\d+) tests"`.
- `finished`: a regular expression matching one finished test, or whose first
  group is the finished count. With a `runner`, it replaces the runner's own
  count.
- `unit`: `tests`, `files` or `packages`, when the default is wrong.

An entry needs a `runner` or a `finished` pattern. Counts are reported only:
a check whose output matches nothing still runs and passes as before.

| `runner`    | Command                        | What it counts                                                  |
| ----------- | ------------------------------ | --------------------------------------------------------------- |
| `vitest`    | `vitest run`                   | Finished test files; the total comes in the summary             |
| `jest`      | `jest`                         | Finished test files; the total comes in the summary             |
| `pytest`    | `python -m pytest`             | Tests against `collected N items`, total up front               |
| `unittest`  | `python -m unittest -v`        | `... ok` lines; total from `Ran N tests` at the end             |
| `node-test` | `node --test`                  | Spec reporter `✔`/`✖` lines; total from `ℹ tests N`             |
| `bun`       | `bun test`                     | `(pass)`/`(fail)` lines; total from `Ran N tests across` at end |
| `cargo`     | `cargo test`                   | `test x ... ok` lines against each binary's `running N tests`   |
| `go`        | `go test ./...` (`-v`/`-json`) | Top-level tests with `-v` or `-json`, else finished packages    |
| `tap`       | Any TAP reporter               | `ok N` lines against the `1..N` plan                            |

Without `-v`, Python unittest prints only dots and its total at the end, so
add `-v` to count while it runs. One example per runner:

```json
{
  "progress": {
    "web": { "runner": "vitest" },
    "app": { "runner": "jest" },
    "py": { "runner": "pytest" },
    "py-legacy": { "runner": "unittest" },
    "node": { "runner": "node-test" },
    "bun": { "runner": "bun" },
    "rust": { "runner": "cargo" },
    "go": { "runner": "go" },
    "tap": { "runner": "tap" },
    "custom": {
      "total": "^Running (\\d+) cases",
      "finished": "^CASE \\S+ (?:PASS|FAIL)"
    }
  }
}
```

seshx also keeps how long each check's recent passed runs took on this worker
and shows the usual duration beside the running step; see
[Live progress](progress.md#usual-duration).

Optional `tiers` use the first entry whose paths cover every changed file.
For example, `{"name":"tests","paths":["tests/**"],"source":["test"],"integration":["test"]}`
inside the tiers array selects only tests. Empty lists can explicitly exempt
a narrow tier. Queue bypass, direct integration and target-move reuse still
require registration policy with matching tier name and paths.

The file replaces validation commands and tiers for that tree. Setup and
post-integration stay registered. Without the file, registered commands,
including those captured by `register --auto-config` from `handoff:*`, still
apply. Invalid files fail validation. If neither source provides checks,
add the file or register commands before retrying.

### `register`

Run once for each repository:

```bash
cd ~/Developer/my-project
seshx register
```

Registration records the real Git common directory, branches, and central
setup/validation commands. Re-registering updates requested empty command lists
rather than adding a duplicate.

Pass `--auto-config` to detect setup commands plus safe root `package.json`
validation scripts. It works during initial registration and for an existing
registration:

```bash
seshx register --auto-config
```

Setup detection prefers an executable `scripts/bootstrap`, `scripts/setup`, or `bin/setup`.
Otherwise it recognizes pnpm, Yarn, npm, Bun, uv, Poetry, Cargo, Go modules,
Bundler, Composer, and Mix lockfiles. For JavaScript projects it also detects
`format:check`, `typecheck`, `lint`, and `test` for source validation, then adds
`build` for integration validation. It ignores scripts such as end-to-end
tests, deployment, and release commands. Existing non-empty command lists are
never replaced.

Repositories can opt into explicit aggregate scripts. `handoff:source` and
`handoff:integration` override the detected validation lists, while
`handoff:post-integration` is the only package script automatically selected
for post-integration work:

```json
{
  "scripts": {
    "handoff:source": "pnpm format:check && pnpm typecheck && pnpm test",
    "handoff:integration": "pnpm handoff:source && pnpm build",
    "handoff:post-integration": "node scripts/notify-integration.mjs"
  }
}
```

Auto-configuration never executes the detected scripts. It only writes their
argument arrays to `~/.sesh-integrator/config.json`. If no supported scripts are
found, registration still succeeds and reports that the command lists remain
unconfigured.

For an unknown ecosystem, provide one or more argument arrays once during
registration:

```bash
seshx register --setup-command '["make","bootstrap"]'
```

Edit `~/.sesh-integrator/config.json` to add validation and conflict settings. Commands are argument arrays and are never passed through a shell:

```json
{
  "lockWaitSeconds": 900,
  "codexCommand": "codex",
  "conflictResolutionMode": "current-session",
  "defaultPromotion": {
    "reviewers": ["example-user"],
    "assignees": ["example-user"]
  },
  "repositories": [
    {
      "path": "/Users/you/Developer/my-project",
      "gitCommonDir": "/Users/you/Developer/my-project/.git",
      "defaultBranch": "main",
      "integrationBranch": "sesh-integrator/integration",
      "targetBranch": "main",
      "promotion": { "type": "none" },
      "gpgProgram": "/Users/you/.local/bin/codex-gpg",
      "setupCommands": [["corepack", "pnpm", "install", "--frozen-lockfile"]],
      "setupCommandPolicy": "advisory",
      "validationCache": "session",
      "sourceValidationCommands": [
        {
          "parallel": [
            ["pnpm", "typecheck"],
            ["pnpm", "test"]
          ]
        }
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
      "conflictInstructions": "Preserve compatible intent and follow repository AGENTS.md."
    }
  ]
}
```

`integrationBranch` is internal staging. `targetBranch` is the final local
destination and may be omitted; omission is backward compatible and resolves
to the registered `defaultBranch`. Existing `integrationBranch` values keep
their staging meaning. An explicit `targetBranch` equal to `integrationBranch`
is supported as a legacy-style opt-in, but then there is no separate final ref
and that branch cannot already be checked out in another worktree. No branch is
pushed unless pull-request promotion is explicitly configured.

`validationFilePaths` is an optional list of extra path patterns (the
validation tier `paths` syntax) for files that can change what validation
runs, such as `["tools/ci/**", "config/test.env"]`. [`seshx adopt`](commands.md#adopted-validation-files)
flags adopted changes to them beside its built-in patterns; nothing else reads
it. `seshx config check` and every command reject a value that is not a list
of non-empty strings.

### Moved checkouts

Registrations and integration worktrees follow the repository's Git folder
path. After you move a registered checkout (for example
`mv ~/code/old-name ~/code/new-name`), run
`git -C <new path> worktree repair`, then use seshx at the new path as usual:

- `register`, `begin`, `commit`, `validate`, `integrate` and `resume` update a
  local registration whose folder is gone when worktrees seshx created for it
  now belong to this repository. Settings and an opt-out are kept, and the
  previous `config.json` stays in `config-history/`. If the new path is already
  registered (for example by an include), the old entry is removed instead.
- `integrate` moves the integration worktree left under the old folder's ID
  (`worktrees/<old id>`) to this repository's ID when it is clean, unlocked and
  not needed by an unfinished session or a held integration lock. Otherwise it
  stops, names the reason and changes nothing; fix that and rerun `integrate`.
- `status` shows `Moved registration` or `Stale registration` lines before
  anything changes.

When several old registrations match, or no worktree proves the move, adopt one
explicitly from the new checkout:

```bash
seshx register --moved-from ~/code/old-name
```

It refuses when the old folder still exists, the new path is already
registered, or none of the commits the old sessions recorded exist here.
Unfinished sessions that began at the old path are never moved or edited;
inspect them with `seshx status --session <id>` and close any you no longer need
with `seshx abandon --session <id> --reason "..."`.

### Integration batching

Integration validation runs while the repository lock is held, so sessions
that finish together used to be validated one after another. With batching,
the next lock holder (the batch leader) merges every waiting session into one
candidate, validates it once and promotes it. Batching is on by default:

```json
{
  "integrationBatching": { "enabled": true, "maxSessions": 8 },
  "repositories": [
    {
      "path": "/Users/you/Developer/my-project",
      "integrationBatching": { "enabled": false }
    }
  ]
}
```

| Key           | Meaning                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| `enabled`     | `false` integrates one session at a time. Default `true`.                    |
| `maxSessions` | Sessions in one candidate, including the leader: an integer 1-64. Default 8. |

The global `integrationBatching` sets defaults; a repository's
`integrationBatching` overrides them key by key. Invalid values or unknown
keys stop every command with a configuration error. `maxSessions: 1` also
turns batching off.

**Who joins.** A session joins only while its own `integrate` process waits
for the lock on this machine and its dependencies have succeeded. It must
target the same branch with the same promotion settings as the leader, and
have no earlier integration attempt (recovery bundle, preserved merge or
staged commit). The oldest ready sessions join first, up to the cap; the rest
wait for the next lock holder.

**What happens.** Under the lock, the leader:

1. Merges each member's exact `readyCommit` in ready-time order (then session
   ID) with Git plumbing. Each merge is an ordinary
   `Integrate <session>: <task>` merge commit on top of the target.
2. Leaves out a member whose merge conflicts. That session integrates alone
   after the batch and gets the normal conflict prompt and `resume` flow.
3. Validates the combined commit once in a detached batch worktree
   (`worktrees/<repo-id>-batch`). It runs setup, then the strictest selection
   any member needs: a shared validation tier when every member selected the
   same tier and the combined paths still match it, otherwise the full
   integration commands. A shared tier marked `bypassBuildQueue` runs without
   a build queue slot; the full commands always queue.
4. Advances staging with an expected-old check, then promotes the target with
   the usual expected-previous-target check, post-integration commands and
   pull-request promotion.

Every member records the shared staging and promoted commit, keeps its own
completion summary, rollout classification and follow-ups, and gets its own
recovery bundle. A waiting `integrate` names the batch it joined and does not
time out while the leader works on it. When the batch resolves the session,
the process exits with that session's completion summary instead of
integrating again.

**When combined validation fails**, no member is promoted on that tree. The
leader splits the members into halves and validates each half on its own,
recursively. A single remaining session is integrated alone through the
normal path, so passing sessions still promote and only a session that fails
alone becomes `validation_pending`, with the usual preserved state for
`resume`. A half whose combined tree already failed in this batch is split
again without rerunning it.

**When promotion is blocked** (for example a dirty checked-out target), every
member of the validated candidate becomes `promotion_pending` with the same
staged commit, and the leader stops batching. Run `seshx resume` for each
member as usual; the first promotes the commit and the rest find it promoted.

**Older coordinators** neither lead nor join batches, ignore the
`integrationBatching` keys, and keep integrating one session at a time.
Sessions that older coordinators run never advertise themselves to a batch
leader. Member records use the same fields and recovery bundles as a single
integration, so the session state contract does not change.

If a batch leader stops while holding the lock, the lock stays in place for
manual inspection as before. After it is cleared, members rerun
`seshx integrate`; a claim left without a result is released under the lock.

#### Batches and validation reuse

A combined batch tree never equals any member's source-validated tree. Batch
validation therefore runs every selected command, without session,
repository-cache or source-result reuse. The
[`reuseSourceValidationOnTargetMove`](#reusing-source-validation-when-the-target-moves)
opt-in does not apply to a batch candidate either: every other member's
changes count as target movement, so the strictest selection runs in full.
Sessions integrated alone (a conflicting member, a member isolated after a
failed combined validation, or a leader with no waiting sessions) follow the
normal single-session rules, including that opt-in.

### Optional pull-request promotion

Remote promotion is disabled by default. To turn a successful local `dev`
handoff into a review-ready `dev` to `main` PR, configure:

```json
{
  "targetBranch": "dev",
  "promotion": {
    "type": "pull-request",
    "productionBranch": "main",
    "remote": "origin",
    "reviewers": ["platform-team"],
    "assignees": ["release-owner"]
  }
}
```

After local promotion and post-integration checks pass, `sesh-integrator` performs
a normal non-force push, reuses an existing open PR for the same branch pair or
creates a ready-for-review PR, requests configured reviewers, and adds configured
assignees. Omit
`productionBranch` to use `defaultBranch`, omit `remote` to use `origin`, and
omit `reviewers` when CODEOWNERS or another GitHub policy assigns reviewers.
The remote step requires authenticated `git` and `gh` access. Failures remain
resumable with `seshx resume`.

In shared-target mode, a non-fast-forward push caused by an advanced remote
target is recovered automatically. The tool fetches the exact remote target,
merges it into the validated staging integration, runs full integration
validation again, retries the normal push, and only then moves the local target
to the rebuilt commit and runs post-integration checks there. One run makes at
most three such attempts. Conflicts are preserved for `seshx resume`;
validation failures, ambiguous ancestry, and continued remote movement stop
safely. The fetched commit is persisted so interrupted recovery is resumable.
A session whose attempts ran out keeps its validated work: each `seshx resume`
catches up with the newest remote target, revalidates and pushes again, with
three new attempts. `remoteRecoveryAttempts` counts them over the whole session.

#### Taking turns on a shared target

Deliveries from several machines to one target take turns, so a slow validation
does not lose every race. After its first rejected push a delivery takes the
turn, and other deliveries wait before they push until it has landed or stopped.

- The turn is the remote ref `refs/sesh-integrator/turns/<target>`. It is not a
  branch, it only moves by normal fast-forward pushes, and its commits hold the
  session ID and no new files. Repository pre-push hooks run for it too.
- One run waits at most `lockWaitSeconds` in total for other deliveries, then
  continues without waiting. It holds the repository lock meanwhile.
- The holder renews its turn every minute. A turn not renewed for five minutes,
  as after a crash, is released by the next delivery that waits for it.
- People, other tools and older coordinators do not wait for turns; the attempts
  above cover them. If the remote refuses the ref, the tool warns and continues
  without turns.

The local target never holds unpushed replay work. When the first push is
rejected, the target (and the staging branch, when it holds the same commit) is
moved back from the session's unpushed promotion to the commit it held before,
which the remote already contains. The withdrawn commit stays the session's
validated commit and is kept under
`refs/codex-handoff/withdrawn/<session-id>/<commit>`; the session records it in
`withdrawnLocalPromotions`. A failed, interrupted or abandoned replay therefore
leaves the target where a later session can fast-forward it. A target checked
out in a clean worktree moves too: the worktree is detached, the ref moves
against its old value, and the branch is checked back out. A dirty or busy
checkout is never touched; the tool warns and leaves the target, and
[`seshx restore-target`](commands.md#restore-target) restores it once that
checkout is clean.

Recovery always replays in the session's own detached worktree under
`recovery-worktrees/<session-id>/`: its local-target recovery worktree when
that is still clean at the validated commit, or a new `remote-*` worktree
created there. The shared integration worktree and any merge in it are never
reset, cleaned or aborted, and the staging branch is advanced only when no
worktree has it checked out; otherwise it fast-forwards to the promoted target
at the next integration.

### Recovering a target left diverged by an unpushed replay

Older coordinators moved the local target to a replay before pushing it, so a
replay that then failed validation left the target diverged from the remote.
Every later integration stopped with "history was replaced or diverged".

`seshx integrate` now recovers this by itself. When the fetched remote does not
contain the local target, it looks for an unfinished session (not `succeeded`
and never pushed) that records the target's commit as its promoted or
integrated commit. If every commit the remote lacks is that session's own work,
the tool keeps the commit under `refs/codex-handoff/withdrawn/...`, restores the
target to the remote tip, records the restore on both sessions and continues.
The output names the session. That session keeps its work; resume it to
replay on the newer remote.

Nothing is restored, and integration stops naming the session, when the target
also carries commits that are neither the session's nor on the remote (a real
rewrite), or when the worktree that has the target checked out is dirty. In the
second case, commit or clean that checkout without discarding work and run the
same command again. A diverged target that no session owns is still refused as
rewritten remote history.

`begin --sync-target` and `catch-up --sync-target` never restore a target:
they fail with `target_diverged`. Run
[`seshx restore-target`](commands.md#restore-target) to restore it whenever
nothing would be lost, including targets no unfinished session records.

When a replay's validation failed, `seshx resume` fetches the remote target
again. If it still points at the replayed commit, the preserved merge is
revalidated unchanged. If it moved on to a descendant (for example with a fix
for the failure), the replay is rebuilt on the newer target in a new `remote-*`
worktree and fully validated, then promotion continues. The failed merge stays
untouched in its worktree, the refresh is recorded in the session's
`remoteRecoveryRefreshHistory`, the output names both commits, and it does not
count toward the run's three recovery attempts. A target that does not descend from
the replayed commit, or a rebuilt merge that conflicts, stops with
`needs_review` naming both commits; resolve and stage a conflict in the new
worktree, then resume.

A session that stopped with "Integration worktree is not in the exact clean
validated state ...; refusing remote recovery" under an older coordinator keeps
its validated work. Install a coordinator with this behavior, then run
`seshx resume --session <session-id>` with it from the session's source
worktree. Nothing in the shared worktree needs to change first.

The shared target is fetched while holding the repository integration lock,
immediately before the integration baseline is recorded. A normal remote
fast-forward is incorporated into that baseline. If the remote moves again,
the exact combined result is rebuilt and fully revalidated before each bounded
non-force push retry. A remote tip that is not descended from the locked
baseline is treated as replaced history and stops with a diagnostic; the tool
never force-pushes through it.

Protect shared target branches on the hosting provider: prohibit force pushes
and branch deletion, and require updates to remain fast-forward-compatible.
These settings are part of the reliability contract for automatic shared-target
promotion; rewritten history always requires manual inspection.

This is the backward-compatible shared-target mode. Its explicit spelling is
`"mode": "shared-target"`; omitting `mode` behaves identically.

For an independent PR for every completed session, configure
`"mode": "session-branch"`. That mode pushes the exact recorded source commit
to the session's source branch and opens a PR from it to the production branch.
Multiple session PRs may remain open concurrently. A retry reuses only an open
PR whose head and embedded session marker belong to that same session, and
never edits another session's PR.

```json
{
  "targetBranch": "dev",
  "promotion": {
    "type": "pull-request",
    "mode": "session-branch",
    "productionBranch": "main",
    "remote": "origin",
    "reviewers": ["platform-team"],
    "assignees": ["release-owner"]
  }
}
```

Both modes use normal non-force pushes and never merge, close, delete, or
force-update remote branches or PRs. Before pushing, the tool validates branch
names, the configured remote, `gh` authentication, remote base existence, and
that base and head commits differ. `status` reports the mode and saved PR URL;
`doctor` checks remote-promotion readiness.

To apply participants to every repository that already uses pull-request
promotion, set global defaults once:

```json
{
  "defaultPromotion": {
    "reviewers": ["example-user"],
    "assignees": ["example-user"]
  }
}
```

Per-repository `reviewers` and `assignees` override their corresponding global
lists. Set either repository list to `[]` to disable that default for one
repository. These defaults do not enable remote promotion by themselves.

### Stable default branch with a development target

Some repositories keep `main` as the default and stable branch while agents
work on `dev`. For that workflow, keep the detected `defaultBranch` unchanged
and set an explicit target in `~/.sesh-integrator/config.json`:

```json
{
  "defaultBranch": "main",
  "integrationBranch": "sesh-integrator/integration",
  "targetBranch": "dev"
}
```

This makes successful handoffs promote locally to `dev`; it does not merge or
push `main`. A separate trusted review workflow can then promote `dev` to
`main`. Apply the same setting to repositories registered before adopting this
branch policy: when `targetBranch` is omitted, the global `defaultTargetBranch`
applies; only when both are absent does it resolve to `defaultBranch` (`main`
in this example).

An explicit per-repository target must already exist locally. For example,
track an existing remote branch or create it from `main` before beginning a
handoff:

```bash
git switch --track origin/dev 2>/dev/null || git switch -c dev main
```

#### Automatic global policy

Set the global `defaultTargetBranch` to make the same policy automatic for both
existing and newly registered repositories. With
`"defaultTargetBranch": "dev"`, target resolution will use this precedence:

1. an explicit repository `targetBranch` override
2. the global `defaultTargetBranch`
3. the repository `defaultBranch`

Changing the global default will immediately affect existing registrations
that omit `targetBranch`; it will not overwrite explicit repository overrides.
Registration and pre-session checks reuse a local `dev`, track
`origin/dev` when available, or create local `dev` from the registered default
branch. They must not switch the user's checkout or create a target from an
unborn default branch. No target branch is pushed automatically.

An older entry that omits `targetBranch` while setting `integrationBranch`
equal to `defaultBranch` or the effective global target is rejected as
ambiguous instead of being silently migrated. Review its history, then
configure a separate staging branch or make the combined target choice
explicit.

`gpgProgram` is optional. When set, `sesh-integrator` applies it only to its
controlled source and integration commit commands. When signing is enabled,
the CLI performs a real in-memory OpenPGP signing preflight immediately before
each commit and refuses to invoke Git if the agent, key, pinentry, or program is
unavailable. Direct-integration merge commits are signed when the effective
`commit.gpgSign` setting is enabled.

Auto-configured setup is `advisory` during `begin`: failure prints a warning but
does not block branch or session creation. Explicit `--setup-command` setup is
`required` and still blocks `begin` on failure. The session records whether
setup succeeded and for which `package.json` and lockfiles. Before validating,
`seshx validate` reruns the setup commands once, through the build queue, when
that install failed, never completed (no `node_modules`) or the manifest or
lockfile changed since; a healthy install is not rerun. Integration runs setup
in its own worktree and retries a failed setup once. When the retry fails too,
the command stops before validating with `Dependency install failed twice`,
the install command, its exit code and its last output lines; fix the install
and rerun the same command. The completion summary reports a retry as
`Dependency install: retried before validation`. The workflow skill
commits the focused change, then runs `seshx validate` against that exact
commit. After the staging branch advances, the CLI promotes the validated
commit and runs `postIntegrationCommands` from the clean worktree checking out
the target branch. Configuring these commands therefore requires exactly one
accessible, clean target checkout. All commands are argument arrays executed
directly without a shell.

Before any non-empty validation plan, `sesh-integrator` infers safe disposable
framework preparation directly from package manifests, including packages
nested in a monorepo. It currently recognizes Next.js type generation,
SvelteKit sync, Nuxt prepare, Astro sync, and React Router type generation. It
skips preparation already present in a package script and does not infer
deployment, migration, release, or source-rewriting generators. A
`package.json` that is empty or not a JSON object, such as one a killed build
left in its output folder, is skipped with a note naming its path. These defaults
apply to existing registrations without additional configuration.

The general validation-scope policy is maintained in the
[bundled workflow reference](../skill/sesh-integrator-workflow/SKILL.md#validation-scope)
and distributed with the installed skill and managed global guidance. Keep
project-specific path lists and meaningful check commands in each registration;
do not duplicate the general workflow in repository instructions. No global
one-size-fits-all path allowlist is imposed on existing registrations.

Validation tiers are evaluated in configuration order. A tier matches only when
every changed path matches at least one of its glob patterns; otherwise the
legacy source/integration lists form the `full` tier. `--auto-config` adds a
documentation-only tier. Re-run registration with `--auto-config` to add it to
an existing repository with no tiers configured.

An explicitly configured tier may set `bypassIntegrationWorktree` to `true`.
The bypass is used only for the exact commit previously checked by
`seshx validate`, and only when the tier has no integration commands and
the repository has no post-integration commands. Under the repository lock, the
CLI uses Git plumbing and atomically advances the staging ref, then promotes
through the normal checked-target safety path. Conflicts or
unsupported Git fall back to the normal integration worktree. A clean,
tool-owned integration worktree may be removed before this update; user
worktrees are never removed.

A tier can also mark quick checks with `bypassBuildQueue` so they skip the
build queue; see [lightweight tiers and setup](#lightweight-tiers-and-setup).

Validation command lists also accept explicit `{ "parallel": [...] }` groups.
Commands within a group run concurrently; groups and ordinary commands still
run in order and any failed member stops validation. Auto-configuration groups
independent inferred checks and adds documentation-only and test-only tiers.

Commands that share finite infrastructure can declare opaque resource keys and
failure behavior without naming a framework or service in sesh-integrator:

```json
{
  "command": ["tool", "check"],
  "resources": {
    "shared": ["environment:read"],
    "exclusive": ["fixture:mutable"]
  },
  "failure": {
    "classification": "transient",
    "maxAttempts": 3,
    "initialBackoffMs": 250,
    "maxBackoffMs": 2000
  }
}
```

Shared holders may overlap; exclusive holders serialize with both shared and
exclusive holders for the same key, including validations in other repositories
and sessions. Multiple keys are acquired in sorted order. Unrelated keys remain
concurrent. Commands default to an unclassified, resumable failure after one
attempt. A non-zero exit is evidence, not a deterministic verdict. A command
declared transient uses bounded exponential backoff; omitted retry values
default to three attempts, 250 ms initial backoff, and a 2 s cap. Legacy
`deterministic` declarations are accepted but treated as unclassified. Once a
command has failed (a transient one after its last attempt), it
[does not run again on the same code](commands.md#repeating-a-failed-validation).

A failed command's record keeps a bounded, redacted tail of its stdout and
stderr, the path of a full redacted log under `<runtime>/logs/validation/`, the
failing test names or first error line, and the build queue load at failure
time. See [failure evidence](build-queue.md#failure-evidence).

#### Rerunning failing files the session did not change

When a session's source or integration validation command fails and every
failing test is in a file the session did not change, seshx reruns only those
test files once before the failure blocks. This applies to every repository's
validation commands:

- The failing tests must be identified with their files (Vitest/Jest `FAIL`
  headings, pytest `FAILED` lines). If any failing test names no file, or any
  file the failure names (tests or failure locations) was changed by the
  session, or may have been because its name fits several files, nothing is
  rerun and the failure blocks as before.
- The rerun is the same command with the failing files appended, so the
  repository's own test runner runs them (`npm` gets `--` first). It runs in
  the same validation turn, build queue slot and resources; never the full
  suite.
- It counts as passed only when it exits 0, reports no failing test and shows
  that it ran every file it was given: it names each one, or its summary says
  exactly that many test files ran and passed (Vitest 4 and later name no
  passing file outside a terminal, only `Test Files  N passed (N)`; Jest prints
  `Test Suites: N passed, N total`). Validation then passes, and each test is recorded
  in the session's `validationReruns` (test, file, first error) and shown as a
  `Flaky test passed on rerun` line in the validation output, `seshx status`
  and the completion summary, so the flaky test stays visible for a fix.
- Otherwise validation fails as before. The failure record describes the first
  run and keeps the rerun's command, outcome, failing tests, first error and
  log under `unchangedFileRerun`.
- When the rerun failed too (source validation), the same rerun command runs
  once more on a clean, disposable checkout of the target tip (the remote's tip
  when it is newer than the local target), after the repository's setup
  commands. The result goes in `unchangedFileRerun.targetCheck` and the
  validation output:
  - `failing-on-target`: the files fail there too, so they are already broken
    or flaky on the target, not caused by this session.
  - `passing-on-target` with `targetMoved: true`: the target has commits the
    session lacks that likely fix them; [`seshx catch-up`](commands.md#catch-up)
    brings them in, and validation runs again in full on the merged tree.
  - `passing-on-target` with `targetMoved: false`: they pass at the session's
    base, so they fail only with this session's change.
  - `unconfirmed` or `not-run` (with `reason`): nothing could be told.

  Validation still fails in every case: the check is evidence for whoever acts
  on the failure, never a reason to pass. Set `targetCheck: false` on a
  repository to turn it off. `seshx status --session <id> --json` reports it
  under `session.validationFailure`.

Combined integration-batch validation does not rerun; a failed batch already
falls back to integrating its sessions one at a time.

#### Repeating the test files a session changed

To catch flaky new or changed tests before handoff, source validation runs the
test files the session changed (paths under a `test`, `tests` or `__tests__`
folder, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `*_test.go`) again,
`changedTestRepeats` times (default 2; 0 turns it off, at most 10), after a
command that ran tests passed. The first, full run is the run under full-suite
load; the repeats run the files on their own, with the same command and the
files appended as for the rerun above.

- Only a command whose output shows a test runner's summary is repeated.
- A repeat that fails naming a failing test in a changed file fails validation
  with `Flaky test: ...`, and the record keeps `changedTestRepeat` (command,
  files, which run failed, failing tests, first error, log). The session's
  agent fixes the test before handing off again.
- A repeat that fails without naming such a test (for example because another
  command's runner owns those files) stops the repeats for that command and
  says so; validation goes on.

`validationCache` defaults to `session`: successful commands are reusable only
for the same Git tree, command fingerprint, platform, architecture, and Node
version and execution environment in that handoff. Set it to `repository` for content-addressed reuse
across sessions and coalesce identical concurrent validation plans, or `off` to
disable reuse. Repository caching requires worktree-independent checks without
required local artifacts or external mutable inputs; see [reuse boundaries](build-queue.md#validation-and-caching). Auto-detected advisory JavaScript
setup is skipped only when its manifest/lockfile fingerprint matches and the
worktree still has its dependency marker. Explicit required setup is never
skipped.

#### Lightweight tiers and setup

A validation tier may set `bypassBuildQueue` to `true` when every command in it
is a quick check, such as a task-register validator or a formatter's `--check`. Its
source and integration commands then start at once instead of waiting behind
builds and test suites in the [build queue](build-queue.md#lightweight-commands).
For quick setup such as a warm-cache `pnpm install --frozen-lockfile`, set the
repository's `setupBypassBuildQueue` to `true`; it covers every
`setupCommands` entry:

```json
{
  "setupCommands": [["corepack", "pnpm", "install", "--frozen-lockfile"]],
  "setupBypassBuildQueue": true,
  "validationTiers": [
    {
      "name": "task-register",
      "paths": ["TASKS.json"],
      "sourceValidationCommands": [["node", "scripts/check-tasks.mjs"]],
      "integrationValidationCommands": [["node", "scripts/check-tasks.mjs"]],
      "bypassBuildQueue": true
    }
  ]
}
```

- **Not for builds, type checks or test suites.** The queue exists to keep
  those from overloading the machine. Leave the option off for any tier or
  setup that compiles or runs tests, and for setup that usually downloads or
  builds dependencies.
- Only an exact tier match bypasses. Mixed changes that select a code tier or
  the full fallback, tiers and setup without the option, inferred framework
  preparation, recovery revalidation and post-integration commands still queue.
- An integration batch bypasses only when it runs a shared lightweight tier
  ([batching](#integration-batching)).
- Values must be `true` or `false`; anything else is a configuration error.
  Older pinned coordinators ignore both keys and keep queueing.
- `setupBypassBuildQueue` is a repository key beside `setupCommands` rather
  than an object form of a setup entry, because older coordinators expect each
  entry to be an argument array and would fail on an object.

### Reusing source validation when the target moves

Integration reuses `seshx validate` results only for the exact tree they
checked. If other work moved the target first, the merged tree differs and
every selected integration command runs again, even when the target moved only
by a `TASKS.json` update. A tier can opt in to keep the source results in that
case:

```json
{
  "name": "task-register",
  "paths": ["TASKS.json"],
  "sourceValidationCommands": [["node", "scripts/check-tasks.mjs"]],
  "integrationValidationCommands": [
    ["node", "scripts/check-tasks.mjs"],
    ["pnpm", "exec", "prettier", "--check", "TASKS.json"]
  ],
  "reuseSourceValidationOnTargetMove": true
}
```

**What the opt-in asserts.** `reuseSourceValidationOnTargetMove: true` states
that changes confined to this tier's paths cannot change the result of any
other validation command, beyond what this tier's own integration commands
check on the merged tree. Opt in only when that holds, for example a task
register that no test, build or lint step reads, with its format checked by
the tier itself. Do not opt in a tier whose paths tests, builds, generators,
packaging or formatters read without the tier checking them, such as
documentation that tests or a repository-wide format check cover, packaged
guidance, or configuration. A tier without integration commands asserts that
its paths need no check at all.

**When it applies.** Integration lists every path that differs between the
session's validated source tree and the merged tree, listing both sides of a
rename. Source results are reused only when all of these hold:

1. The exact ready commit passed `seshx validate`.
2. `validationCache` is not `off`.
3. The session is not in local target recovery (`recoveryPhase` `local_target`).
4. The first tier in configuration order whose patterns match every differing
   path (the rule that selects a session's tier) sets the option to `true`.

Integration then runs that tier's integration commands on the merged tree,
reuses the session's source results for its other selected integration
commands, and runs every command without a source result, such as an
integration-only `build`, on the merged tree. A differing path outside that
tier, a mixed movement, or a matching tier without the opt-in keeps the full
rerun. Reused results are never recorded as results for the merged tree.

**What you see.** `integrate` prints `Source validation reuse:` with the tier
and differing paths, then `Reusing source validation: <command> (target moved
only by <tier> paths)` for each reused command. Otherwise it prints `Source
validation reuse skipped:` and the reason. The session's performance record
under `<runtime>/performance/` stores `integrationSourceReuse` (`exact-tree`,
`applied` or `skipped`), `integrationSourceReuseReason`,
`integrationSourceReuseTier`, `integrationSourceReuseDifferingPaths`,
`integrationSourceReusedCommands` and `integrationSourceReusedCommandList`.

When the session's own tier sets
[`bypassBuildQueue`](#lightweight-tiers-and-setup), the reused plan keeps
skipping the build queue only if the tier whose commands were added sets it
too, or adds no commands; otherwise the plan queues.

Any value other than `true` or `false` stops every command with a
configuration error. Older coordinators ignore the key and rerun the full
plan. [Integration batches](#batches-and-validation-reuse) never use it.

## Shared settings and registrations (`include`)

Machines that share settings can load them from files kept elsewhere, such as
a synced configuration checkout, instead of copying them into every
`config.json`. List the files under the global `include` key, or let
[`seshx config apply`](#layered-configuration) set it:

```json
{
  "include": [
    {
      "path": "/home/you/code/team-config/sesh/shared.json",
      "vars": {
        "codeRoot": "/home/you/code",
        "fnmBin": "/home/you/.local/bin/fnm"
      }
    }
  ],
  "repositories": []
}
```

- `path`: absolute, `~/...` (home directory), or relative to the runtime
  directory.
- `vars`: optional string values for the file's placeholders.
- Any other key in an entry fails that include.

An included file is a JSON object. It may set these top-level settings, with
the same meaning and format as in `config.json`, and a `repositories` list in
the same format as `config.json`'s:

`lockWaitSeconds`, `codexCommand`, `harnessCommands`,
`conflictResolutionMode`, `defaultTargetBranch`, `defaultPromotion`,
`deliveryPolicyFile`, `integrationBatching`

```json
{
  "defaultTargetBranch": "dev",
  "defaultPromotion": { "reviewers": ["you"], "assignees": ["you"] },
  "deliveryPolicyFile": "{{codeRoot}}/team-config/delivery-policy.json",
  "repositories": [
    {
      "path": "{{codeRoot}}/my-app",
      "gitCommonDir": "{{codeRoot}}/my-app/.git",
      "defaultBranch": "main",
      "integrationBranch": "sesh-integrator/integration",
      "setupCommands": [["{{fnmBin}}", "exec", "pnpm", "install"]],
      "sourceValidationCommands": [["pnpm", "test"]],
      "integrationValidationCommands": [["pnpm", "test"]]
    }
  ]
}
```

| Rule             | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Placeholders     | `{{name}}` in a string value becomes `vars.name` (case-sensitive, no spaces). Keys and raw text are never changed. A placeholder without a value, or a malformed one such as `{{ name }}`, fails that include.                                                                                                                                                                                                                                     |
| Setting merging  | Per top-level key, the value comes from `config.json` if it sets the key, else from the last include that sets it. Values are replaced whole, never merged: a local `defaultPromotion` replaces the included one, reviewers and assignees together. `null` in an include removes the value earlier includes set.                                                                                                                                   |
| Registrations    | Local registrations win: one with the same `path` or `gitCommonDir` replaces the included one whole. A later include's entry for the same repository is laid over the earlier include's: each key it sets replaces that key whole and `null` removes it, so a later file can change one field. Every entry names `path` and `gitCommonDir`; one that no earlier include registers must be complete. One file registering a repository twice fails. |
| Paths            | After filling, `path` and `gitCommonDir` must be absolute. They are normalized with the platform's path rules and resolved to real paths when they exist. A relative `deliveryPolicyFile` resolves against the runtime directory, as in `config.json`; prefer an absolute path or a placeholder.                                                                                                                                                   |
| Missing checkout | A registration whose `path` or `gitCommonDir` does not exist yet is skipped and reported. It loads once the checkout exists.                                                                                                                                                                                                                                                                                                                       |
| Rereading        | Every command rereads the files. Changes reach the next command, including running sessions' commands, as edits to `config.json` do.                                                                                                                                                                                                                                                                                                               |
| Local-only keys  | `include` and `disabledRepositories` describe one machine; either one in an included file fails that include.                                                                                                                                                                                                                                                                                                                                      |
| Other keys       | Keys starting with `$` (such as `$schema`) are ignored silently. Any other unknown top-level key is ignored and reported by `status` and `doctor`.                                                                                                                                                                                                                                                                                                 |

`lockWaitSeconds` defaults to 900 when neither `config.json` nor an include
sets it, so `config.json` can be as small as its `include` list plus deliberate
local overrides.

**Failures stay contained.** A missing, unreadable or invalid include,
including one with an invalid setting, adds no settings or registrations, but
never stops commands for local registrations or other includes. A registration
that fails validation against the effective settings drops that include's
registrations but keeps its settings. While any include fails, `register`
refuses to add a local registration: it would silently replace the included
one once the include loads again. Lifecycle commands in a repository that is
not registered name the failed include.

**Writes stay local.** `register`, `enable`/`disable` and dashboard Settings
write only `config.json`, never an included file, and never copy an included
setting or registration into it. A setting a command changes is written to
`config.json` and becomes a local override. Dashboard Settings shows and edits
`config.json` values only and lists local registrations only. In an included
repository, `register` reports the include and changes nothing
(`--auto-config` is skipped and `--setup-command` fails). Change the
registration in its file, or add a local registration with the same `path` to
replace it on one machine.

**Status and drift.** When `include` is set, `seshx status` ends each
repository line with `; source: local` or `; source: include N`, then lists
each include with its loaded registrations and used settings, and every value
it does not supply:

| Line                                                                            | Meaning                                   |
| ------------------------------------------------------------------------------- | ----------------------------------------- |
| `setting KEY: config.json sets the same value (redundant, safe to remove)`      | A local copy of an included setting.      |
| `setting KEY: config.json sets it (local override)`                             | A deliberate local difference.            |
| `setting KEY: replaced by include N`                                            | A later include sets it.                  |
| `setting KEY: removed (null); no included value`                                | The last include to set it sets `null`.   |
| `PATH: replaced by an identical local registration (redundant, safe to remove)` | A local copy of an included registration. |
| `PATH: replaced by a local registration (local override)`                       | A local registration that differs.        |

`seshx doctor` warns about failed includes, missing checkouts and unknown keys,
and counts redundant local values. Neither command edits configuration.

**Older coordinators** read settings only from `config.json`. Coordinators
that predate included settings also fail without `lockWaitSeconds` in
`config.json` and reject an included file without a `repositories` list;
coordinators older than `include` ignore included registrations too.
Coordinators older than layering replace an included registration whole and
fail an include that sets `null` or has an incomplete entry. Keep
`"repositories": []` in a settings-only include; use complete entries and no
`null`, and before removing a local value in favor of an included one, finish
the sessions pinned to older coordinators.

### Layered configuration

Keep shared configuration as plain layer files, ordered from general to
specific, and let each machine include the ones that apply to it:

```text
team-config/sesh/shared.json         settings and registrations for every machine
team-config/sesh/os/linux.json       changes for one operating system
team-config/sesh/roles/worker.json   registrations for one kind of machine
```

Each layer is one include, so the [rules above](#shared-settings-and-registrations-include)
compose them: later layers win, and `null` removes. Set the layers, their vars
and the repositories to register with one idempotent command; it is safe to run
unattended and repeatedly:

```bash
seshx config apply \
  --layer ~/code/team-config/sesh/shared.json \
  --layer ~/code/team-config/sesh/os/linux.json \
  --layer ~/code/team-config/sesh/roles/worker.json \
  --var codeRoot=/home/you/code \
  --drop-include ~/code/team-config/sesh \
  --register ~/code/my-tool
```

| Option                | Effect                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--layer FILE`        | Include FILE. Repeat in order. The layers form one block in `include` that keeps the place of the entries it replaces; otherwise it goes last. A `~/` path is kept as given; other paths become absolute. |
| `--var NAME=VALUE`    | Vars for every layer. An empty value is left out, so a layer that uses it fails.                                                                                                                          |
| `--drop-include PATH` | Remove other include entries at PATH or inside folder PATH, such as a layer no longer passed or an older generated file. Other includes are kept.                                                         |
| `--register DIR`      | Register DIR with `register --auto-config` unless a local or included registration exists. A folder that is not a Git checkout yet is skipped with a note.                                                |
| `--check`             | Change nothing. Exit 0 when done, 1 when something is pending (the first line lists it), 2 on any error.                                                                                                  |

Without `--check` it exits 0 when done and 2 on any error. Before writing, it
loads every layer with the given vars, so a missing file, invalid JSON, an
unknown placeholder or an invalid registration stops it with nothing changed.
Registrations whose checkout does not exist yet are noted and load once it
does. A new `config.json` holds only `include` and `repositories`, so no local
default shadows a layer's setting; other keys of an existing one are kept.

Add a local value only for a deliberate difference on this machine; `status`
labels it `local override`. Remove values `status` labels `redundant` once no
older coordinator needs them.

#### Checking layer files

Check layer files where they are kept, for example as a validation command of
the repository that holds them. The check is offline: it reads only the layer
files, touches no runtime directory or session state, and changes nothing.

```bash
seshx config check \
  --layer sesh/shared.json \
  --layer sesh/roles/worker.json \
  --var codeRoot=/code \
  --portable --older-coordinators
```

It loads the layers in order as `config apply` would with only the vars given,
then prints one line per problem as `FILE: [REGISTRATION: ]RULE: message`,
where REGISTRATION is the entry's `path` as written. Use any absolute sample
values for vars that hold paths; checkouts need not exist.

| Rule                 | When                   | Reports                                                                                                                                                                                                                                                                                                     |
| -------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load`               | always                 | A missing file, invalid JSON, a placeholder no `--var` fills, an invalid setting or registration, and unknown top-level keys (which `config apply` ignores).                                                                                                                                                |
| `token`              | always                 | A value or key that looks like a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` with 20 or more letters and digits, or `github_pat_`). The token itself is never printed.                                                                                                                             |
| `portable`           | `--portable`           | Machine-specific paths in values: home folders (`/home/...`, `/Users/...`), Windows drive paths (`C:\...`) and Node version-manager installs (`node-versions`, `.nvm/versions`). Use a placeholder instead.                                                                                                 |
| `older-coordinators` | `--older-coordinators` | What [coordinators older than layering](#shared-settings-and-registrations-include) cannot read: a file without a `repositories` list, a registration without `path`, `gitCommonDir`, `defaultBranch`, `integrationBranch`, `sourceValidationCommands` and `integrationValidationCommands`, and any `null`. |

`portable` and `older-coordinators` are opt-in because the format allows what
they report: `null` and partial registrations are layering features, and a
layer kept on one machine may name its paths. Turn them on for layers that
are shared across machines or still read by older coordinators.

It exits 0 when every check passes, 1 when any problem is found (the last line
counts them and names the rules checked), and 2 on a usage error.

## Central delivery policy

A delivery policy decides, for many repositories at once, which branch a
session targets, how it is promoted, and when its work counts as landed. It is
meant for automation (for example, workers that run every task through
`seshx`) that should not depend on each machine's per-repository settings.
This section is the canonical description of the policy format.

### Choosing the policy

`seshx begin` uses the first of:

1. `--policy-file <path>` (relative to the current directory)
2. the global `deliveryPolicyFile` in the runtime's `config.json` (a relative
   path is resolved against the runtime directory)
3. no policy: today's repository configuration applies and `delivery` is `null`

When a policy is selected, `begin` fails before changing anything if the file
is missing or unreadable (`policy_missing`) or invalid (`policy_invalid`).
[Error documents →](commands.md#machine-readable-output)

To share one policy across machines, point `deliveryPolicyFile` at a file in
a synced checkout. Use an absolute path; `~` is not expanded:

```json
{ "deliveryPolicyFile": "/home/you/code/team-config/delivery-policy.json" }
```

`begin` reads the file for each new session, so pulled changes apply to the
next session; running sessions keep the rule recorded at `begin`. While the
file is missing, every `begin` fails with `policy_missing`, so set this only
once the checkout exists.

Check a file without starting a session:

```bash
seshx policy check --file delivery-policy.json
seshx policy check --file delivery-policy.json --repository byte-span/sesh-integrator
```

The first prints the validated policy with defaults filled in; the second
prints the rule `begin` would record for that repository.

### Format `sesh-integrator/delivery-policy@1`

```json
{
  "schema": "sesh-integrator/delivery-policy@1",
  "version": "optional, for example the deploy commit",
  "defaults": {
    "targetBranch": "dev",
    "promotion": {
      "type": "pull-request",
      "mode": "shared-target",
      "productionBranch": "main",
      "remote": "origin",
      "reviewers": ["example-user"],
      "assignees": ["example-user"]
    },
    "completion": "production-merged"
  },
  "repositories": {
    "byte-span/secret-sync": {
      "promotion": { "type": "none" },
      "completion": "local"
    }
  }
}
```

| Field                        | Rule                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `schema`                     | Exactly `sesh-integrator/delivery-policy@1`.                                                |
| `version`                    | Optional string, 1–128 characters. Recorded on sessions; `null` when omitted.               |
| `defaults`                   | Required. Must set `targetBranch`, `promotion` and `completion`.                            |
| `repositories`               | Optional. Keys are lowercase GitHub `owner/name`; values set any of the three fields.       |
| `targetBranch`               | Branch name (letters, digits, `.`, `_`, `-`, `/`; no `..`, `//`, `@{` or `.lock` parts).    |
| `promotion`                  | `{ "type": "none" }` or `{ "type": "pull-request", ... }`, as below.                        |
| `promotion.mode`             | `shared-target` (default) or `session-branch`.                                              |
| `promotion.productionBranch` | Pull-request base. Default `main`.                                                          |
| `promotion.remote`           | Git remote name. Default `origin`.                                                          |
| `promotion.reviewers`        | Optional, at most 15 GitHub logins or `org/team` names. Omitted: global `defaultPromotion`. |
| `promotion.assignees`        | Optional, at most 10 GitHub logins. Omitted: global `defaultPromotion`.                     |
| `completion`                 | `local`, `target-pushed` or `production-merged` (below).                                    |

- A repository entry replaces whole top-level fields of `defaults`.
  `promotion` is never deep-merged: an entry that sets `promotion` replaces all
  of it.
- Unknown fields anywhere are errors.
- Every resolved rule (`defaults`, and each entry applied over `defaults`) must
  be consistent, or the whole file is invalid:
  - `promotion.type: none` requires `completion: local`;
  - `mode: session-branch` never pushes the target, so it allows only `local`
    or `production-merged`;
  - `productionBranch` must differ from `targetBranch`.
- The policy holds no secrets; never put credentials in it.

`completion` says when work counts as landed. sesh-integrator records it; the
consumer that reports completion evaluates it against the session's
`readyCommit`, the exact task commit sesh-integrator merges:

| Value               | Landed when `readyCommit` is an ancestor of             |
| ------------------- | ------------------------------------------------------- |
| `local`             | local `<targetBranch>` (true once the session succeeds) |
| `target-pushed`     | `<remote>/<targetBranch>` after a fetch                 |
| `production-merged` | `<remote>/<productionBranch>` after a fetch             |

Ancestry only holds when pull requests from the target are merged with merge
commits; squash merges are not supported by `production-merged`.

### Repository identity

`begin` identifies the repository from the configured fetch URL
(`remote.<name>.url`, before any `insteadOf` rewriting) of the remote named by
`defaults.promotion.remote`, or `origin` when the default promotion is `none`
or that remote is not configured. Accepted forms, lowercased:
`https://github.com/O/N(.git)`, `git@github.com:O/N(.git)` and
`ssh://git@github.com/O/N(.git)`. A repository without an entry uses
`defaults`. If the URL is not a GitHub URL, or no such remote exists, `begin`
fails with `repository_unidentified`.

### What a session records and uses

`begin` records the resolved rule on the session as `delivery`:

```json
{
  "version": "policy version or null",
  "sha256": "<SHA-256 hex of the policy file bytes read>",
  "repository": "owner/name",
  "targetBranch": "dev",
  "promotion": {
    "type": "pull-request",
    "mode": "shared-target",
    "productionBranch": "main",
    "remote": "origin"
  },
  "completion": "production-merged",
  "source": "defaults"
}
```

`promotion` is stored normalized (defaults filled in); `source` is `repository`
when an entry matched. The session's `targetBranch` is set at `begin`.

- `begin` creates the worktree from the policy's `targetBranch`. A missing
  local target is created like a global default target: it tracks
  `<remote>/<targetBranch>` when fetched, otherwise starts at the registered
  default branch. `--sync-target` can fast-forward it first
  ([outcomes](commands.md#begin)).
- `integrate`, `resume` and the other source lifecycle commands use the
  recorded `targetBranch` and `promotion` instead of the repository's. Omitted
  `reviewers` and `assignees` fall back to the global `defaultPromotion`.
- Policy changes affect new sessions only.
- The staging integration branch is shared by all sessions of a repository, so
  keep a repository's policy target consistent with its other sessions. A
  policy target equal to the repository's `integrationBranch` fails `begin`
  with `policy_conflict`.
- Sessions with a delivery rule record coordinator state contract 2. Older
  coordinators, which would ignore the rule, refuse them; current builds
  accept contracts 1 and 2.

## Machine-local build capacity

Use `seshx queue configure --concurrency <unlimited|auto|1-64>` to limit commands across
repositories and sessions. Machines without an explicit setting default to `auto`,
a resource-aware limit; `seshx queue configure --concurrency unlimited` restores
the earlier unrestricted default. `--wait-seconds` (default 900) limits how long a
command waits without queue progress, not its total wait. Existing explicit
settings are retained, and `seshx queue status` shows the effective values.
Queue configuration is machine-local and independent of this repository
configuration. See [build queue defaults, recovery, and limits](build-queue.md#defaults).
Directly launched builds remain outside the queue. Repository tiers and setup
marked [lightweight](#lightweight-tiers-and-setup) skip it by explicit opt-in.

Full source and integration validations also take turns machine-wide: by
default one runs at a time, while setup, lightweight tiers and post-integration
checks keep sharing the command slots. Change it with
`seshx queue configure --full-validations <1-64|unlimited>`; see
[full validation turns](build-queue.md#full-validation-turns).

The queue limits how many commands run, not how many workers each command
starts. This repository's Vitest config divides the available CPUs by the
smaller of the effective queue concurrency and the full-validation limit to
bound `maxWorkers` (15 per run with the default one full validation at a time
on 16 threads, 7 with two; Windows uses a quarter of that). Each run then lowers
that ceiling to the CPU and memory free (on macOS, including the inactive
memory the system reclaims on demand) and the other queue commands running
when it starts, and reruns load-only failures once with half the workers.
Override the count with `SESH_VITEST_MAX_WORKERS=<1-1024>`; see
[test workers](build-queue.md#test-workers). Configure equivalent limits in
other repositories' test runners.
