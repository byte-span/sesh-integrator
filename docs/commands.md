# Command reference

[Back to the README](../README.md)

Commands below run from the repository root unless stated otherwise.

- [Session task checklists](#session-task-checklists)
- [Finishing without changes](#finishing-without-changes)
- [`dashboard`](#dashboard)
- [`init`](#init)
- [`disable` / `enable`](#disable--enable)
- [`begin`](#begin)
- [Explicit session selection](#explicit-session-selection)
- [`integrate`](#integrate)
- [`resume`](#resume)
- [`adopt`](#adopt)
- [`status`](#status)
- [Machine-readable output](#machine-readable-output)
- [`sessions audit`](#sessions-audit)
- [`sessions idle`](#sessions-idle)
- [`version`](#version)
- [`abandon` / `restore`](#abandon--restore)
- [Failure incidents](#failure-incidents)
- [`reconcile`](#reconcile)
- [`doctor`](#doctor)
- [`skill`](#skill)

For setup and uninstall, see [installation](installation.md). For `register`,
`config apply`, `config check`, validation settings, and target branches, see
[configuration](configuration.md).

Lifecycle and maintenance commands:

```bash
seshx version [--json]
seshx init
seshx config apply [--layer <file>]... [--var <name>=<value>]... [--drop-include <path>]... [--register <repo-path>]... [--check]
seshx config check --layer <file>... [--var <name>=<value>]... [--portable] [--older-coordinators]
seshx disable [repo-path]
seshx enable [repo-path]
seshx draft-checks
seshx register [repo-path] [--auto-config] [--setup-command '<json-array>']... [--moved-from <old-path>]
seshx begin --summary "Implement feature" [--create-worktree] [--no-auto-branch] [--depends-on <session-id>]... [--policy-file <path>] [--sync-target] [--json]
seshx commit --message "Implement feature" [--session <session-id>]
seshx validate [--session <session-id>] [--retry "<what changed>"] [--progress-json]
seshx catch-up [--check | --continue | --abort] [--sync-target] [--session <session-id>] [--json]
seshx integrate --summary "Implemented feature and tests" --rollout <none|applied|automated|manual> [--follow-up "<TASK-ID>: ..."]... [--session <session-id>] [--retry "<what changed>"] [--progress-json]
seshx resume [--session <session-id>] [--accept-staged-resolution] [--retry "<what changed>"] [--json] [--progress-json]
seshx progress --session <session-id> [--json] [--tail [<lines>]] [--no-progress-seconds <n>]
seshx adopt <branch | pull-request-url> --rollout <none|applied|automated|manual> [--follow-up "<TASK-ID>: ..."]... [--summary "..."] [--harness <name>] [--policy-file <path>] [--sync-target] [--retry "<what changed>"] [--json]
seshx guidance cloud-sandbox
seshx incident <ticket-id>
seshx status [--session <session-id>]
seshx status --session <session-id> --json
seshx policy check --file <path> [--repository <owner/name>]
seshx dashboard
seshx finish --no-changes --summary "..." [--session <session-id>] [--satisfied-by <session-id>]
seshx tasks list [--session <session-id>]
seshx tasks add --title "..." [--title "..."]... [--description "..."] [--session <session-id>]
seshx tasks update <task-id> [--title "..."] [--description "..."] [--status pending|in_progress|completed|blocked|skipped] [--reason "..."] [--session <session-id>]
seshx tasks move <task-id> --position <n> [--session <session-id>]
seshx sessions audit [--repo <path>] [--idle-days <n>] [--json]
seshx sessions idle --repo <path>
seshx abandon --session <session-id> --reason "..." [--include-unsaved]
seshx abandon --session <session-id> --superseded-by <session-id> [--reason "..."] [--include-unsaved]
seshx abandon --session <session-id> --cancelled --reason "..."
seshx abandon --all [--repo <path>] [--idle-days <n>] [--bucket <list>] [--include-unsaved] [--apply --reason "..."]
seshx restore --session <session-id>
seshx reconcile [repo-path] [--apply]
seshx audit-legacy
seshx cleanup-guidance [--apply]
seshx doctor
seshx skill install [--replace-unmanaged] [--replace-edited] [--allow-downgrade]
seshx skill status [--json]
seshx skill remove
seshx skill path
seshx benchmark [--runs <n>] [--json] [--check]
```

There are no `run`, `daemon`, `watch`, or service-management commands.
`seshx progress` and `--progress-json` report what a running `validate`,
`integrate` or `resume` is doing; see [live progress](progress.md).

### Session task checklists

After `begin`, the agent creates an ordered checklist tailored to that session:

```bash
seshx tasks add --title "Inspect existing behavior" --title "Implement changes" --title "Verify and integrate"
seshx tasks update 1 --status in_progress
seshx tasks update 1 --status completed
seshx tasks update 2 --status in_progress
seshx tasks list
```

Tasks default to **pending**. Other statuses are **in_progress**, **completed**,
**blocked**, and **skipped**. Only one task may be in progress per session; finish
or change its status before starting another. Blocked and skipped tasks require
`--reason "..."`. Changing to another status clears the old reason. Task progress
is independent of Git integration status and never substitutes for validation.
Agents explicitly update tasks; the tool does not infer coding activity.

Use `tasks add` for discoveries, `tasks update <id>` to clarify titles or
change descriptions/statuses, and `tasks move <id> --position <n>` to reorder.
IDs remain stable when positions change. Split a task by adding its replacement
steps and skipping the original with a reason. Completed and skipped entries
remain visible; there is no delete/reset operation. Reopen a task by setting it
pending or in progress. Pass an empty description to clear it. A description
on a multi-title add applies to all the new tasks. Never record secret values.

Commands infer the current source session or a single matching session from the
launch checkout. Multiple matches require `--session <session-id>`. Mutations
must run in the session's registered, enabled repository. Updates remain available
after integration so the agent can finish recording its checklist. Explicit
`tasks list --session <id>` works outside the repository and while disabled.
`status --session <id>` also includes the complete checklist.

Checklists are stored in optional `tasks` and `tasksUpdatedAt` fields in
`<runtime>/sessions/<session-id>.json`. Each task records a stable numeric ID,
title, optional description, status, optional reason, and creation/update times.
Each edit also refreshes the session's [`lastActivityAt`
heartbeat](#last-activity-heartbeat); `tasks list` does not.
Existing sessions need no migration and display “No tasks yet” until populated.
Atomic writes and a short per-session record lock serialize checklist edits with
lifecycle saves, preserving task edits made during long-running validation.
Interrupted record locks fail after a bounded wait and report their path for
inspection; they are never silently reclaimed.

The current-task label shows the in-progress task's name, otherwise Not started,
Between tasks, Blocked, All tasks skipped, or Tasks finished. Closed no-change
sessions show No changes needed and abandoned sessions show Abandoned; neither
accepts checklist edits until restored or replaced. Completed/total counts include skipped tasks
in the total and report skipped counts separately in details. A checklist is
complete when every task is completed or skipped; this does not mean integration
or external rollout has completed.

### Finishing without changes

When the requested work is already present, complete or skip every checklist
task, then run `seshx finish --no-changes --summary "Already implemented"`.
Use `--session <id>` to select a session explicitly and optionally
`--satisfied-by <successful-session-id>` to reference the earlier integration.
The CLI verifies that reference belongs to this repository, was successfully
promoted, and its source commit is present in this session's base. It preserves
any recorded PR review and rollout obligations from that integration.

The command requires an unchanged source branch/commit and observable working-tree
baseline, with no integration/recovery state or unfinished checklist tasks. It
records the terminal session status `no_changes`, a finish time, and the reason.
It does not validate, commit, integrate, push, or alter working files. Existing
baseline changes stay untouched. Repeating finish for the same closed session
reports the existing result; further task edits require a new session.

No-change sessions appear under Completed and All, labeled No changes needed,
and disappear from Active. An all-skipped checklist displays `2 skipped`, for
example, rather than `0/2`. Before the session is closed its current-task label
says All tasks skipped; completing/skipping tasks alone does not close a session.
Mixed progress includes its skipped count. Dependencies still require an actual
successful integration; reference the successful session rather than a no-change
inspection session. Old sessions are never silently closed based on task status.

### `dashboard`

#### Local web dashboard

Run `seshx dashboard --web` to start a local web server and open your browser.
It binds to `127.0.0.1` on an available port and prints the URL. No account,
external service, database, or internet connection is required. It shows the
sessions stored on this machine; it does not connect to another computer.

```bash
seshx dashboard --web
seshx dashboard --web --no-open       # Print the URL without opening a browser
seshx dashboard --web --port 4317     # Choose a consistent local port
```

The command stays in the foreground. Ctrl+C or SIGTERM stops it and releases
its file watchers and browser connections. A command started by the dashboard
finishes before shutdown; the terminal explains when it is waiting. Closing a
browser tab leaves the server running until you stop the CLI. Each invocation
starts its own server; a port already in use is reported rather than replaced.

Choose a repository, search sessions, and filter by Active, Needs attention,
Finished, All sessions, or Abandoned. [Abandoned](#abandon--restore) sessions
appear only under Abandoned, are excluded from repository counts, and offer no
actions. The list is a compact table with one line per
session: Session, Repository, Current task, Tasks, Status, and Updated. Hover a
truncated cell for its full text. Choosing a repository hides the Repository
column; narrow panes hide Current task, then Repository and Tasks.
Select a session for its checklist, saved milestones,
source/validation/promotion details, and follow-ups. On smaller screens, use
Back to sessions to return from details. `/` focuses search. The theme follows
your system initially; Light theme / Dark theme saves your browser preference.
Type in Filter repositories to narrow the repository panel by name; include `/`
to match full paths. Enter opens the first match, Escape clears the filter, and
the chosen repository stays listed. Drag the repository panel’s right edge to resize it. The divider also supports
Left/Right arrows (Shift for larger steps), Home/End for its limits, and a
double-click to reset. Width is remembered in the browser for this address;
`--port` keeps that address consistent between launches. On small screens the
repository list remains a horizontal strip.
Updates preserve selection and detail scroll position; the last update time is
shown at the bottom right. Disconnection and refresh
errors are shown with retry guidance. Status reflects saved records, not agent
process liveness.

The web checklist is read-only: agents maintain its items and statuses through
the CLI. Validate, Integrate, and Resume run the existing CLI in
the selected session's source worktree, using its retained coordinator when
available. Actions require an explicit form submission. Integration collects the
completion summary, rollout classification, and manual follow-ups; the CLI keeps
its normal validation, locking, Git, and PR-promotion safeguards. The web server
rejects stale session/configuration confirmations and permits only one dashboard
command at a time. Resolve and stage conflicts outside the dashboard before
Resume. Browser output shows the most recent 128K characters of command output; normal
CLI evidence remains in the runtime. Closing a tab does not cancel a command.

Settings, at the bottom of the repository panel, opens four tabs. Arrow keys,
Home and End move between them, and the dashboard reopens the last one used:

- **Global**: default target branch, default pull-request reviewers and
  assignees, lock wait, conflict resolution mode, delivery policy file, and
  the program each agent harness runs. Leave a harness empty to use its
  default on `PATH`.
- **Repository**: choose a registered repository (the panel's selection by
  default). Edit enablement, signing program, target branch override,
  pull-request promotion (mode, production branch, remote, reviewers,
  assignees), validation reuse, setup failure policy, and conflict
  instructions. Registration facts are read-only. **Edit in JSON** opens this
  repository's entry in the JSON tab to change its commands and validation
  tiers.
- **JSON**: edit the whole `config.json`, including commands, validation
  tiers and harness commands. The editor shows parse errors as you type;
  Format re-indents, and Ctrl/Cmd+S saves. Saving first shows the changed
  settings and a line diff, and warns when the change affects programs seshx
  runs. It opens even when the file is invalid, so you can repair it.
  Repositories cannot be added, removed or moved here: use `seshx register`,
  and keep each `path` and `gitCommonDir`.
- **History**: earlier versions of `config.json`. The **History** button in
  the Settings header opens the same list in a dialog from any tab.

Branch, remote, program, reviewer and assignee fields suggest values as you
type. Type to filter, use the arrow keys to move through the list, Enter to
choose, and Escape to close it. Any typed value is still accepted:

- **Default target branch** lists branches across all registered
  repositories, most common first, with how many have each (for example
  `dev — 4 of 5 repos`).
- **Target branch**, **Production branch** and **Remote** list that
  repository's branches and Git remotes. Production branch also lists the
  chosen remote's branches.
- A branch that does not exist is offered as **Use new branch "name"**.
  Saving stores only the name and never creates Git branches; a warning names
  the repositories that lack it. Create it there before integrating.
- **Reviewers** and **Assignees** are chips. Type a name and press Enter (or a
  comma or space), or choose a name already used in the configuration; teams
  are suggested only as reviewers. Backspace in the empty field removes the
  last chip, and × removes any one.
- **Signing program** and agent commands suggest programs found on `PATH`,
  such as `gpg`, `gpg2` and `ssh-keygen`, by name and by full path.

Suggestions come from the read-only `GET /api/settings/suggestions`, which
lists local and remote-tracking branches with `git for-each-ref`, without the
staging branch and seshx task branches. If it fails, the fields work as plain
text inputs.

Save changes writes only the fields you changed to the runtime `config.json`,
under the configuration lock. The server refuses values the CLI would reject,
forms loaded before another edit, and repository changes while that
repository's integration lock is held. Leave a field empty to inherit its
default. Discard changes reloads the saved values. JSON saves rewrite the file
with two-space indentation and lock every repository whose entry or
enablement changed.

**History** lists earlier versions of `config.json` with when each was
replaced and by what. Every change from the CLI (`register`, `enable`,
`disable`) or the dashboard keeps the replaced file in the runtime's
`config-history/` folder; the newest 20 are kept. **Compare with current**
shows a diff. **Restore** opens the same **Save config.json?** confirmation,
with the changed settings and diff, and saves only when you choose Save
config.json; Cancel changes nothing. Restoring never loads the version into
the JSON editor: unsaved edits in any tab stay in place, and the confirmation
names the tabs that have them. Those edits are then out of date, so copy what
you need and choose Discard changes before saving that tab. A restore goes
through the same checks as a JSON save and keeps the version it replaces, so
it can be undone.

The server rejects foreign Host/Origin headers and cross-site requests. It has
no remote-listening or tunnel option. If a browser cannot be opened, use the
printed URL on the same machine. Existing terminal dashboard behavior is unchanged.

#### Terminal dashboard

Run `seshx dashboard` in an interactive terminal to browse all
registered repositories and their sessions. The dashboard shows a compact session
table with separate Repository, Session description, Current task, Progress, and
Session status columns. The session description always shows the overall purpose;
Current task shows the current checklist step, and Progress shows completed/total.
Completed sessions show Complete under Current task. Sessions without checklists
show No tasks yet and a dash for progress. Narrow tables use three labeled lines
per session to keep the description, current task, progress, and status readable. The selected-item pane shows the ordered checklist, task
descriptions and blocked/skipped reasons, next-action guidance, saved milestones,
and the full session record. Active is the default filter and includes all
unfinished sessions, including blocked sessions. Completed, All and Abandoned
are available through the status filter. Abandoned sessions appear only under
Abandoned, never count as active or needing attention, and offer no actions;
their details show the reason and restore command. Task updates contribute to sorting and search;
blocked tasks appear in the needs-attention filter. Sessions default to most recent saved event first. Optional priority sorting
puts blockers first, then the latest saved event.
Activity and update times reflect recorded evidence, not a live process monitor.
Both dashboards label an active session with no recorded activity for at least a
day as Idle Nd (whole days) instead of In progress; its stored status stays
active. Use `seshx abandon --all --idle-days <n>` to preview closing idle records.
Wide terminals (at least 111 columns and 20 rows) show the split layout;
smaller terminals use a compact list with full details available through Enter.
At 115 columns and 27 rows, a framed header and main area, a table heading rule,
detail-section dividers, and a separated footer give each section a clear boundary.
Truecolor terminals get a dark navy palette; other terminals use basic ANSI
colors. UTF-8 terminals use a subtle Unicode divider, with ASCII as the fallback.
`NO_COLOR` disables styling. Browsing never writes configuration or session state,
and automatic updates run only while the dashboard is open. It watches session
and configuration directories, batches file events for 150 ms, and refreshes
every 30 seconds as a fallback. Watchers and timers stop when it closes.

Use Up/Down to select, `/` to search task/repository/branch/session text, Left/Right (or `f`) to
cycle status filters, `p` to open the repository picker, and `s` to open the
sort picker (priority, updated, or repository). In either picker, Up/Down moves
the highlight, Enter applies the selection, and Escape cancels. Search applies as you type; Enter finishes and
Escape restores the previous query.
Session ordering follows saved update times; browsing does not read Git.
Automatic updates preserve selection, filters, and detail scroll position.
Updates wait while searching, using a picker, editing a form, confirming an
action, or viewing command output, then resume when browsing resumes. Last refresh shows the exact UTC date/time when
data was loaded and changes only when data is refreshed. Details include the
exact UTC session start time.
Use Tab to switch focus between the session list and selected-item pane.
Up/Down and Page Up/Down move through the focused area; Home/End jump to its
boundaries. The pane keeps its session title and status pinned, with the next
action first and the task checklist after session details. Detail labels are
bold, with aligned values in wide panels and stacked values in narrow panels.
Tasks use Status, #, and Task columns; titles wrap, with muted descriptions and
reasons underneath. Very narrow panels stack each task beneath its status and
number.
A separate footer
labels the visible line range and whether more content is above or below.
Scroll positions are retained per session across selection changes and live
refreshes, and clamped when content shrinks.
Use Enter to expand details, `r` to refresh immediately, and `q` to quit.
In compact terminals, Tab also opens full details; Tab/Escape returns to the list. From either view, `v` validates,
`i` integrates, and `R` resumes a preserved integration (`s` remains a resume
alias in details). Unavailable actions show a reason. Escape returns or cancels
a form. The dashboard requires at least 36 columns and 10 rows; resize the
terminal if prompted. Saved text is shown as terminal-safe ASCII; original
Unicode data remains unchanged.

Actions require confirmation and run the existing CLI in the selected source
worktree with an explicit session ID. Integration collects a completion summary,
one of `none`, `applied`, `automated`, or `manual`, and one or more separate
follow-ups for manual rollout. A ready session retains its saved rollout contract.
Review the confirmation with Up/Down, then press `y` to run. The CLI retains its
normal Git, dependency, validation, recovery, and configured PR-promotion checks.
Changes to saved session/configuration data cancel a stale confirmation.

Command output stays in the normal terminal scrollback. After completion, Enter
returns to refreshed details and `q` quits. Ctrl-C interrupts a running command
using normal terminal signals; inspect its preserved result before retrying.
Resolve and stage conflicts outside the dashboard before choosing Resume.
For redirected output or a noninteractive terminal, use `seshx status`.

### `init`

Creates, without overwriting an existing configuration:

```text
~/.sesh-integrator/
├── config.json
├── state.json
├── codex-home/
├── sessions/
├── indexes/
├── performance/
├── cache/
├── recovery-bundles/
├── recovery-worktrees/
├── incidents/
├── locks/
├── logs/
├── source-worktrees/
└── worktrees/
```

Integration recovery is durable and session-isolated. Before any integration
attempt mutates staging or target refs, the CLI writes a hash-verified manifest
under `recovery-bundles/` and immutable Git refs under
`refs/codex-handoff/recovery/`. Failed attempts remain recoverable even when a
newer session advances staging or the shared integration worktree disappears.
`resume` rebuilds a fresh detached worktree from the bundle and reconciles it
under the repository lock. Bundles are archived only after successful
promotion; failed bundles are not age-cleaned.

Set `PARALLEL_INTEGRATOR_HOME` to use a different runtime root, including in tests.

### `disable` / `enable`

Run `seshx disable` from a repository or any subdirectory to opt it out.
Use `seshx enable` to reverse it. Both accept an optional repository path.
The setting covers all linked worktrees, including repositories that have not
been registered or do not yet have an initial commit. A separate clone has its
own setting.

Opt-outs are stored as canonical Git common-directory paths in the optional
`disabledRepositories` array in the selected runtime's `config.json`:

```json
{ "disabledRepositories": ["/absolute/path/to/project/.git"] }
```

While disabled, `begin`, `commit`, `validate`, `integrate`, `resume`, and
`reconcile --apply` refuse execution. `register` remains available and preserves
the opt-out, including with `--auto-config`; it skips target branch creation
while disabled. Configuration, sessions, branches, and worktrees are retained.
`enable` only clears the opt-out; it does not register or resume the repository.
`status` reports registration and enablement separately; inspection commands
remain available. The workflow skips disabled repositories and uses their normal
development instructions.

Enablement changes refuse an existing integration lock, including an unknown or
stale lock, without removing it. Retry after the integration finishes; inspect
leftover locks manually. Integrations waiting for a lock recheck enablement
before proceeding. Already-running source setup, commit, or validation commands
are not cancelled. Prefer these commands over editing config during execution.

### `begin`

For a Codex CLI task launched from an ordinary checkout, create the session in
a separate source worktree:

```bash
seshx begin --create-worktree --summary "Implement comment editing"
```

The command creates a unique branch and linked worktree below
`~/.sesh-integrator/source-worktrees/`, records the original launch checkout, and
prints `Continue task in: <path>`. Run every edit, `commit`, `validate`,
`integrate`, and `resume` from that printed path. If the current checkout is
already a linked worktree, the flag reuses it. Dirty and staged state in an
ordinary launch checkout is neither moved nor modified.

Starting another `--create-worktree` task from the same ordinary checkout is
allowed while earlier sessions remain active or recoverable. Each task receives
a separate branch and source worktree; only integration and promotion are
serialized by the repository lock.

For deliberate in-place use, omit `--create-worktree`.

`begin` first records an observable Git baseline, then runs centrally configured setup commands and creates a unique
`codex/session-...` branch when the worktree is detached or on the registered
default branch. Failed auto-configured setup warns and continues; failed
explicit setup stops. Existing non-default branches are unchanged.

The baseline stores each status, raw worktree diff, staged raw diff, and index
probe with separate stdout, stderr, and exit status, plus per-path observable
metadata. Pre-existing unstaged changes may remain when they are observably
unchanged and outside the eventual task commit. A tracked path that is already
permission-denied may likewise remain: the CLI warns, preserves it, and makes no
claim about its disk contents. Staged baseline changes are rejected.

Validation, integration, and resume compare the source worktree with that
baseline. A baseline-inaccessible path is allowed only while it remains tracked,
unstaged, outside the task diff, and observably unchanged. New errors, staged
paths, genuine deletions or modifications, and task commits that absorb a
baseline-dirty path still block with a path-specific reason. Setup-created Git
changes are detected because setup runs after baseline capture.

Repeat `--depends-on` for explicit dependencies. Pass `--no-auto-branch` only when strict detached/default-branch rejection is desired. `begin` always rejects unregistered worktrees, staged baseline changes, indeterminate new errors, the integration branch, unknown dependencies, and duplicate active sessions attached to the same source worktree. An active managed session launched from an ordinary checkout does not block another isolated task from that checkout.

`--create-worktree` cannot be combined with `--no-auto-branch`. A failed begin
preserves any newly created source worktree and reports its path rather than
discarding possible setup-created state.

Sessions created by versions that did not record an observable Git baseline
fail validation/integration with a migration message asking you to begin a new
session; they are never silently interpreted using weaker cleanliness rules.

#### Delivery policy, target sync and JSON output

```bash
seshx begin --create-worktree --sync-target --json \
  --policy-file delivery-policy.json --harness claude --summary "PC-1: Add search"
```

- `--policy-file <path>` applies a
  [central delivery policy](configuration.md#central-delivery-policy) and
  records the repository's resolved rule on the session as `delivery`. Without
  it, the global `deliveryPolicyFile` applies when configured. A missing or
  invalid file fails `begin` before anything changes.
- `--sync-target` fetches the target branch from its remote and moves the local
  target only by fast-forward, before the worktree is created. It runs under
  the repository integration lock. The remote is the policy's (or the
  repository's) pull-request `remote`, else `origin`.
- `--json` prints one [status document](#machine-readable-output) with `sync`
  on stdout; all human output, including setup output, goes to stderr.

`--sync-target` never resets, forces or discards anything:

| Result             | Meaning                                                                          | `begin`   |
| ------------------ | -------------------------------------------------------------------------------- | --------- |
| `fast-forwarded`   | Local target moved to the remote commit, or was created there when absent.       | continues |
| `up-to-date`       | Local target already equals the remote.                                          | continues |
| `local-ahead`      | Local target already contains the remote commit; it is left unchanged.           | continues |
| `no-remote-branch` | The remote has no such branch, or the remote is not configured (`remote: null`). | continues |
| `target_diverged`  | Local and remote targets have diverged; see [`restore-target`](#restore-target). | fails     |
| `target_dirty`     | The checked-out target worktree has changes or an unfinished operation.          | fails     |
| `fetch_failed`     | The remote could not be inspected or fetched.                                    | fails     |

A clean checked-out target worktree is fast-forwarded in place with
`git merge --ff-only`; an unchecked-out target ref is updated atomically
against its previous value. A dirty checkout fails only when the target must
move. Failures change no ref, worktree or session.

### Explicit session selection

Lifecycle commands continue to infer a session when run in its source worktree.
They may also be run from another checkout of the same repository with
`--session <session-id>`. A shared launch checkout automatically selects its
only matching session; when multiple sessions match, the command lists them and
requires `--session`. `status --session <session-id>` filters the report to one
session.

### `integrate`

After staging only the focused task paths, create the source commit and run
tiered validation:

```bash
seshx commit --message "Implement comment editing"
seshx validate
seshx integrate --summary "Implemented comment editing and tests" --rollout none
```

#### Repeating a failed validation

A check that failed never runs again on the same code. `validate`, `integrate`,
`resume` and `adopt` refuse with "Validation already failed on this exact code;
nothing changed" (error code `validation_already_failed`) and name the earlier
failure and its log. The session keeps its state. To go on:

- change the code and commit it. A target that moved also makes new code to
  check, when `resume` rebuilds on it;
- or, when you want the same code checked again, or fixed something outside it
  that caused the failure, run the same command once with
  `--retry "<what changed>"`. If it fails again, it is refused again.

The dashboard's validate, integrate and resume actions pass `--retry`, since a
person chose them. A check that was killed, could not start, or timed out
waiting for a resource says nothing about the code and can simply be rerun.

#### Rollout and follow-ups

Every integration must classify external-state rollout as `none`, `applied`,
`automated`, or `manual`. Manual rollout requires at least one explicit
`--follow-up`. This technology-neutral contract covers any change whose effect
depends on another system; promoting source never implies that external state
was applied.

Integration and recovery results print a `Completion summary` containing the session
ID, source commit, staging integration commit, target promotion, pull request
URL when present, and every recorded manual action in full. Retrieve it again
with `seshx status --session <session-id>`. Status also separates current
integration prerequisites from external actions. Successful recovery removes
resolved integration blockers; it does not imply that external setup occurred.
`automated` reports delegation, not verified external completion. Legacy sessions
without rollout metadata report incomplete requirements instead of claiming no
manual work remains.

Use one repeatable `--follow-up` per outstanding action. Start it with the ID
of the open task in the repository's `TASKS.json` that covers the action, then
specify what to do, where (system, repository/project, environment), and exact
configuration names verified from non-secret source/configuration. For example:

```text
--follow-up "REL-004: On a trusted machine, add CWS_CLIENT_ID, CWS_CLIENT_SECRET, and CWS_REFRESH_TOKEN to the release repository's chrome-web-store GitHub environment."
```

Integration reads `TASKS.json` at the source commit and refuses a follow-up
without a task ID, with an ID it does not list, or with a completed task. Add or
update the task in the same session when none covers the action. A repository
without `TASKS.json` cannot record manual follow-ups: ask the user where to track
the action (for example, add a `TASKS.json` task register). The pull request's own
review and merge is listed automatically and needs no task. Retries keep the
originally recorded follow-ups, so earlier sessions stay recoverable.

Add a separate action listing the verified Actions variable names and their
destination when variables are required; do not guess their names. Credential
values must never enter arguments, session records, or output. Documentation
links supplement known steps rather than replacing them.

The CLI enforces a rollout classification and nonempty manual actions that each
name an open task, and preserves their text across retry/recovery. It cannot verify actionability,
external completion, secret-free input, or the agent's final response. The skill
and managed instructions require a final action-by-action check that preserves
destinations and configuration names even when concise. Resolved prerequisites
belong in completed work, not the outstanding list. Recorded follow-ups remain
a declaration snapshot; the referenced task is the tracker: if an action is later
completed with evidence, the agent reports it separately as completed. The CLI
does not infer resolution from error text or remove external steps on recovery.

No session schema migration or new flags are needed; recorded follow-ups from
earlier sessions remain supported. After rebuilding the CLI, refresh installed guidance
with `./scripts/install-skill.sh` and `node scripts/sync-managed-guidance.mjs`.
The latter updates only the managed block in global guidance; registered
repositories are not modified. Start a new agent session to load
the updated instructions. Rebuilding suffices for an existing CLI symlink pointing
to this checkout's `dist/cli.js`; other installations must update their CLI too.

The ready SHA and timestamp are persisted before dependency or lock checks. Dependencies must already have succeeded. Simultaneous processes wait on an atomic per-repository directory lock, then merge against the current staging branch. Under that lock the CLI records the target's exact expected commit. The mutable source branch name is never merged.

When several sessions wait for the lock, the next holder may integrate them
together as an [integration batch](configuration.md#integration-batching). A
waiting `integrate` then prints `Joined integration batch <id> led by <session>`
and does not time out while that leader works on it. Once the batch resolves the
session, the process exits with the session's own completion summary: promoted
at the shared batch commit, or the result of integrating it alone after a
combined validation failed. A session left out because its merge conflicts
keeps waiting and then integrates alone with the normal conflict prompt.

To validate sessions together on purpose, start their `integrate` commands at
the same time and give each the others with `--batch-with <session-id>`
(repeatable). Whichever takes the lock first waits up to 2 minutes for the named
sessions to start waiting, prints `waiting for <ids> to join (--batch-with)`,
then claims them all, even past `maxSessions` (up to 64). A named session that
already ended, was integrated, joined another batch or whose `integrate`
exited is not waited for. Batching must be enabled for the repository.

The staging branch starts from, or safely fast-forwards to, the current target.
`integrate` re-reads the local target once the integration worktree exists, so
a target synced or committed after the baseline was captured is integrated
onto, and the output names both commits. A detached session-owned integration
worktree also starts from the target when staging is behind it, never from the
stale staging tip.
After setup, validation, and signing pass, the exact validated staging commit is
promoted. An unheld target uses atomic `update-ref` with the expected old SHA
when no post-integration commands are configured. A target checked out in one clean worktree is
fast-forwarded there and verified so its ref, index, and files remain aligned.

If the target moved forward after validation, so the validated commit is no
longer a fast-forward of it, `integrate` re-integrates automatically: it runs
the same [local target reconciliation](#resume) as `resume`, merging the new
target in a session-owned recovery worktree, revalidating fully and promoting.
Each re-integration prints the target commit it merges and is recorded in
`session.targetReintegrations` (see [JSON output](#machine-readable-output))
and the completion summary. One run re-integrates at most 3 times; if the
target is still moving, the session stops in `promotion_pending` with a
message that the target kept moving, and `resume` continues once it settles.
A conflict with the session's changes stops for review as on `resume`.
To meet such moves earlier, while the task still runs, use [`catch-up`](#catch-up).
A dirty, inaccessible, or rewritten target is never reset or re-integrated:
the session becomes `promotion_pending` and the validated staging commit is
preserved for `resume`. Untracked Claude Code desktop worktrees under
`.claude/worktrees/` do not make the target dirty; tracked changes there and
any other untracked path still do.

When the staged integration tree equals the source-validated tree, matching
integration commands reuse their exact-tree results; integration-only commands
still run. Retries reuse successes only while every fingerprint remains exact.
When the target moved only by paths of a tier that sets
[`reuseSourceValidationOnTargetMove`](configuration.md#reusing-source-validation-when-the-target-moves),
that tier's integration commands run on the merged tree and the other source
results are reused; `integrate` prints which commands were reused and why.

On conflict, `integrate` preserves the merge and saves a contextual prompt under
`~/.sesh-integrator/logs/`. The workflow skill directs the current agent session to
resolve and stage the preserved worktree, then runs `seshx resume` from
the source worktree. `resume` reacquires the repository lock, verifies the exact
source commit, integration HEAD, merge target, branch, and resolved index, then
validates and commits. This default path makes no nested model request.

#### Stale locks and leftovers of finished sessions

A lock whose owner process is gone on this computer is reclaimed by the next
command that needs it, only when its session is finished (`succeeded`,
`no_changes`, `abandoned`, or no record) and is not the one asking:

- A clean integration worktree: the lock is removed.
- An unfinished merge there, with no unresolved files and no unstaged or
  untracked changes, that no unfinished session may resume (none has a
  `MERGE_HEAD` as its ready commit and this worktree as its integration
  worktree): the staged result is saved, the merge is aborted, then the lock is
  removed. The backup is a ref, `refs/sesh-integrator/stale-merges/<time>-<session>`,
  pointing at the staged tree, plus `merge.json` and `staged.diff` in
  `~/.sesh-integrator/stale-merges/<time>-<session>/`. Inspect it with the
  `git diff` command `merge.json` names.
- Anything else stops with the exact fix, changing nothing.

An unfinished owner session, or a live owner process, is never touched: the
error names `seshx resume --session <id>`, or `seshx abandon --session <id>
--cancelled` when its task was cancelled.

One exception: a session's own `integrate` that died mid-merge (a paused or
powered-off machine). When the session asking holds the dead lock itself, is
still `ready` with no conflict handed off, and its integration worktree holds
an unfinished merge of exactly its ready commit with nothing that aborting
could lose, that merge is saved and aborted as above, the lock is removed, and
the integration is redone from the ready commit. A newer recovery manifest the
dead run wrote before saving the session is adopted when it is hash-linked to
the recorded one and adds only merge or validation evidence. Anything else
still stops for a manual check. The same leftover merge with no lock left
(the lock was already reclaimed) is saved and aborted by the next `integrate`
before it merges again; any other leftover merge stops with the reason,
changing nothing.

Build-queue command entries left `running` by a dead owner are released the
same way by the next queued command, once the owner's session record is
finished, or is the session asking (its own earlier run), and no process it
started still runs: none names it as parent or process group, and on Linux none
works inside its directory. A session with no record in this runtime, or a
process that may still run, keeps the entry and the `queue recover`
instructions. Validation turns of dead owners were already
released at the next turn.

Each cleanup prints one line naming what was removed and where its backup is.

Set `conflictResolutionMode` to `nested-agent` to invoke the session's recorded
harness for conflict resolution. `nested-codex` remains a compatibility alias
for the same mode. Nested calls require the selected CLI's local authentication
and network access; failure preserves the merge for current-session recovery.

### `catch-up`

Keeps a running session close to a target that moved while it worked, so late
conflicts and cross-file breakage show up while the agent still has context.
Re-integration at promotion (above) stays as the safety net.

```bash
seshx catch-up --check [--sync-target] [--session <id>] [--json]   # report only
seshx catch-up [--sync-target] [--session <id>] [--json]           # merge the target tip
seshx catch-up --continue [--session <id>] [--json]                # commit a resolved merge
seshx catch-up --abort [--session <id>] [--json]                   # drop a conflicted merge
```

- `--check` reports whether the target has commits the session lacks, which
  commits (up to 50 listed) and files they change, the files the session
  changed since its base (committed, uncommitted and untracked), and their
  `overlap`. `recommendation` is `merge-now` on overlap,
  `merge-before-validation` without, or `none`.
- `--sync-target` first fast-forwards the local target from its remote, as
  [`begin --sync-target`](#delivery-policy-target-sync-and-json-output) does.
- Without a mode, the target tip is merged into the source branch with a merge
  commit. Tracked changes must be committed first (`seshx commit`); untracked
  files may stay. On conflicts the merge stays in the source worktree:
  resolve and stage the files there, then run `--continue`, which refuses while
  unmerged files, conflict markers or unstaged changes remain. Until then
  `commit`, `validate` and `integrate` refuse to run.
- After a merge, the session's base becomes the merged target commit:
  validation tiers, changed paths and the integration count only the session's
  own changes. Validation still runs in full on the merged tree; overlap never
  shortens it.

Each merge is recorded in `session.targetCatchUps` and the completion summary.
The catch-up document, `sesh-integrator/catch-up@1`, has `session`, `result`
(`checked`, `up-to-date`, `merged`, `conflicted`, `continued` or `aborted`),
`sync`, `targetBranch`, `base`, `head`, `targetCommit`, `moved`, `commitCount`,
`commits` (`sha`, `subject`), `targetFiles`, `sessionFiles`, `overlap`,
`recommendation`, `mergeCommit`, `conflictedFiles`, `pending` and `catchUps`.
A merge reports the target as it was before merging.

### `resume`

After the workflow has resolved and staged a preserved merge, it runs this from
the original source worktree:

```bash
seshx resume
```

Do not run it from the integration worktree. It resumes only the matching
`needs_review`, `validation_pending`, or `promotion_pending` session and refuses changed source snapshots, mismatched merge
commits, unresolved files, or a moved integration branch. It also retries an
unchanged clean merge after validation or commit creation failed, but only when
the staged tree exactly matches Git's reconstructed merge tree. After a failed
validation that also needs [`--retry`](#repeating-a-failed-validation).

If an older coordinator repeatedly recreates a recovery conflict, install a
compatible fixed release, then run its absolute CLI path from the original source
worktree: `node /absolute/path/to/fixed/dist/cli.js resume --session <session-id>`.
The command records the recovery coordinator while retaining the original one.
It recognizes the existing attempt's detached recovery merge, preserves partial
resolutions, and imports the fully staged resolution before reconstruction.
Do not edit session records, recovery manifests, refs, or retained executables.

If another session already re-landed the work, do not resume. Close the stuck
session with `seshx abandon --session <session-id> --superseded-by <successful-session-id>`;
see [Closing a superseded session](#closing-a-superseded-session).

For `promotion_pending`, an unchanged target retries the exact validated staging
commit. If the local target advanced normally from the recorded baseline,
`resume` merges that exact target commit with the preserved result in a detached
session-owned recovery worktree under the repository lock. Later staging history
is included when it contains the preserved result. Full integration validation
runs without source-tier cache reuse, then promotion uses the newly observed
expected-old SHA and safely synchronizes the checked-out target. The recorded
ready source and original bundle snapshots remain unchanged.

If the target moves again before the reconciled result is promoted, `resume`
re-integrates onto the newer target automatically, like
[`integrate`](#integrate), at most 3 times per run; after that the session stays
`promotion_pending` with a message that the target kept moving, and a later
`resume` continues. Rewritten target history or staging history that no longer
contains the result requires ancestry review, not an expected-SHA override.
Conflicts use the saved current-agent prompt: resolve and stage the named worktree,
do not commit, then resume. Failed validation preserves the exact resolved tree
in `validation_pending`, even if that disposable worktree is later lost.
Recovery inputs, resolved trees, validations and results are appended to the
bundle with immutable Git refs. Hash-linked local recovery evidence can repair
an interrupted session-pointer publication; unknown or corrupted evidence stops
recovery. A leftover repository lock still requires safe owner/state inspection.
Post-integration failures remain resumable and rerun their configured checks from
the promoted target worktree.

Other sessions keep integrating while a local recovery waits for a conflict fix
or a retry, so each `resume` re-reads staging before using the staging commit
the recovery recorded when it started:

- **Unchanged:** the attempt continues as before.
- **Result already on the target:** another session's promotion delivered the
  validated result. The session is recorded as integrated through that
  promotion without a new commit, its recovery bundle is archived, and the
  stale attempt, including any committed result, stays in
  `localTargetRecoveryHistory`.
- **Moved forward, still containing the recorded commit:** the stale attempt
  moves to history and reconciliation restarts from the new staging with full
  validation. A staged correction for the stale attempt is not used.
- **No longer containing the recorded commit:** the session stays in
  `needs_review` with a message naming the commits, for ancestry review.

Stale recovery worktrees are preserved in every case.

A recovery snapshot that failed validation is replayed unchanged while the
local target stays where it was. When the target has advanced past the commit
the snapshot merged, such as with a fix for a file the session never changed,
`resume` rebuilds the reconciliation instead: the stale snapshot moves to
`localTargetRecoveryHistory`, a new recovery worktree merges the current target
into the session's validated result, and full validation runs. The output names
both target commits, and `resume --json` and `status --json` report them in
`session.localTargetRebuild`. A conflict while rebuilding stops with the
conflicted files named; resolve and stage them in the new worktree, then
resume. A staged correction passed with `--accept-staged-resolution`, and a
rewritten target, keep the old snapshot.

A validation failure leaves that session's integration worktree intact, records `validation_pending`, releases the one-shot lock, and exits nonzero so the agent can assess the evidence and resume safely. An unresolved conflict records `needs_review`. Later sessions use detached session-owned integration worktrees when the canonical worktree contains preserved review state, and atomically advance staging only after validation. A failed post-integration command also records `needs_review`, but preserves the already-promoted target commit; its command, exit code, stdout, and stderr remain in the session record for diagnosis. If post-integration commands are configured and the target is not checked out in exactly one clean accessible worktree, promotion remains pending. Post-integration commands are skipped when the ready commit was already present and the staging branch did not advance. The source worktree is never modified.

Every integration validation failure records `validation_pending`, including
its command, declared or unclassified status, attempt limit, resource keys,
failure time, exit code, a bounded redacted output tail, the full log path,
failing test names or first error line, and build queue load
([failure evidence](build-queue.md#failure-evidence)). After the agent assesses the preserved evidence, `resume` verifies
the clean merge, reacquires its resources, and retries validation.
`resume` only ever retries the preserved ready commit; when the session's own
code must change, [`reopen`](#reopen) it first.

### `reopen`

```bash
seshx reopen --session <session-id> --reason "<what will change>" [--json]
```

Returns a session whose integration validation failed on its own code
(`validation_pending`, or `needs_review` with an integration validation
failure) to `active`, so a fix can be committed, validated and integrated
with the usual `commit`, `validate` and `integrate` steps.

Under the repository lock it aborts the session's own uncommitted merge of its
ready commit in its integration worktree, removes that worktree when it is a
clean detached session-owned one, and archives the failed attempt's recovery
bundle. The ready commit, completion summary, rollout classification and
validation failure are cleared from the session and kept, with the reason and
the bundle, in `session.reopenings`. Failed-validation records stay, so the
same code is still not validated again without `--retry`.

It refuses, changing nothing, a session with a staging or promoted commit, a
recovery phase, a local target recovery, a conflict waiting to be resolved, an
unfinished catch-up, a recorded lock wait, or a source branch that no longer
contains its ready commit; continue those with `resume`. A failure outside the
code, such as a flaky test or a missing service, needs no reopen: fix the cause
and `resume --retry "<what changed>"`.

### `adopt`

Bring a branch that was written elsewhere, such as by a coding agent in a
hosted cloud sandbox, into a normal session. Nothing that ran where the branch
was written counts as validation.

```bash
seshx adopt claude/fix-login --rollout none --harness claude --summary "PC-7: Fix login" --json
seshx adopt https://github.com/owner/name/pull/42 --rollout none
```

Run it from any checkout of a registered repository. It never prompts, so a
service can call it without a person. It:

1. Fetches the branch from the repository's remote (the pull-request
   promotion `remote`, else `origin`) into `refs/remotes/<remote>/<branch>`
   and pins its head commit. A pull-request URL must name an open pull request
   in the same GitHub repository as that remote, not a fork; `gh` resolves its
   head branch.
2. Refuses, before creating anything, a branch that is missing, is the
   target, staging, default or production branch, shares no history with the
   target, contains a merge of history the target lacks, builds on
   `<remote>/<target>` or `<remote>/<production>` commits the local target
   lacks (use `--sync-target` to fast-forward the target first), or changes
   nothing.
3. Starts a normal session and source worktree (like
   `begin --create-worktree`, including the delivery policy) at the branch's
   merge base with the target. It stages the branch's exact head tree and
   creates one commit through `seshx commit`, so signing policy applies. The
   session records `adoption` provenance; the commit carries the trailers
   `Adopted-Remote`, `Adopted-Branch`, `Adopted-Head`, for a pull request
   `Adopted-Pull-Request`, and the
   [validation files](#adopted-validation-files) trailers.
4. Reruns setup for the adopted tree, runs `seshx validate`, then
   `seshx integrate` with the given summary and rollout. Conflicts, failed
   checks, recovery, `resume` and the completion summary behave as for any
   session. Only this machine's own validation of the adopted commit can
   narrow or reuse integration checks.

`--rollout`, `--follow-up` and `--summary` mean what they mean for
`integrate`; `--harness` and `--policy-file` what they mean for `begin`.
`--summary` defaults to `Adopt <remote>/<branch> at <sha>`. `adopt` never
pushes, deletes or prunes branches; the remote branch stays.

#### Adopted validation files

An adopted branch can change the checks that then judge it, such as a
`package.json` script. `adopt` flags these files; it never refuses them, and
validation and integration run as usual with the adopted versions. Review
flagged files before relying on the result.

A file in the adopted net diff (added, changed or deleted) is flagged when it
matches:

- a built-in pattern, at any depth unless noted: package manifests and
  lockfiles (npm, pnpm, Yarn, Bun, Deno, Python, Cargo, Go, Bundler, Composer,
  Mix, Maven, Gradle, .NET, Swift, Dart, Nix), workspace files, test, build,
  lint, format and typecheck configuration (`tsconfig*.json`,
  `vitest.config.*`, `eslint.config.*`, `Makefile`, …), commit hooks
  (`.husky/**`, `.pre-commit-config.yaml`), `.claude/settings*.json`, root CI
  workflows (`.github/workflows/**`, `.gitlab-ci.yml`, …) and toolchain pins
  (`.node-version`, `.nvmrc`, `.tool-versions`, `rust-toolchain*`, …). The
  full list is `BUILT_IN_VALIDATION_FILE_PATHS` in `src/validation-files.ts`;
- a file named by the registration's `setupCommands`,
  `sourceValidationCommands` or `integrationValidationCommands`, or by the root
  `package.json` scripts they run (with their `pre`/`post` scripts, and the
  install lifecycle scripts for `install`/`ci`) at the adopted head. Shell
  text such as `bash -c "..."` is read one level deep. Directories, globs,
  flags and absolute paths are not followed, and validation tier commands are
  not read;
- a pattern in the registration's optional
  [`validationFilePaths`](configuration.md#register).

The result, sorted and deduplicated, is `adopt.validationFiles` and
`session.adoption.validationFiles` in [JSON output](#machine-readable-output)
(`[]` when none; treat a missing field as `[]`). Human output, `status` and
the completion summary show `Adopted validation files: none` or the count and
first paths. The adopted commit always carries
`Adopted-Validation-Files: <count>` and, for 10 or fewer paths, one
`Adopted-Validation-File: <path>` trailer per file.

**Reruns are safe.** The adopted head commit identifies the work. Rerunning
for a head that already has a session reports that session, or continues it:
an `active` session gets its missing commit, validation and integration, and a
`ready` one retries integration. After a failed source check, fix it in the
session worktree with `seshx commit --session <id>`, then rerun the same
`adopt` command. Sessions in `needs_review`, `validation_pending` or
`promotion_pending` need `seshx resume --session <id>` instead. A newer head of
a branch whose earlier head is still unfinished is refused with
`adoption_in_progress`. Abandoned sessions are ignored. Run one `adopt` per
branch at a time: a concurrent rerun reuses the session but may repeat its
checks.

| Exit | Meaning                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------- |
| 0    | Promoted now (`adopt.outcome` `promoted`) or earlier (`already-promoted`).                                    |
| 1    | Refused or failed before a session existed; prints an [error document](#machine-readable-output).             |
| 2    | Usage error (`usage`).                                                                                        |
| 3    | A session exists but is not promoted (`incomplete`); see `adopt.error`, `session.status` and `resumeCommand`. |

With `--json`, stdout carries one [status document](#machine-readable-output)
whenever a session exists, plus:

```json
{
  "adopt": {
    "outcome": "promoted",
    "reusedSession": false,
    "error": null,
    "validationFiles": ["package.json"]
  }
}
```

`outcome` is `promoted`, `already-promoted` or `incomplete`; `reusedSession`
is `true` when an existing session was reported or continued;
`validationFiles` lists the [adopted validation files](#adopted-validation-files);
`error` is
`null` or `{ "code", "message" }` with code `validation_failed`,
`integration_failed`, `needs_attention`, `adoption_interrupted` or
`adopt_failed`. Refusals print `sesh-integrator/error@1` with code `usage`,
`branch_not_found`, `branch_not_adoptable`, `fetch_failed`,
`pull_request_invalid`, `pull_request_unavailable`, `unrelated_history`,
`base_not_in_target`, `no_changes`, `adoption_in_progress`, `adopt_failed` or
one of the `begin` policy codes.

#### Cloud-sandbox guidance

Agents that write branches for `adopt` in a cloud sandbox follow
[CLOUD_SANDBOX_SNIPPET.md](../CLOUD_SANDBOX_SNIPPET.md): no `seshx`, the
repository's own checks, commits pushed only to a `claude/*` branch, no
integration, merges, `dev`/`main` pushes or pull requests to `main`, and a
short report. Print it from the installed package with:

```bash
seshx guidance cloud-sandbox
```

The file is exactly one managed block owned by `sesh-integrator-cloud`
(`<!-- sesh-integrator-cloud:managed:start -->` …
`<!-- sesh-integrator-cloud:managed:end -->`), ready to pass to a prompt
renderer as is. The owner differs from the local workflow block
(`codex-handoff`), so `setup`, `doctor` and `cleanup-guidance` never mistake one
for the other. It is not installed into any harness's global instructions.

### `status`

```bash
seshx status
```

Shows every session, active/ready/waiting/succeeded/`needs_review`/`promotion_pending` state, staging and promoted commits, target branch, recovery phase, worktree paths, latest error, and current lock owners.

With [`include`](configuration.md#shared-settings-and-registrations-include) configured, each
repository line ends with its source (`; source: local` or
`; source: include N`) and an `Includes:` list reports what each include loaded,
replaced or skipped, or why it failed. It also flags local values that shadow
included ones: identical copies as `redundant, safe to remove`, different ones
as `local override`. Status only reports; it never edits `config.json`.

Abandoned sessions are listed after the others under `Abandoned sessions: N`,
with the abandon time, reason and restore command; `Sessions: N` counts only
the rest. `status --session <id>` shows one session in full, including the
evidence recorded when it was abandoned and any earlier restores.

`status --session <id> --json` prints only that session's
[status document](#machine-readable-output). `--json` requires `--session`.

### Machine-readable output

`begin --json`, `status --session <id> --json`, `adopt --json`,
`integrate --json`, `resume --json`, `catch-up --json` (its own
[catch-up document](#catch-up)), `restore-target --json` (its own
[restore-target document](#restore-target), also on refusal) and
`policy check` print exactly one JSON
document on stdout. A failed `integrate --session <id> --json` or
`resume --session <id> --json` prints the status document with an added
`error` object (`code`, `message`); without `--session` it prints the error
document. Human output goes to stderr. This section is the
canonical description of these formats. Within a schema version, fields may be
added but never removed or retyped; consumers should ignore unknown fields.

Status document, `sesh-integrator/session-status@1`:

```json
{
  "schema": "sesh-integrator/session-status@1",
  "session": {
    "id": "session_…",
    "status": "succeeded",
    "harness": "claude",
    "repositoryPath": "/path/to/repo",
    "worktreePath": "/path/to/source-worktree",
    "branch": "codex/session-…",
    "startCommit": "<sha>",
    "dependsOn": [],
    "readyCommit": "<sha>",
    "integratedCommit": "<sha>",
    "promotedCommit": "<sha>",
    "targetBranch": "dev",
    "pullRequestUrl": "https://github.com/owner/name/pull/1",
    "remotePromotedAt": "<ISO time>",
    "recoveryPhase": null,
    "latestError": null,
    "awaitingConflictResolution": false,
    "integrationWorktreePath": null,
    "conflictPromptPath": null,
    "localTargetRebuild": null,
    "targetReintegrations": [],
    "baseCommit": "<sha>",
    "targetCatchUps": [],
    "pendingTargetCatchUp": null,
    "validationFailure": null,
    "validationReruns": [],
    "reopenings": [],
    "rolloutDisposition": "none",
    "rolloutFollowUps": [],
    "integrationBatch": null,
    "delivery": {
      "version": "…",
      "sha256": "<hex>",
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
    },
    "adoption": null
  },
  "resumeCommand": null,
  "sync": {
    "remote": "origin",
    "result": "fast-forwarded",
    "branch": "dev",
    "before": "<sha>",
    "after": "<sha>"
  }
}
```

| Field                                                   | Type and meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.status`                                        | `active`, `ready`, `validation_pending`, `promotion_pending`, `succeeded`, `no_changes`, `abandoned` or `needs_review`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.harness`                                       | String, or `null` for legacy sessions (treated as `codex`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.startCommit`                                   | Commit the task branch started from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.readyCommit`                                   | Exact task commit being integrated, or `null` before `integrate`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `session.integratedCommit`, `promotedCommit`            | Validated staging commit and promoted target commit, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session.targetBranch`                                  | Recorded target, or `null` until `integrate` for sessions without a delivery rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `session.pullRequestUrl`, `remotePromotedAt`            | Pull-request URL and time of remote promotion, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `session.recoveryPhase`                                 | `merge`, `post_integration`, `promotion`, `pull_request`, `remote_promotion`, `local_target`, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `session.latestError`                                   | Last recorded failure, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `session.awaitingConflictResolution`                    | `true` while a conflict waits to be resolved and staged in `integrationWorktreePath`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `session.integrationWorktreePath`, `conflictPromptPath` | Paths for conflict recovery, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.localTargetRebuild`                            | When the current local target recovery was [rebuilt](#resume) because the target advanced: `previousTargetCommit`, `targetCommit` and `rebuiltAt`; otherwise `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.targetReintegrations`                          | Automatic [re-integrations](#integrate) after the target moved before promotion, oldest first: `attempt` (1 to 3 within a run), `previousTargetCommit`, `targetCommit` (the target merged), `validatedCommit` and `reintegratedAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `session.baseCommit`                                    | Commit the session's own changes are measured from: `startCommit`, or the target commit of the last [catch-up](#catch-up).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.targetCatchUps`                                | [Catch-up](#catch-up) merges of the moved target, oldest first: `targetBranch`, `targetCommit`, `previousBase`, `commitCount`, `overlap`, `conflictedFiles`, `startedAt`, `mergeCommit`, `mergedAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.pendingTargetCatchUp`                          | A catch-up merge stopped on conflicts (same fields, without `mergeCommit`), or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `session.validationFailure`                             | The last validation failure, or `null`: `phase`, `command`, `failedAt`, `failingTests`, `firstErrorLine`, `logPath`, `unchangedFileRerun` (`files`, `outcome`, `failingTests`, `firstErrorLine`, and `targetCheck`: `outcome` (`failing-on-target`, `passing-on-target`, `unconfirmed`, `not-run`), `targetBranch`, `targetCommit`, `baseCommit`, `targetMoved`, `files`, `failingTests`, `firstErrorLine`, `logPath`, `reason`, `checkedAt`; see [rerunning failing files](configuration.md#rerunning-failing-files-the-session-did-not-change)) and `changedTestRepeat` (`files`, `run`, `runs`, `failingTests`, `firstErrorLine`, `logPath`; see [repeating changed test files](configuration.md#repeating-the-test-files-a-session-changed)). |
| `session.validationReruns`                              | Tests that failed in a file the session did not change and passed on rerun (likely flaky), oldest first: `phase`, `test`, `file`, `firstError`, `passedAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.reopenings`                                    | Failed integrations [`reopen`](#reopen) set aside, oldest first: `reopenedAt`, `reason`, `previousStatus`, `readyCommit`, `integrationWorktree` (`merge-aborted`, `removed`, `unchanged` or `absent`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `session.rolloutDisposition`, `rolloutFollowUps`        | `none`, `applied`, `automated`, `manual` or `null`; recorded follow-up actions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session.integrationBatch`                              | [Batch](configuration.md#integration-batching) the session led or joined: `id`, `role`, `leaderSessionId`, `members`, `outcome` (`batched`, `isolated`, `excluded`, `released` or `null`), `stagingCommit`; else `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `session.delivery`                                      | [Recorded delivery rule](configuration.md#what-a-session-records-and-uses), or `null` without a policy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.adoption`                                      | [`adopt`](#adopt) provenance: `remote`, `branch`, `headSha`, `pullRequestUrl` (or `null`), `baseCommit`, `commitCount`, `adoptedCommit` (or `null` before its commit), `fetchedAt`, `validationFiles`; `null` for other sessions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `resumeCommand`                                         | Argument array such as `["seshx", "resume", "--session", "<id>"]` for `needs_review`, `validation_pending` and `promotion_pending` sessions; otherwise `null`. Run it from the session worktree or another checkout of the repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `adopt`                                                 | `adopt --json` only: `outcome`, `reusedSession`, `error` and `validationFiles`; see [`adopt`](#adopt).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sync`                                                  | `begin --sync-target --json` only: `remote` (or `null`), `result`, `branch`, and the local target commits `before` and `after` (`null` when absent).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Error document, `sesh-integrator/error@1`, printed with a non-zero exit status:

```json
{
  "schema": "sesh-integrator/error@1",
  "error": { "code": "policy_invalid", "message": "Invalid delivery policy …" }
}
```

| Code                                             | Cause                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------- |
| `policy_missing`                                 | The selected policy file does not exist or cannot be read.             |
| `policy_invalid`                                 | The policy file is not valid JSON or breaks the format rules.          |
| `policy_conflict`                                | The policy target equals the repository's staging `integrationBranch`. |
| `repository_unidentified`                        | No GitHub repository identity could be read from the remote fetch URL. |
| `target_diverged`                                | `--sync-target`: local and remote targets diverged.                    |
| `target_dirty`                                   | `--sync-target`: the checked-out target worktree is not clean.         |
| `fetch_failed`                                   | `--sync-target`: the remote could not be inspected or fetched.         |
| `unknown_session`                                | `status --session <id> --json` names no recorded session.              |
| `usage`                                          | Invalid or missing arguments.                                          |
| `begin_failed`, `status_failed`, `policy_failed` | Any other failure; `message` explains it.                              |

`policy check` prints the normalized policy, or with `--repository` the rule
object recorded as `delivery`, and uses the same error document.

### `sessions audit`

Find stale sessions before deciding what to close. The audit is read-only: it
writes no session record, lock, index or file, and runs only non-mutating Git
commands with `--no-optional-locks` (no fetch, prune or index refresh).

```bash
seshx sessions audit                       # Every unfinished session on this machine
seshx sessions audit --repo ~/code/project # One repository (any path inside it)
seshx sessions audit --idle-days 14        # Idle for at least 14 whole days
seshx sessions audit --json                # Machine-readable report
```

Each unfinished session (any status except `succeeded`, `no_changes` and
`abandoned`) appears once, in exactly one bucket, with the evidence behind it:

| Bucket         | Meaning                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `empty`        | No commits since start, clean worktree, no checklist.                                                                                                                    |
| `delivered`    | The session's commits are already reachable from its target branch.                                                                                                      |
| `unsaved work` | Uncommitted files in the session worktree, or session commits not reachable from the target.                                                                             |
| `corrupt`      | Missing repository, worktree, session branch, start commit or pinned coordinator, or a worktree now checked out on another branch.                                       |
| `in lifecycle` | `ready`, `validation_pending`, `promotion_pending` or `needs_review` status, recorded lock wait, recovery phase, open recovery bundle, or a held repository/record lock. |
| `other`        | Anything else, such as a checklist without commits or incomplete inspection.                                                                                             |

When several apply, the first match wins: in lifecycle, unsaved work, other
(incomplete inspection), corrupt, delivered, empty, then other. Remaining
findings are listed as notes. Commits that existed at the session's start
commit are not counted as its work. Delivery is checked against the local
target branch only; nothing is fetched. `--json` reports the bucket IDs
`empty`, `delivered`, `unsaved`, `corrupt`, `lifecycle` and `other`, with
structured `facts` for each session.

Idle days are whole days since the last recorded activity: the later of the
[`lastActivityAt` heartbeat](#last-activity-heartbeat) and the checklist's
`tasksUpdatedAt`, falling back to `startedAt`, then the source worktree's
modification time when the record has no usable time. The output names the
source used. The audit itself never records activity.

**Liveness is inferred, never proven.** An agent may still be working in any
listed session, including one marked empty or idle. Confirm with its owner
before closing it. The audit never changes or closes a session; use
[`abandon`](#abandon--restore) for that.

#### Last-activity heartbeat

Session records carry an optional `lastActivityAt` timestamp. It is written
under the per-session record lock whenever a command does work on the session:

- `begin`, `commit`, `validate`, `integrate`, `resume`, `finish`, `restore`
  and `reconcile --apply`, including failures they record
- `tasks add`, `tasks update` and `tasks move`

`abandon` deliberately keeps the existing value, so the idle evidence from
before the session was abandoned is preserved.

Commands that only observe never set it: `status`, `tasks list`,
`sessions audit`, `dashboard`, `incident` and `doctor`. Dashboard actions run
the lifecycle commands above, which record their own activity. Finding a legacy
record and indexing it is not activity either. If `commit` creates the commit
but cannot record the heartbeat, it warns instead of failing.

Older records have no `lastActivityAt`. They are not backfilled and gain one
at their next recorded activity. The field needs no state-contract change.
Older coordinators read session records without validating fields and rewrite
the whole record, so they keep the heartbeat. They do not refresh it, but their
checklist edits still update `tasksUpdatedAt`, which is why idle time uses the
later of the two.

### `sessions idle`

Check whether a folder can be moved or deleted without stranding a session:

```bash
seshx sessions idle --repo ~/code/project
```

| Exit | Meaning                                                                                                   |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 0    | No unfinished session uses the folder, including when this machine has no runtime yet.                    |
| 75   | One or more do. The output lists each `<id> (<status>)`: finish it, or [`abandon`](#abandon--restore) it. |
| 1    | It cannot tell, for example because a session record cannot be read. Do not move the folder.              |

A session uses the folder when it belongs to the Git repository there, or its
recorded repository, worktree or launch checkout is inside the folder. It reads
the runtime chosen as for every command (`SESH_INTEGRATOR_HOME`, then
`PARALLEL_INTEGRATOR_HOME`, `CODEX_HANDOFF_HOME`, `~/.codex-handoff`,
`~/.parallel-integrator`, `~/.sesh-integrator`) and changes nothing.

### `version`

```bash
seshx version          # sesh-integrator 0.1.0, then Commit: <sha>
seshx version --json   # { "name", "version", "commit", "dirty" }
```

`commit` is the Git commit the build was made from (`null` when built outside a
Git checkout); `dirty` is `true` when that checkout had uncommitted changes.
To install a pinned commit, see [installation](installation.md#install-a-pinned-commit).

### `abandon` / `restore`

Close a stale session without touching Git, after reviewing its
[audit](#sessions-audit):

```bash
seshx abandon --session <session-id> --reason "Superseded by session_..."
seshx abandon --session <session-id> --reason "Work kept on its branch" --include-unsaved
seshx restore --session <session-id>
```

`abandon` first prints the session's audit bucket and evidence, then:

- Refuses, changing nothing, when the session is not `active`, is in
  lifecycle or recovery (`ready`, `validation_pending`, `promotion_pending`,
  `needs_review`, a recorded lock wait, conflict, recovery phase or recovery
  bundle, or a ready/staging/promoted commit), or holds the repository lock or
  its session record lock. For a session whose work another session already
  delivered, see [Closing a superseded session](#closing-a-superseded-session).
- Refuses sessions in the `unsaved work` bucket, or whose state could not be
  fully inspected, unless you pass `--include-unsaved`.
- Rechecks the session under its record lock immediately before saving, and
  refuses if anything changed since the printed audit.
- Records status `abandoned` with the reason, time, prior status, and the
  bucket and evidence it observed, then prints the restore command.

Only the session record changes. The branch, worktree, uncommitted files,
commits, recovery bundles and refs, incidents and locks stay exactly as they
were; nothing is deleted, reset, fetched or pushed. Abandon does not record
activity, so the `lastActivityAt` idle evidence survives. The reason is
required, single-line and at most 500 characters; never put secret values in it.

Abandoned sessions are terminal: they no longer count as unfinished for
`uninstall`, coordinator compatibility checks, worktree-location changes or
`sessions audit`. Lifecycle and checklist commands refuse them and print the
restore command; a save from a command that was already running is refused
rather than reopening the session. `status`
and both dashboards list them separately. Abandon and restore work from any
directory, also for sessions whose repository is missing, unregistered or
disabled.

**If you abandoned the wrong session**, run `seshx restore --session <id>`.
It returns the session to the status it was abandoned from, moves the
abandonment to the record's `abandonmentHistory`, records activity, and prints
the worktree to continue in. Keep using the session's pinned coordinator.
Restore refuses if another unfinished session now uses the same worktree;
finish or abandon that one first.

#### Closing a superseded session

When another session already delivered a session's work, for example by
re-landing a session stuck in conflict recovery, close the old one instead of
resuming it:

```bash
seshx abandon --session <old-session-id> --superseded-by <successful-session-id>
```

1. Check that the successful session delivered everything the old one was
   meant to: compare its promoted result with the old session's preserved
   merge or source commits.
2. Run the command above. `--reason` is optional and defaults to
   `Superseded by <id>`.
3. Read the output. It names the superseding promotion, the recovery bundle
   and integration worktree it kept, and any of the old session's rollout
   follow-ups the superseding session does not record word for word. Make sure
   each is still tracked there or in the repository's task register.

It closes `active`, `needs_review` and `validation_pending` sessions,
including open recovery bundles, conflicts and unintegrated commits. It
refuses, changing nothing, when:

- the named session is not `succeeded` in the same repository and target, or
  its promoted commit is not reachable from the current target;
- the old session has a staging or promoted commit, a recovery phase or local
  target recovery (later integrations may build on those; finish or resume it
  instead), or is `ready` or `promotion_pending`;
- the old session is waiting for or holds the repository lock, or its record
  lock is present;
- its worktree has uncommitted paths, or could not be fully inspected, unless
  you pass `--include-unsaved`.

As with every abandon, only the session record changes. The old session's
own rollout follow-ups and outstanding prerequisites are no longer reported;
`status --session` points to the superseding session instead. Restoring it
returns it to `needs_review` or `validation_pending` with its preserved
recovery unchanged, so `seshx resume` continues where it stopped. Coordinators
that predate `--superseded-by` show such a session as abandoned and refuse to
restore it.

Older coordinators see `abandoned` as an unknown, unfinished status: they still
show it and defer uninstall for it, and they refuse to commit, validate,
integrate, resume, finish or edit its checklist, so they cannot reopen it. Run
`abandon` and `restore` with a coordinator that supports them. A coordinator
that predates abandon and is already running a command for the session may
still save over the record; abandon only sessions nobody is using.

#### Closing a cancelled task's session

When the task a session works on was cancelled, for example a ticket a worker
service delivers, close the session and release what its stopped processes
left:

```bash
seshx abandon --session <session-id> --cancelled --reason "BYT-218 was cancelled"
```

It closes `active`, `needs_review`, `validation_pending` and
`promotion_pending` sessions, keeping uncommitted work in the worktree (no
`--include-unsaved` needed). Sessions with staging or recovery state close too,
such as one stopped mid-merge in local target recovery with a staging commit:

- Its recovery bundle, its own recovery worktree and any unfinished merge in
  it stay where they are.
- Its staging commit is kept as
  `refs/sesh-integrator/abandoned/<session-id>/staging-<commit>`.
- When the staging branch holds that commit and nothing else beyond the
  target, staging moves back to the target, so the cancelled work is never
  promoted. This happens only while the repository lock keeps integrations
  out: under the session's dead lock before it is removed, or under a lock
  taken for the move. A clean shared integration worktree with staging checked
  out moves with it.

It refuses, changing nothing, and prints the reason and a `Fix:` line with one
safe next step when:

- the session is `ready`, or its work was already promoted;
- it holds or waits for the repository lock with a process that may still run,
  or its record lock is present;
- its staging commit shares the staging branch with other work not yet on the
  target (later staging commits, or earlier ones of another session or of no
  known session), or another session holds the repository lock while staging
  must move. The session's own earlier integration commits and source commits,
  left underneath when it was integrated again after the target moved, are
  dropped with it;
- the shared integration worktree is dirty, has staging checked out with local
  changes, or holds a merge that cannot be saved and aborted, such as another
  unfinished session's merge or one with unresolved files.

After closing it, the repository lock its dead process holds is reclaimed and
its build-queue entries are released, as described in
[stale locks and leftovers](#stale-locks-and-leftovers-of-finished-sessions),
including saving and aborting a merge it left in the shared integration
worktree. Another session's lock or merge is never touched. Each cleanup prints
a `cleanup:` line; anything kept prints a `kept:` line with the reason.
Branches, worktrees and commits stay. `restore` reopens the session as before;
if staging was moved, its staging commit is no longer on staging, so check
`seshx status --session <session-id>` before resuming it.

#### Batch abandon

Close many stale sessions at once. Without `--apply` it only previews:

```bash
seshx abandon --all                                   # Preview; changes nothing
seshx abandon --all --repo ~/code/project --idle-days 14
seshx abandon --all --bucket delivered                # Only delivered sessions
seshx abandon --all --include-unsaved                 # Also list unsaved work
seshx abandon --all --idle-days 14 --apply --reason "Stale after release 1.2"
```

1. Run the preview. It prints the same audit as
   [`sessions audit`](#sessions-audit) for each session it would close, then
   each matching session it leaves alone and why, then the exact `--apply`
   command for that selection.
2. Confirm with the owners that nobody is using the listed sessions.
3. Rerun with `--apply --reason "..."`. It audits again, prints the sessions
   it will close, closes them one at a time, then reports `Closed` and
   `Skipped` sessions with reasons. It exits 1 when any session was skipped.

Selection:

- `--repo <path>` and `--idle-days <n>` filter as in `sessions audit`.
- By default the `empty`, `delivered` and `corrupt` buckets are closed.
  `--bucket` takes a comma-separated list of those bucket IDs, plus `unsaved`.
- `unsaved` sessions are closed only with `--include-unsaved`, which adds
  `unsaved` to the default buckets (with `--bucket`, list `unsaved` too).
  Each one is listed individually with its evidence. `--include-unsaved`
  covers only sessions that the printed audit showed as unsaved.
- `lifecycle` and `other` cannot be selected. Finish or resume sessions in
  lifecycle; review `other` sessions (such as a checklist without commits, or
  an incomplete inspection) and use `abandon --session <id>`.
- Sessions the single-session form would refuse are left alone, for example
  ready, staging or promoted commits, a recovery bundle, or a coordinator
  contract this build does not support.

Immediately before closing each session, `--apply` rechecks it under its record
lock, exactly like `abandon --session`, and skips it, changing nothing, when:

- It changed since the printed audit: new activity or checklist edits,
  different heads, uncommitted paths, commit counts or bucket.
- It entered lifecycle, recovery or a lock wait, or now holds the repository
  lock.
- Its session record lock is held by another command.

Like `abandon --session`, only the closed sessions' records change. Every
branch, worktree, uncommitted file, commit, recovery bundle and ref, incident
and lock is preserved. Each closed session can be restored with
`seshx restore --session <id>`. The preview is strictly read-only: it writes no
record, index, lock or file and runs only non-mutating Git commands. Batch
abandon checks each session's coordinator contract on its own rather than the
whole runtime first, so an incompatible session is left alone without blocking
the others.

### Failure incidents

Failed validation, integration, and resume attempts create immutable incident
tickets under `~/.sesh-integrator/incidents/`. The failure summary prints the
ticket, concise diagnosis, and proposed fix. Inspect its complete stored record
without mutation with:

```bash
seshx incident CH-YYYYMMDD-XXXXXX
```

Instruction or code fixes proposed by an incident are implemented only in a
new, user-approved session. Repeated failure fingerprints provide evidence for
future workflow improvements. A validation failure's fingerprint includes its
failing test names or first error line, not only its command and exit code. Diagnosis is produced by an ephemeral, read-only,
schema-validated agent investigation after releasing the repository lock;
code owns evidence and safety rather than an expanding failure-rule chain. The
agent runs in the checkout where the failure happened and may read the full
validation log. An answer that is close to valid is kept: over-long text is
shortened and a fenced or wrapped JSON object is unwrapped. An answer that
still cannot be used is asked for once more; a timeout or failed run is not.

A build-queue wait timeout is not investigated: its cause is known (another
session held the slot or full-validation turn and made no progress), so the
ticket records it directly with `investigationSource: "known"`, category
`build-queue-wait`, fix scope `environment` and the holder named, never a fix
to this session's code or workflow instructions.

If the investigation still fails, the ticket records a fallback built only
from recorded evidence instead of guessing: the failing tests, their
`file:line` locations, the first error line, whether this session changed the
failing files (`failingFiles` in the ticket), how many other validations were
running or waiting on the machine, the full log path, and the investigation's
own failure reason in one line (`investigationError`). The failure summary
prints the same facts under the cause and fix. The failed session never edits
its own policy.

A test runner may name a file relative to its workspace package
(`tests/a.test.ts` for `apps/hub/tests/a.test.ts`), so a failing file is matched
by the end of its path against the repository's files. The
`Failing files changed by this session:` line then reads:

- The changed files, then any `; not changed: ...` and `; could not tell: ...`.
- `none (... unchanged by this session)` only when no failing file can be one
  the session changed.
- `could not tell (... may be changed by this session)` when a name fits a
  changed file but could also be another file (`failingFiles.unknown`). Treat
  this as unknown, not as a failure outside the session.

### `reconcile`

`seshx reconcile` audits registered repositories for historical session
records marked succeeded whose staging commits are absent from the effective
target. It is read-only unless `--apply` is passed. Apply is offered only for a
recorded, ancestry-safe fast-forward whose staging head is an exact successful
integration commit; divergence, staging-behind ambiguity, and unrecorded heads
are refused. Checked-out targets use the same clean-worktree synchronization as
normal promotion. It never merges, resets, deletes, fetches, or pushes.

If a process dies, a same-host dead-PID lock is removed automatically only when the integration worktree is verifiably clean and has no merge in progress, or in the cases [stale locks and leftovers](#stale-locks-and-leftovers-of-finished-sessions) lists, including a session's own integrate that died mid-merge. Otherwise the lock and worktree are preserved with manual recovery guidance. A missing owner record or remote-host owner is treated conservatively.

### `restore-target`

Puts a diverged local target branch back on its remote tip, only when nothing
would be lost. Run it from the repository; `--policy-file` picks the target
and remote the same way `begin --sync-target` does.

```bash
seshx restore-target --json [--policy-file delivery-policy.json]
```

It refuses, changing nothing, when:

| Code               | Why                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------ |
| `lock_held`        | A session (or any process) holds the repository lock; retry after it finishes.       |
| `commits_not_kept` | A local-only commit is not on the remote, a session branch or a recovery ref.        |
| `target_dirty`     | The worktree that has the target checked out has changes or an unfinished operation. |
| `fetch_failed`     | The remote is not configured or could not be fetched.                                |
| `target_missing`   | The local target does not exist (`begin --sync-target` creates it).                  |

A local-only commit counts as kept when it is on the remote by patch ID
(`remote`), reachable from a recorded session's branch (`session-branch`) or a
`refs/codex-handoff/` or `refs/sesh-integrator/` ref (`recovery-ref`), or is a
two-parent merge of kept commits whose tree is exactly their clean merge
(`merge-of-kept`), such as an unpushed "Replay … on remote" merge.

Otherwise it writes `backup/<branch>-<short-sha>` at the old tip, then moves the
branch with `update-ref <ref> <remote-tip> <old-tip>`. A clean worktree that
has the target checked out is detached first and checked back out at the new
tip. It never resets, forces or deletes. A target already equal to, behind or
ahead of the remote is left alone (`up-to-date`, `not-diverged`).

Document, `sesh-integrator/restore-target@1` (on refusal, `outcome` is
`refused`, `after` equals `before`, and `error` has `code` and `message`):

```json
{
  "schema": "sesh-integrator/restore-target@1",
  "outcome": "restored",
  "repositoryPath": "/path/to/repo",
  "branch": "dev",
  "remote": "origin",
  "before": "<old local sha>",
  "after": "<remote tip sha>",
  "backupRef": "refs/heads/backup/dev-<short-sha>",
  "checkout": "/path/to/checkout-or-null",
  "localOnly": [
    {
      "commit": "<sha>",
      "subject": "Replay session_… on remote dev",
      "keptBy": "merge-of-kept",
      "ref": null,
      "session": null
    }
  ],
  "affectedSessions": [
    {
      "id": "session_…",
      "ticket": "BYT-391",
      "summary": "BYT-391: …",
      "status": "validation_pending",
      "promotedCommit": "<sha>",
      "integratedCommit": null
    }
  ],
  "message": "Restored dev from … to origin/dev at …"
}
```

`affectedSessions` lists the sessions whose recorded promoted or integrated
commit was on the old target and is not on the restored one: deliver those
tickets again.

### `doctor`

Run one read-only readiness check from the project you intend to use:

```bash
seshx doctor
```

It checks Node.js, Git, the configured Codex executable, runtime/config files, the installed workflow skill and the skill contract state of every detected harness skill directory, synchronized managed global guidance without stale concurrency prohibitions, current-project registration, separate staging/target branch ancestry, source and integration validation commands, active locks, and conflicting legacy automation. It prints `READY`, `READY WITH ... WARNINGS`, or `NOT READY` with actionable details. A `NOT READY` result exits nonzero. Warnings cover checks that could not be confirmed safely, such as an unavailable `launchctl` query.

### `skill`

Manage the `sesh-integrator-workflow` skill in every detected harness skill
directory ([targets and states](harnesses.md#skill-directories)):

```bash
seshx skill status [--json]
seshx skill install [--replace-unmanaged] [--replace-edited] [--allow-downgrade]
seshx skill remove
seshx skill path
```

`status` prints one line per directory: target, harnesses, state, installed
version and path; `--json` prints the same rows as an array. `install` installs
missing copies and updates `legacy` and `stale` ones; it exits nonzero when a
copy stays `unmanaged`, `edited` or managed by another tool, or when a
directory fails (`error`, with the message), including when another process
held its skill lock for 10 seconds. `remove` removes only `current`, `stale`
and `legacy` copies, and `status` and `remove` also exit nonzero on a failed
directory. `path` prints only the bundled
source folder, for tools that compare against it.

Every other command except `setup`, `uninstall` and `doctor` heals first: it
updates `legacy` copies and copies from an older seshx, and prints one stderr
line when it changed something. It never adds a missing copy or downgrades.
Set `AGENT_SKILL_HEAL=0` to turn it off.
