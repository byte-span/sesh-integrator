# Development and verification

[Back to the README](../README.md)

Commands below run from the repository root unless stated otherwise.

- [Developing sesh-integrator concurrently](#developing-sesh-integrator-concurrently)
- [Optional maintainer safeguards](#optional-maintainer-safeguards)
- [Disposable-repository verification](#disposable-repository-verification)
- [Test tiers](#test-tiers)
- [Release smoke tests](#release-smoke-tests)
- [Performance reporting and benchmarks](#performance-reporting-and-benchmarks)
- [Real macOS signing reliability](#real-macos-signing-reliability)

### Developing sesh-integrator concurrently

This repository supports the same isolated sessions, serialized integration, and
agent-assisted conflict recovery as other projects. Use local `dev` as the
target; keep `main` behind the shared `dev` to `main` PR with review from configured
reviewers. Local task branches are never published for separate PRs.

Install a validated build as a separate coordinator snapshot before starting
concurrent development. From a clean, validated checkout:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
scripts/install-cli.sh --stable
```

`--stable` copies the built CLI and bundled resources to a new directory under
`~/.local/share/sesh-integrator/releases/` and points the command aliases there.
`SESH_INTEGRATOR_RELEASE_DIR` can override that directory; keep it outside all
source worktrees. Previous releases remain available. Installation without
`--stable` links to the development build and is unsuitable for self-integration.
The installer checks existing runtime compatibility before atomically publishing each alias. It does not validate the build or refresh skills/hooks automatically. Interrupted alias publication can be retried; complete older releases remain available.

Pin the real path once per session (record it with your task notes for recovery):

```bash
export SESH_COORDINATOR="$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$(command -v seshx)")"
node "$SESH_COORDINATOR" status
node "$SESH_COORDINATOR" register --auto-config
```

In the runtime's `config.json` (use the `Runtime:` path from status), set this
repository's `targetBranch` to `dev`. Leave `promotion` unset for local-only
integration. Explicitly configured PR promotion authorizes the integrator to
push the target without force and create/update its PR. Direct agent-issued
pushes, force-pushes, and PR merges require an explicit user request. Auto-configuration
provides dependency setup and validation commands. Then each agent runs:

```bash
node "$SESH_COORDINATOR" begin --create-worktree --harness codex --summary "Task description"
# cd to the printed source worktree and implement the task there.
node "$SESH_COORDINATOR" commit --message "Describe the change"
node "$SESH_COORDINATOR" validate
node "$SESH_COORDINATOR" integrate --summary "Describe the result" --rollout none
```

Maintain the normal session checklist. For conflicts, the current agent resolves
and stages the reported integration worktree, then runs
`node "$SESH_COORDINATOR" resume` from its source worktree. The same coordinator
must handle every lifecycle command; candidate `dist` builds are only for tests.
Dirty files in the launch checkout are preserved and may defer promotion.

#### Focused dashboard validation

For this repository, add a `dashboard` entry to `validationTiers` in the
effective runtime's `config.json`, after the docs tier and before broad test
tiers. Limit its `paths` to `src/dashboard.ts`, `test/dashboard*.test.ts`, and
`docs/development.md`. In both `sourceValidationCommands` and
`integrationValidationCommands`, use these argument arrays in order:

```json
[
  ["corepack", "pnpm", "run", "format:check"],
  ["corepack", "pnpm", "run", "typecheck"],
  ["corepack", "pnpm", "run", "build"],
  [
    "corepack",
    "pnpm",
    "exec",
    "vitest",
    "run",
    "test/dashboard.test.ts",
    "test/dashboard-clock.test.ts",
    "test/dashboard-watch.test.ts"
  ]
]
```

Build before the dashboard tests because they invoke `dist/cli.js`. Keep
`validationCache: "session"` so integration can reuse checks for the exact same
tree. Changes outside those paths fall back to the other tiers or full checks;
do not extend the dashboard tier to shared lifecycle code or package files.
Finish an existing validation process before starting another full suite,
including after a parallel validation command reports a failure. This avoids
overlapping leftover tests and resource-related timeouts.

#### Lock files and restricted filesystem permissions

New coordinators acquire configuration, session-record, repository, and validation
resource gate locks as exclusive files (`open` with `wx`) instead of directories.
They release only the owned file with `unlink`, so routine lock cleanup does not
require directory deletion or access to `.env` files. The existing lock paths
are unchanged: old coordinators' `mkdir` and new coordinators' exclusive file
creation cannot both acquire the same path. No session schema migration is needed.
Keep old coordinator releases for their unfinished sessions.

Existing directory locks are not converted or deleted automatically. Both legacy
and file-based repository owner metadata remain readable. An interrupted, partial,
or dead-owner lock stays blocked for inspection; do not use age alone to reclaim
it. Even after a dead PID and clean integration worktree are observed, automatic
removal races with other waiting coordinators, so recovery requires the operator
to stop contenders, inspect the owner/session and preserved worktree, and remove
only that verified lock. One exception: `resume` of a local target recovery
reclaims its own session's dead-PID file lock when the session's recovery
worktree holds an unfinished merge whose HEAD and MERGE_HEAD are the recorded
commits, with no unresolved, unstaged or untracked changes and no conflict
markers. A separate exclusive `<lock>.reclaim` file serializes reclaimers, the
owner record is re-read under it before `unlink`, and one line names what was
removed and why. Any mismatch keeps the lock and names what differs.

A second exception (BYT-240): a dead-PID file lock whose owner session is
finished (`succeeded`, `no_changes`, `abandoned`) or has no record never comes
back to release it, so a waiting command reclaims it the same way when the
integration worktree is clean or absent. Every other dead-owner lock fails at
once instead of waiting: the error names the owner session, its status and the
ticket its summary starts with (`BYT-218: ...`), then one `Fix:` line: `resume`
the owner (or `abandon` it when its ticket was cancelled) while it is
unfinished, or `git merge --abort` in the integration worktree when the finished
owner left an unfinished merge there; its branch and commits are untouched.
Empty legacy locks can be removed with `rmdir` from a
normal terminal; `rmdir` refuses non-empty directories. Never recursively delete
a lock just to make a command proceed.

File ownership is checked against the acquired file identity and random token
before release. If an operation and cleanup both fail, the CLI reports both
errors, retaining the original as the cause. Validation stops on cleanup failure
rather than retrying while a resource may still be held. Invalid resource lease
records block admission instead of being treated as unused resources.

This addresses lock cleanup only. A host policy that prevents other directory
operations can still block Git, dependency setup, worktree creation, or installation;
those failures require separate diagnosis without weakening secret protection.

#### Updating the local installation

Source promotion and executable installation are separate completion steps.
After a task changes installed CLI behavior, installer behavior, packaged assets,
or managed guidance, install locally as part of completing that task:

```bash
node scripts/install-local.mjs --session <session-id>
```

Run this explicitly from the clean source worktree after validated local
promotion and post-integration checks. Keep using the pinned coordinator for
session commands. Do not add this script to validation, merge, health-check,
package postinstall, or `postIntegrationCommands` hooks. Documentation-only
changes outside installed guidance skip installation automatically.

The helper verifies repository identity, the current target commit, and the
source tree against the session's recorded promotion. It permits a remaining
remote-only PR failure while reporting that publishing remains pending. Dirty
source work, changed target commits, failed local checks, disabled repositories,
manual mode, incompatible runtime records and existing locks stop installation.
A newer target needs its own validated session; never force an old install over it.

Build inputs are copied from tracked files with Git blob-hash verification into
an independent build directory. Compilation uses the already-installed local
TypeScript dependency; run the normal frozen-lockfile dependency setup before
validation. Existing `dist` files and ignored/untracked assets are not copied.
Build directories and previous releases are retained, including on failures.
The source and target worktrees are not rebuilt or cleaned by this helper.

The existing stable installer publishes a separate snapshot outside repository
worktrees. The helper checks all compatibility aliases, packaged asset hashes,
CLI help and runtime compatibility, refreshes only existing harness workflows
through receipt-aware setup (preserving stopped enrollment), and checks capabilities without clearing manual
choices or blocked reports. Repeating it reuses the verified snapshot when its
assets still match; a guidance failure can be corrected and retried without
replacing pinned coordinators. Customized guidance is preserved and remains a
reported blocker until deliberately reconciled.

A separate `local-installations/<repository-id>.json` receipt under the effective
runtime records source/promoted commits, installed CLI, build directory, phase,
verification time and any failure. It never rewrites a session's integration or
external-rollout status. Report installation separately; do not claim success
from source promotion alone. A failure can occur after aliases were published;
inspect the receipt and retry the same command after resolving its exact blocker.
Unknown locks, old releases, and build artifacts are never automatically removed.

The source helper uses the POSIX installer on Linux, macOS and WSL, and
`scripts/install-cli.mjs` on native Windows. It changes this machine only and never publishes a release
or restarts running processes. For dashboard changes, separately verify the
installed renderer and restart the user's dashboard only when authorized, or
record that restart as an outstanding follow-up.

Before PR promotion, fetch `origin/main` and verify it is an ancestor of `dev`.
Compare commit ancestry even when the file trees match: a reviewed PR merge
can add a required ancestor without changing any files. Preserve that merge
commit in the synchronization session; tree equality alone does not satisfy
the publication guard.
After a shared PR is merged, synchronize the exact fetched merge commit in a
separate managed source session, validate and integrate that session, then
continue the original task. Preserve pending sessions and dirty launch files;
never bypass the pre-push ancestry guard.

New optional session fields, such as `lastActivityAt`, keep the state contract
when older coordinators still read, rewrite and resume records that carry them.
The same holds for a new terminal status such as `abandoned` when older
coordinators display it and refuse to mutate it rather than reopening it.
To check a retained coordinator against the current build, run
`SESH_COMPAT_CLI=<release>/dist/cli.js pnpm exec vitest run --testTimeout=90000 test/session-activity.test.ts test/abandon.test.ts`
after `pnpm build`. Their disposable runtimes and repositories leave the real runtime untouched.

Keep the pinned coordinator for unfinished self-development sessions. Compatible upgrades may be installed for new sessions; incompatible contracts are rejected before lifecycle mutation. Finish sessions with their retained coordinator before adopting incompatible runtime schemas. Install a new validated snapshot, explicitly refresh installed
workflows with its `scripts/install-skill.sh --installed`, and use its path for
new sessions. Retain old snapshots for recovery. Neither merge hooks nor health
checks synchronize `dev` or install candidate builds automatically. The optional
`self-hosting-sync-dev` script is a manual maintenance operation only; do not run
it during active sessions. Existing hook/timer installations should point at the
stable snapshot's scripts; run its
`scripts/install-machine-safeguards.sh --repo /path/to/sesh-integrator` to refresh them.

### Optional maintainer safeguards

For maintainers of this repository only, `./scripts/install-machine-safeguards.sh`
explicitly installs self-hosting Git hooks and a six-hourly Linux systemd health
check. The check can fetch `origin/main` and fast-forward a clean local `dev`.
macOS installs hooks without systemd. These safeguards are separate from public
setup and are not removed by `seshx uninstall`.

`scripts/install-skill.sh` idempotently installs the supplied skill at `~/.agents/skills/sesh-integrator-workflow/`
and every other detected harness skill directory, as `seshx skill install` does.
It accepts an alternate destination for testing:

```bash
./scripts/install-skill.sh /tmp/sesh-integrator-skill
```

#### Changing the workflow skill

Installed copies record `managed-version`, the `package.json` version. Normal
runs replace only copies with an older version, so a skill change that keeps the
version never reaches installed copies. Complete all three steps before
committing any change under `skill/sesh-integrator-workflow/`.

1. Bump `version` in `package.json`.
2. Append `{ version, hash }` to `SKILL_RELEASES` in
   `test/workflow-policy.test.ts`. The failing test prints the new hash.
3. Run `corepack pnpm exec vitest run test/workflow-policy.test.ts` and
   confirm the version and hash match.

`checks.json` routes every change under `skill/` to the `workflow-guidance`
tier, which runs that test. Keep the `docs` tier's paths from matching `skill/`
files, because a tier matches only when it covers every changed file and a
mixed skill and docs change would otherwise skip the test.

`src/skill-contract.mjs` is a verbatim copy of the shared contract; change it
only by adopting a new contract version, and keep
`test/skill-contract.test.mjs` passing. `LEGACY_SKILL_HASHES` in
`src/skill.ts` lists what pre-contract installers wrote; it never needs new
entries, because contract installs are stamped.

Only the managed section in `~/.codex/AGENTS.md` is synchronized, using
[GLOBAL_AGENTS_SNIPPET.md](../GLOBAL_AGENTS_SNIPPET.md). Surrounding global
instructions are preserved. Installation and post-merge hooks never create or
modify `AGENTS.md` in registered repositories, and guidance synchronization does
not require a runtime config. The global policy and installed skill coordinate
the workflow; repository configuration controls validation and promotion.

The managed workflow does not own general security, Production isolation, or
secret-registry policies. Maintain them in shared agent instructions outside its
markers. Before upgrading an older installation that bundled those policies,
verify their requirements are retained in the independently managed shared
layer; upgrading the workflow replaces the old managed copy. For installations
that manage shared instructions with a separate tool, reconcile its shared
layer first, then refresh this
workflow and run the instruction comparison again. Machine-specific registry
checkout paths belong in the private local layer.

Project-specific `AGENTS.md` files remain optional and are read during conflict
resolution. Doctor does not require a repository managed block or compare
project instructions with a bundled template. To remove the old generated blocks
from every registered checkout on a machine, run:

```bash
seshx cleanup-guidance --apply
```

Omit `--apply` to preview. The command reads the selected runtime's repository
list, removes recognized `codex-handoff` or `sesh-integrator` managed blocks,
and deletes a file only when nothing but whitespace remains. Text outside the
block is preserved, including line endings. Every changed file is backed up
under `<runtime>/guidance-backups/<id>/AGENTS.md`, with its original path and mode
in `metadata.json`; output prints the backup location.

Cleanup skips staged or unmerged `AGENTS.md` files, symlinks, hard links,
malformed or multiple blocks, and markers inside code examples. It continues
with other repositories and exits nonzero if anything was skipped. Missing
files and files without managed blocks are left alone; repeat runs are safe.
Only registered checkout roots are scanned, not every old linked worktree or
unregistered clone. Register other projects first if they need cleanup.

Cleanup is an explicit local maintenance action, separate from installation and
synchronization. It leaves branches and the Git index unchanged and never
commits, integrates, pushes, or opens PRs. Review tracked-file changes through
your normal workflow. To undo a cleanup, inspect the reported backup and copy
its original file back to the recorded path without overwriting newer edits.

## Disposable-repository verification

The Vitest suite creates only disposable temporary Git repositories and uses fake Codex executables for deterministic conflicts:

```bash
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
pnpm benchmark:check
```

It proves begin metadata, exact clean merges, simultaneous serialization, refreshed integration state, contextual conflict resolution, non-precedence of start time, dependencies, validation failure, unresolved conflicts, untouched source worktrees, conservative stale-lock behavior, read-only legacy audit, and both successful and failing read-only doctor checks.

`pnpm test` sizes Vitest's workers from the build queue and the CPU and memory
free, and reruns tests that failed only on load (timeouts, `EBUSY`) once with
fewer workers; set `SESH_VITEST_MAX_WORKERS` to override the count
([test workers](build-queue.md#test-workers)).

`pnpm test` runs the [test tier](#test-tiers) the change needs. Run
`pnpm test:full` for every test.

### Test tiers

`pnpm test` picks a tier from the files a change touches, so delivery
validation stays under 2 minutes, on macOS too (BYT-364, BYT-519). No test
leaves the suite: the fast and core tiers only defer slow files to GitHub
Actions, which runs every file on every pull request, including the `dev` to
`main` PR before a release.

- **Fast tier**, the default outside GitHub Actions: every quick test file, plus each slow
  file related to a changed path. About 20 s on a 12-CPU Linux worker.
- **Core tier**: the fast tier plus the core slow files (`CORE_SLOW_TESTS` in
  `scripts/test-tiers.mjs`), which drive the main lifecycle end to end. About
  40 to 75 s on the same worker, depending on how many related slow files the
  change adds.
- **Full tier**: every test file. About 3 minutes on the same worker.

[Delivery check times](check-times-results.md) lists the measured times for
every repository's checks.

```bash
pnpm test                          # the tier the change needs
pnpm test:full                     # every test
node scripts/run-tests.mjs --plan  # show the tier and its files, run nothing
```

The first line of output names the tier and why, for example
`Test tier: fast (34 quick files, 2 related slow files; 42 slow files skipped)`
or `Test tier: core (src/lock.ts is locking code; 37 quick files, 9 core slow files, 1 related slow files; 39 slow files skipped)`.

#### When the core tier runs

- When a change touches test tooling, handoff, recovery, locking or
  validation code, or code every command shares. `CORE_TRIGGERS` in
  `scripts/test-tiers.mjs` lists these paths.
- When a changed path has no related test and needs none of its own. Paths that
  need no test are root Markdown files, `docs/`, `LICENSE`, `TASKS.json`,
  `.gitignore` and `.github/`.

#### When the full suite runs

- In GitHub Actions (`GITHUB_ACTIONS=true`; the workflow also sets
  `SESH_TEST_TIER=full`), so every pull request to `dev` or `main` runs it on
  Linux, macOS and Windows, including the shared `dev` to `main` PR after
  merges. A bare `CI=1` does not pick the full tier: agent workers set it for
  every command they start, so delivery validation stays tiered.
  The suite runs in parallel jobs with `--shard=<i>/<n>`: four on Linux, four
  on macOS (one worker per CPU) and eight on Windows, run from a Dev Drive with
  Defender's real-time scanning off on the hosted runner. Format, types and
  performance budgets run in their own job, so a pull request finishes in
  under 5 minutes. Shards are balanced by the seconds per file in
  `test/shard-weights.json` (`test/shard-sequencer.ts`); a file missing from
  it counts as a typical quick or slow file. Each shard's job summary lists its
  files and test counts.

To refresh the shard weights after tests grow or move, run the full suite with
`pnpm build && CI=1 pnpm exec vitest run --reporter=json --outputFile=report.json`
and set each file's weight to its rounded seconds (`endTime - startTime`).

- With `pnpm test:full`, `--full` or `SESH_TEST_TIER=full`.
- When Git finds no base branch or no changes.

#### Slow tests and how they relate to changes

A slow test file creates Git repositories or runs the built CLI end to end. Its
first line marks it:

```ts
// @slow-test (see docs/development.md, "Test tiers")
```

Unmarked files are quick: they need no repository and finish in seconds. A slow
file runs in the fast tier when a changed path is:

- the test file itself;
- a module it imports, directly or through a test helper such as
  `test/handoff-fixture.ts`;
- `src/<name>.ts` for `test/<name>.test.ts`;
- a repository path it names, such as
  `join(process.cwd(), "scripts", "install-skill.sh")`;
- matched by a `// @covers` line in its header, which lists globs for code it
  exercises through the CLI, for example `// @covers src/doctor.ts skill/**`.

When you add a test, mark it slow if it creates a repository or runs
`dist/cli.js`, and add `@covers` for modules it reaches only through the CLI.
`test/test-tiers.test.mjs` checks that every `@covers` glob still matches a file.
The repository workflow suite is split by scenario into `test/handoff*.test.ts`
files so Vitest runs them in parallel; their shared fixtures live in
`test/handoff-fixture.ts`.

Vitest runs the tests of one file one after another, so a heavy file is also
split in parts that run in parallel, keeping every file under about 40 s on
macOS (BYT-519). A split file takes its `it` from `testParts(<count>)` in
`test/test-parts.ts` and is part 1; each `test/<name>.part<n>.test.ts` runs
part n. Tests go to parts in turn, so each runs in exactly one. When a split
file grows, raise its count and add the part file;
`test/test-parts.test.ts` fails when a part file is missing. A part counts as
its file for test selection and the core tier. Run every part with
`pnpm test test/<name>`; naming `test/<name>.test.ts` alone runs part 1 only.

#### Settings

- `SESH_TEST_TIER=fast`, `full` or `auto` (default): `fast` selects tests even
  in GitHub Actions; `full` runs every test.
- `SESH_TEST_BASE=<ref>`: compare with this ref. By default the base is the
  nearest of `dev`, `main`, `origin/dev`, `origin/main` and the upstream branch.
  Uncommitted and untracked files count as changed.
- Files or filters, such as `pnpm test test/tasks.test.ts`, run Vitest with
  them, as before.

### Release smoke tests

`pnpm test:smoke` checks installation from the npm tarball, the full CLI lifecycle,
and failure/timeout recovery for every harness adapter. These credential-free
tests also run in normal CI. `pnpm test:smoke:live --harness codex` (or `--all`) separately checks real edits
and conflict resolution using explicitly selected harnesses. Codex reuses your
existing login with no separate sandbox-home setup; other harnesses retain their
sandbox authentication requirements.
See [smoke test setup and budget requirements](../smoke/README.md).

### Performance reporting and benchmarks

Lifecycle commands print total time plus their slowest phases and persist one
aggregate JSON record per session under `~/.sesh-integrator/performance/`.
Records separate setup, source validation, lock wait, worktree preparation,
merge, integration validation, commit, promotion, and post-integration timing;
they also include subprocess counts, validation tier, changed-path count, and
cache hits.

`seshx benchmark` creates disposable small, large, dirty, conflicting,
and concurrent repositories and reports median, p95, and maximum tool/Git
overhead separately from user-configured commands. `--check` enforces CI
regression budgets. `PARALLEL_INTEGRATOR_BENCHMARK_BUDGET_SCALE` scales them for a
consistently slower runner.

Benchmark cleanup retries transient filesystem errors up to three attempts.
Set `SESH_INTEGRATOR_BENCHMARK_DIAGNOSTICS_DIR` to a directory outside the
benchmark fixture to capture each failed attempt: up to 200 remaining path
names/types and Git/Node process IDs and executable names. File contents,
process arguments, and environment values are excluded. CI uploads these
snapshots alongside Git traces from three separate macOS benchmark runs as
`benchmark-diagnostics-macos-latest-node-<version>` artifacts, retained for
seven days. Snapshots are captured even when a later cleanup retry succeeds;
repeated cleanup failure still fails the benchmark.

### Real macOS signing reliability

Install current native Homebrew GnuPG and pinentry, then run the idempotent host
installer outside a Codex sandbox:

```bash
/opt/homebrew/bin/brew install gnupg pinentry-mac
./scripts/install-gpg-reliability.sh
```

The installer backs up Git/GPG configuration (never private keys), selects
`/opt/homebrew/opt/gnupg`, installs a keepalive user LaunchAgent for the
canonical `~/.gnupg` agent, disables only MacGPG's competing agent-shutdown
job, and installs `~/.local/bin/codex-gpg`. The wrapper checks the agent with
autostart disabled, asks launchd to recover it, retries for five seconds, and
fails with an actionable diagnostic. It rejects any private material in
`~/.codex-gpg/private-keys-v1.d`.

The real test is deliberately opt-in because it invokes the real signing key
and pinentry, kills the agent, and may display a pinentry prompt:

```bash
PARALLEL_INTEGRATOR_REAL_GPG_E2E=1 ./scripts/test-real-gpg-e2e.sh initial
PARALLEL_INTEGRATOR_REAL_GPG_E2E=1 ./scripts/test-real-gpg-e2e.sh after-wake
PARALLEL_INTEGRATOR_REAL_GPG_E2E=1 ./scripts/test-real-gpg-e2e.sh after-fresh-login
```

It uses `sandbox-exec` to deny writes to `~/.gnupg`, creates signed source and
integration commits through `sesh-integrator`, verifies both with Git, checks the
bridge and disposable repository for private-key directories, prints exact
versions/paths/commits, and retains the disposable evidence directory.

A manual clean-merge trial can also be run:

```bash
trial_dir=$(mktemp -d)
git init -b main "$trial_dir/repo"
git -C "$trial_dir/repo" config user.name "Handoff Test"
git -C "$trial_dir/repo" config user.email "handoff@example.com"
touch "$trial_dir/repo/base.txt"
git -C "$trial_dir/repo" add base.txt
git -C "$trial_dir/repo" commit -m base
seshx register "$trial_dir/repo"
git -C "$trial_dir/repo" worktree add -b codex/demo "$trial_dir/demo" main
cd "$trial_dir/demo"
seshx begin --summary "Disposable demo"
echo demo > demo.txt
git add demo.txt
seshx commit --message "Add demo"
seshx validate
seshx integrate --summary "Added disposable demo" --rollout none
git -C "$trial_dir/repo" log --oneline --graph sesh-integrator/integration
git -C "$trial_dir/repo" log --oneline --graph main
```
