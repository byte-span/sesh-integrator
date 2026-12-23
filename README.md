# sesh-integrator (`seshx`)

**Run coding agents in parallel. Automatically integrate their changes and resolve conflicts.**

[![CI](https://github.com/byte-span/sesh-integrator/actions/workflows/ci.yml/badge.svg)](https://github.com/byte-span/sesh-integrator/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

`seshx` gives each task an isolated Git worktree, then integrates finished work
through a per-repository lock, batching sessions that finish together. It merges
the exact committed changes, runs your configured checks, and promotes the result
to your target branch.

Works with:

<table>
  <tr>
    <td align="center" width="180">
      <br />
      <img src="docs/assets/harnesses/codex-color.svg" width="40" height="40" alt="" />
      <br /><br />
      <strong>Codex</strong>
      <br /><br />
    </td>
    <td align="center" width="180">
      <br />
      <img src="docs/assets/harnesses/claude-color.svg" width="40" height="40" alt="" />
      <br /><br />
      <strong>Claude Code</strong>
      <br /><br />
    </td>
    <td align="center" width="180">
      <br />
      <img src="docs/assets/harnesses/antigravity-color.svg" width="40" height="40" alt="" />
      <br /><br />
      <strong>Antigravity</strong>
      <br /><br />
    </td>
    <td align="center" width="180">
      <br />
      <img src="docs/assets/harnesses/grok.svg" width="40" height="40" alt="" />
      <br /><br />
      <strong>Grok</strong>
      <br /><br />
    </td>
  </tr>
</table>

## Why use it?

Working in parallel is easy until several agents finish at once. `seshx` handles
the handoff between their worktrees and the branch you want to review:

- **Keep tasks separate.** Start isolated worktrees without moving, stashing,
  or committing unrelated edits in your launch checkout.
- **Integrate in order.** A per-repository lock serializes simultaneous finishes;
  each merge uses the exact recorded source commit. Sessions waiting together are
  validated together.
- **Check before promotion.** Run configured validation against the combined work.
  Failed validation preserves the result for investigation and retry.
- **Recover with context.** Resolve conflicts in the current agent session, then
  resume using the preserved integration state.

Integration is a one-shot CLI operation. There is no background integration daemon.
Integrator-launched builds and checks share a [machine-local queue](docs/build-queue.md)
with a resource-aware capacity limit by default. Matching validations can
share verified results when repository caching is explicitly enabled. Directly
launched builds remain outside the queue.

## Quickstart

Requires **Node.js 20+**, **Git**, and a supported coding harness.
CI runs on Linux, macOS and Windows.

### Install

Before npm publication, install from source with **pnpm 10.14.0**:

```bash
git clone https://github.com/byte-span/sesh-integrator.git
cd sesh-integrator
pnpm install --frozen-lockfile
pnpm build
./scripts/install-cli.sh
seshx setup
```

The source installer uses `~/.local/bin`; make sure it is on your `PATH`.
On Windows, run `node scripts/install-cli.mjs` instead of the shell script
(it works on every platform); it adds `%USERPROFILE%\.local\bin` to your user
`PATH`, so open a new terminal before running `seshx setup`.
`setup` lets you select harnesses and previews the workflow skill and global
instruction files it will install. It preserves personal instructions outside
the managed block and leaves repository instructions untouched.

Once published, the npm package will include the built CLI:

```bash
npm install -g --foreground-scripts sesh-integrator
seshx setup
```

[Unattended setup, upgrades, and uninstall →](docs/installation.md)

Versioned packages are available from [GitHub Releases](https://github.com/byte-span/sesh-integrator/releases)
once published. Maintainers can [publish a release with one workflow run](docs/releases.md).

### The workflow skill

`seshx setup` installs the `sesh-integrator-workflow` skill into every detected
harness skill directory, such as `~/.agents/skills` and `~/.claude/skills`
([full list](docs/harnesses.md#skill-directories)). Manage it directly:

```bash
seshx skill status [--json]  # each directory: harnesses, state, installed version
seshx skill install          # install or update it everywhere
seshx skill remove           # remove the copies seshx installed
seshx skill path             # print the bundled skill folder
```

Other `seshx` commands quietly update copies that an older seshx installed.
They never add a copy you removed or downgrade a newer one. Set
`AGENT_SKILL_HEAL=0` to turn this off.

`install` leaves copies you edited or seshx did not install. To replace them,
add `--replace-edited` or `--replace-unmanaged`; the old copy first moves to
`skill-backups/` in the runtime directory (`~/.sesh-integrator` by default). Add `--allow-downgrade` to replace a
newer copy.

### Connect a repository

From the project you want agents to work on:

```bash
seshx register --auto-config
seshx doctor --installed
```

Auto-configuration detects setup commands and supported package validation scripts.
Review the reported checks and target branch before your first task. If checks
are unconfigured, add them in the runtime's `config.json` reported by `seshx status`.

The target defaults to the registered default branch unless a global or repository
setting overrides it. To keep `main` stable while agents integrate into `dev`,
[configure a development target](docs/configuration.md#stable-default-branch-with-a-development-target).

### Start a task

The installed workflow guides your agent through the lifecycle. These are the
same commands you can run explicitly:

```bash
seshx begin --create-worktree --harness codex --summary "Add search"
```

**Continue in the worktree printed by `begin`.** Make changes there, stage only
the intended files, then finish:

```bash
git add path/to/changed-file
seshx commit --message "Add search"
seshx validate
seshx integrate --summary "Added search and tests" --rollout none
```

Use your harness identifier: `codex`, `claude`, `antigravity`, or `grok`.
Start other independent tasks from the original checkout; each gets its own worktree.
If the target moves while you work, `seshx catch-up --check` shows what arrived and whether it touches your files;
`seshx catch-up` merges it into your branch before validation. [Catch-up →](docs/commands.md#catch-up)

`--rollout none` means no external setup is needed. For changes requiring manual
configuration or deployment, use `--rollout manual` with a `--follow-up` that starts with
the ID of the open `TASKS.json` task covering it.
[Rollout classifications →](docs/commands.md#integrate)

## How work comes together

```mermaid
flowchart LR
    A[Task A worktree] --> L[Repository lock]
    B[Task B worktree] --> L
    C[Task C worktree] --> L
    L --> I[Merge every waiting session]
    I --> V[Validate combined work once]
    V --> T[Promote to target branch]
    V -. fails .-> H[Validate halves until each failure is alone]
    H --> T
```

The lock holder merges the exact commit of every session waiting for the lock
into one batch, validates the combined tree once, and promotes it. Each session
keeps its own completion summary and follow-ups. A session whose merge conflicts
is left out and integrates alone with the usual conflict prompt. If combined
validation fails, the batch is split and validated in halves, so passing sessions
still promote and only a session that fails alone waits for `resume`. Nothing is
promoted on a tree that was not validated. Set
[`integrationBatching`](docs/configuration.md#integration-batching) to change the
batch size cap or turn batching off for a repository. A tier such as
`TASKS.json` can opt in to
[keep a session's source validation results](docs/configuration.md#reusing-source-validation-when-the-target-moves)
when the target moved only by that tier's paths.

The internal staging branch is separate from your target. Promotion verifies the
expected target commit and preserves dirty checkout state. A blocked promotion
stays recoverable instead of discarding edits. If the target moves on while a
session validates, `integrate` merges the newer target, revalidates and promotes
by itself, up to 3 times
([details](docs/commands.md#integrate)).

Local integration is the default. Optional
[pull-request promotion](docs/configuration.md#optional-pull-request-promotion)
can push and open or update a PR after checks pass. It never merges the PR for you.

Automation that drives many repositories can apply a
[central delivery policy](docs/configuration.md#central-delivery-policy) per
repository, fast-forward the target before a task starts with
`begin --sync-target`, and read [JSON status documents](docs/commands.md#machine-readable-output)
from `begin --json` and `status --session <id> --json`. While `validate`,
`integrate` or `resume` runs, `seshx progress --session <id> --json` shows
each step's state, test counts, output tail and process liveness, the
session's earlier commands with their step times, and why integration reused
or reran source validation ([live progress](docs/progress.md)).
[`seshx adopt <branch | PR-url>`](docs/commands.md#adopt) brings a branch
written elsewhere, such as in a cloud sandbox, into a normal session as one
commit that is validated and integrated locally; agents writing such branches
follow the [cloud-sandbox guidance](CLOUD_SANDBOX_SNIPPET.md).

Teams can share settings and registrations as
[layer files](docs/configuration.md#layered-configuration) that each machine
includes with `seshx config apply`. In the layers' own repository, a validation
command such as `seshx config check --layer sesh/shared.json --var codeRoot=/code --portable`
checks them offline, without a runtime directory.

## Track progress and recover

```bash
seshx queue status                  # See running/waiting build and test commands
seshx dashboard                     # Browse sessions and task checklists
seshx dashboard --web               # Open the local browser dashboard
seshx status --session <session-id>  # Inspect commits, state, and next steps
```

The dashboard shows saved session progress, current tasks, and recovery guidance.
It updates while open; it does not trigger background integration.

If a merge conflicts, the agent resolves and stages the files in the reported
integration worktree, then runs this **from its original source worktree**:

```bash
seshx resume
```

Failed validation or blocked target promotion also preserves recovery state.
Inspect the reported cause before retrying. Never delete locks or reset a
worktree to force progress. [Recovery details →](docs/commands.md#resume)

[`seshx abandon --cancelled`](docs/commands.md#closing-a-cancelled-tasks-session) closes a cancelled ticket's session even with staging or recovery state and releases its dead lock.
It recognizes the session's earlier integration commits as its own, so they don't block lock release.

Two validation failures usually come from the environment, not the code:

- **`Command process group N still had processes ... after the command exited; stopped them`.**
  A command left a child running past a 10-second grace period. The note lists
  what was left; it was stopped, and the command's own exit code decided the
  result. Fix the command as below.
- **`Command process group N still exists after exit`.** A validation command
  left a child running, such as a dotnet build server or an orphaned `sleep`,
  and it could not be stopped. Pass `--disable-build-servers` to dotnet commands and make spawned helpers
  stop their own children. To check a command, run
  `setsid -w sh -c 'echo "pgid $$"; exec <command>'`, then
  `pgrep -l -g <pgid>` lists what it left behind. Once the reported pid and
  pgid are gone, run `seshx queue recover <entry-id> --confirmed-stopped`
  ([recovery steps](docs/build-queue.md#cancellation-and-recovery)), commit
  the fix and rerun `seshx validate`.
- **Tests that refuse to run inside a Git checkout fail at random**, sometimes
  with no output. Concurrent Codex sessions' bwrap sandboxes briefly create
  `/tmp/.git`. Confirm with a direct test run, then run
  `seshx validate --retry "/tmp/.git is gone"`. Never touch the other session or
  `/tmp/.git`.
- **`validate` or `resume` says validation already failed on this exact code.**
  A failed check never runs again on the same code. Commit a change, or pass
  `--retry "<what changed>"` if you fixed something outside the code
  ([details](docs/commands.md#repeating-a-failed-validation)).

## Boundaries worth knowing

- **Local coordination.** JSON state and filesystem locks are designed for a
  personal machine, not distributed coordination across hosts.
- **Your checks define validation.** Registration alone does not prove a change
  is correct. Review and maintain the configured commands.
- **Worktrees are not a sandbox.** Repository code and configured commands run
  with your permissions. Only run code and configuration you trust.
- **Recovery may need judgment.** Ambiguous conflicts, interrupted sessions,
  and uncertain lock ownership may require manual review.
- **Worktrees are retained.** Cleanup is manual; preserve unfinished work and
  recovery data. Dependency checks stop until prerequisites succeed.
- **Harness behavior varies.** Automated tests use fake harnesses; real-provider
  smoke tests are opt-in. [Harness support and differences →](docs/harnesses.md)

## Documentation

| Looking for…                                           | Read                                    |
| ------------------------------------------------------ | --------------------------------------- |
| Setup, upgrades, uninstall, or a renamed installation  | [Installation](docs/installation.md)    |
| Validation, targets, caching, PRs, or delivery policy  | [Configuration](docs/configuration.md)  |
| Every command, dashboard controls, or recovery details | [Command reference](docs/commands.md)   |
| Harness paths, settings, and adapter differences       | [Coding harnesses](docs/harnesses.md)   |
| Tests, benchmarks, signing, or maintainer safeguards   | [Development](docs/development.md)      |
| Moving from the old `codex-integrator` daemon          | [Legacy migration](LEGACY_MIGRATION.md) |
| Architecture and safety requirements                   | [Specification](SPEC.md)                |

### Developing sesh-integrator concurrently

When using this tool to develop itself, use an isolated source worktree and a
stable coordinator installed outside development checkouts. Pin its CLI path
for the entire session and target local `dev`.
After locally promoting installed-code or guidance changes, run
`node scripts/install-local.mjs --session <session-id>` to install and verify
the new snapshot while retaining old pinned coordinators.
[Full self-hosting workflow →](docs/development.md#developing-sesh-integrator-concurrently)

## Contributing

Bug reports and focused pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md)
for setup, tests, and contribution guidance. Report vulnerabilities privately
using [SECURITY.md](SECURITY.md).

Licensed under [MIT](LICENSE).

<sub>`sesh-integrator`, `pintx`, `parallel-integrator`, and `codex-handoff` remain
supported CLI aliases. Existing runtime directories and recovery records are preserved.</sub>

## Execution capability checks

Use `seshx capabilities --recheck` in the agent or shell that will run the task.
`setup`, `doctor`, and lifecycle commands check disposable filesystem and Git
operations. Persist restricted operation with `seshx capabilities --mode manual`;
restore it explicitly with `--mode automatic` and recheck. Repository disablement
remains independent. See [execution readiness and recovery](docs/execution-capabilities.md)
for evidence limits, context changes, cleanup artifacts, and existing sessions.

If validation fails after resolving a local target merge, correct and stage the
reported recovery worktree, then run `seshx resume --accept-staged-resolution`
from the source worktree. This explicit option keeps the failed resolution and
validation evidence, snapshots the correction, and reruns full validation before
promotion. Ordinary `resume` retries the preserved tree while the target stays
put; once the target has advanced, such as with a fix for the failing file, it
rebuilds the reconciliation from the new target and reports both commits
([details](docs/commands.md#resume)).
