# Shared build and test queue

Integrator-launched setup, inferred preparation, source validation, integration
validation, and post-integration commands share one local queue per user account
and host. Parallel validation groups still run all their checks, subject to the
shared capacity. Full validation runs also
[take turns](#full-validation-turns), one at a time by default. Commands with
named resources acquire those resources before joining the queue. Git operations and agent work do not consume a slot.
Validation tiers and setup commands explicitly marked
[lightweight](#lightweight-commands) run without a slot.

**Builds and tests launched directly**, such as `pnpm build`, `npm test`, an IDE
task, or an older pinned coordinator, **remain outside the queue**. The queue
does not cap a command's internal workers or coordinate other OS accounts, VMs,
containers, or native Windows with WSL. Configure tool-specific worker limits
when a single command is itself too large. This repository bounds its own
Vitest workers; see [Test workers](#test-workers).

## Inspect and configure

```sh
seshx queue status                          # effective settings and entries
seshx queue configure --concurrency auto    # resource-aware limit (default)
seshx queue configure --concurrency 2       # fixed limit, 1–64
seshx queue configure --concurrency unlimited
seshx queue configure --full-validations 1  # full validations at once (default 1)
seshx queue configure --wait-seconds 1800   # time allowed without progress
```

`seshx status` also prints the queue. Running and waiting messages identify the
session, queue position and capacity; queue status includes worktree and owner
PID. Setup and post-checks without a session argument identify their owning CLI
process and worktree. No command arguments or environment values are saved.

### Defaults

A machine without a queue `config.json` uses:

- **`concurrency: auto`**: the smallest of four commands, half the available CPU
  threads, and one command per 4 GiB of memory after reserving 2 GiB, with a
  minimum of one. Memory uses the lower of OS total memory and Node's process
  constraint when available. It uses stable capacity rather than changing
  free-memory samples. This is a conservative estimate, not a guarantee against
  exhausting memory.
- **`waitSeconds: 900`**: the time a request may wait **without progress**.

`queue status` shows the effective values, whether each is the default or a
machine setting, and the CPU and memory figures behind `auto`.

Explicit machine settings are always preserved. To restore the previous
unrestricted scheduling, run `seshx queue configure --concurrency unlimited`.
Status, cancellation and orphan protection stay active with `unlimited`.

Earlier versions defaulted to `unlimited`. That default restored pre-queue
speed after `auto` resolved to one slot on a 16-thread, 7.5 GiB benchmark
machine and serialized four concurrent validations, about three times slower
([measurements](validation-reuse-results.md)). Unrestricted scheduling also
restores the higher peak memory use that can exhaust smaller machines, so `auto`
is the default again for machines nobody has tuned. Admission fills every free
slot at once, and progress-based waiting keeps a slower but moving queue from
timing out. Where `auto` allows only one command and you have verified memory
headroom, set a fixed limit such as `--concurrency 2`, or `unlimited`.

### Waiting

`waitSeconds` limits time without progress, not total wait. The deadline
restarts whenever a running entry finishes or the request moves up the queue,
so a busy queue that keeps moving never times out. A request fails only after
`waitSeconds` with no running command finishing and no movement; the error
names its position and capacity. Matching-validation reuse waits
(`validationCache: "repository"`) are separate and remain a total wait of
`waitSeconds`.

If a running entry's owner process has exited, waiters fail at once instead of
waiting out the deadline. The error names each orphaned entry and the exact
`seshx queue recover <entry-id> --confirmed-stopped` command; see
[recovery](#cancellation-and-recovery). An entry whose session is finished and
whose processes are confirmed gone is released automatically instead, with a
line saying so; see
[stale locks and leftovers](commands.md#stale-locks-and-leftovers-of-finished-sessions).

### Settings file

The machine-local `config.json` lives in the path printed by `queue status`:
`~/.sesh-integrator/build-queue/<hostname-hash>/`. Windows resolves `~` using the
current user's home. These settings are independent of repository and runtime
configuration, so different repositories and custom integrator runtime homes
share the same capacity. Do not commit or sync this directory between hosts.

`concurrency` accepts `unlimited`, `auto` or 1–64. `waitSeconds` accepts 1–86400 (default 900).
`configure` writes both values, so changing only the wait records the current
concurrency explicitly too.
Changing capacity affects new admissions without interrupting existing work.
Wait-time changes apply to newly queued requests. Invalid settings stop admission
rather than disabling the queue.

Older pinned coordinators keep their own defaults, waiting rules and orphan
handling, do not coalesce validation plans, and queue
[lightweight commands](#lightweight-commands) normally. Coordinators released while the
default was `unlimited` keep scheduling without a limit on a machine with no
`config.json`. To limit them too, write the setting explicitly with
`seshx queue configure --concurrency auto`; every queue-aware coordinator reads
it. Coordinators predating `unlimited` cannot read that explicit setting; finish
their sessions before writing it to a shared configuration.

The [full-validation limit](#full-validation-turns) lives in `heavy.json` beside
`config.json`, as `{"fullValidations": 1}` (1–64 or `"unlimited"`). It is a
separate file because older coordinators reject unknown `config.json` keys.
`configure --full-validations` writes only that file; the other options never
change it. An invalid `heavy.json` stops full validations with an error.

For isolated tests or an alternative **local** location, set
`SESH_BUILD_QUEUE_HOME` consistently for every participating process. A different
path is a separate queue. Do not use a network share. POSIX shells use
`export SESH_BUILD_QUEUE_HOME=/local/path`; PowerShell uses
`$env:SESH_BUILD_QUEUE_HOME = 'C:\local\path'`.

## Full validation turns

`auto` can admit several commands at once (3 on the Mac worker; 4 on a
16-thread, 31.4 GiB Windows worker). Each full test suite already sizes its own
workers to most of the machine, so two suites in parallel time each other out:
on 2026-12-15 two tickets validated together on a 3-slot Mac and both failed
with `Test timed out in 5000ms`, then passed alone.

So a full source or integration validation run takes this machine's **turn**
before its commands start, and by default only one run holds it at a time.
Inside its turn the run's commands still take ordinary slots, so its parallel
groups keep running in parallel. Coding agents keep working side by side; only
the validations wait.

**Not serialized:** setup commands, [lightweight](#lightweight-commands) tiers,
fully cached or reused plans, and post-integration checks. They keep sharing
the slots and never wait for a turn. Batches, integration validation and
recovery revalidation are full validations and take a turn.

**Setting.** `seshx queue configure --full-validations <1-64|unlimited>`;
`unlimited` turns turn-taking off. `queue status` shows it as
`full validations: 1 at a time (default)` or `(machine setting, <path>)`, and
lists each turn as `validation turn held` or `validation turn waiting` with its
session, PID and worktree. A turn holds no processes; its commands appear as
ordinary slot entries.

**Waiting.** A waiting run prints, for example,
`Validation turn waiting (#1, 1/1 full validations running; held by source validation [<session>, pid 4242]): source validation [<other session>]`,
and each of its pending steps in `seshx progress` shows
`waiting for full validation turn (#1 in line, 1/1 running; held by ...)`,
rewritten at least every 15 seconds. Pending steps are never marked as making
no progress. The `waitSeconds` deadline restarts whenever a holder finishes,
this run moves up, one of the holder's commands starts or finishes, or the
holder's own [progress record](progress.md) shows new output or CPU growth.
So a holder running one long test suite that keeps printing or computing never
times out its waiters, on any platform. A waiter times out only when the holder
showed none of these for `waitSeconds`; the error then names the holder and
how long it was quiet, says the holder (not the waiting session) looks stuck,
and the incident gets that fixed diagnosis (fix scope `environment`) instead of
an agent investigation. A holder on an older coordinator keeps no readable
record, so only its commands starting or finishing count for it.

**Cancellation and recovery.** Ctrl+C or SIGTERM removes a waiting turn at once
and releases a held one after its commands stop. A dead owner's turn is released
at the next admission: its still-running commands keep their slots, which block
new commands until the normal [orphan recovery](#cancellation-and-recovery).

**Older pinned coordinators** do not read `heavy.json` or take turns; their
validations only use slots.

### Systems sharing one computer

A Windows host and its WSL guest have separate queues: separate runtime homes,
and loopback ports that may not reach each other. So two full validations, one
on each, could still run at once on the same CPU and memory. A caller that
schedules work on such a computer sets `BUILD_HOST_QUEUE` for every
participant:

```json
{ "root": "<absolute shared folder>", "id": "<participant>", "guest": false }
```

Each system uses its own absolute path to the same folder (for example
`C:\...\host-queue` and `/mnt/c/.../host-queue`). The caller keeps load
readings there: `host.json` for the physical computer and `<participant>.json`
for each participant, each `{ "at": <ms>, "busy": null | "<reason>" }`,
refreshed every few seconds. An exclusively created `admitting` directory
serializes changes.

After a run takes this system's own turn, it also takes the folder's single
`build-slot.json` turn. It waits while another participant holds it, while
`host.json` (and, for `guest: true`, its own reading) is missing, older than
15 seconds or `busy`. A turn already held is never taken back when the
computer gets busy: only its holder releases it. The holder rewrites the turn
every 5 seconds; a turn not rewritten for 60 seconds, or whose holder process
on the same system is gone, is free again.

Pending steps show
`waiting for shared machine validation turn (held by <label> [<session>, pid <n>] on <participant>)`
or `(physical computer <reason>)`. A holder refreshing its turn or fresh busy
readings restart the `waitSeconds` deadline; stale readings or an `admitting`
directory that stays busy do not, and the error then says to check the service
that writes the readings. If a crash leaves `admitting` behind, stop every
participant, check that none is admitting, and remove only that empty directory.

Without `BUILD_HOST_QUEUE` nothing changes. An invalid value stops full
validations with an error.

## Lightweight commands

A `TASKS.json`-only change should not wait minutes behind full test suites for
a two-second schema and format check. Mark a validation tier with
`bypassBuildQueue: true` and its commands start at once, without waiting for or
holding a slot:

```json
{
  "name": "task-register",
  "paths": ["TASKS.json"],
  "sourceValidationCommands": [
    ["node", "scripts/check-tasks.mjs"],
    ["corepack", "pnpm", "exec", "prettier", "--check", "TASKS.json"]
  ],
  "integrationValidationCommands": [
    ["node", "scripts/check-tasks.mjs"],
    ["corepack", "pnpm", "exec", "prettier", "--check", "TASKS.json"]
  ],
  "bypassBuildQueue": true
}
```

For a quick setup step, such as a warm-cache
`pnpm install --frozen-lockfile`, set the repository's
`setupBypassBuildQueue: true`. It covers every `setupCommands` entry wherever
setup runs: `begin`, integration, batches and remote recovery.

**Use it only for** checks that take seconds and little CPU or memory:
formatter `--check` runs, schema or task-register validators, link checks.
**Never for builds, type checks or test suites.** Those are what the queue
protects the machine from; bypassing them runs them all at once again.

**Still queued:**

- tiers and setup commands without the option;
- a change whose paths do not all match the lightweight tier, such as
  `TASKS.json` plus source files: it selects a code tier or the full fallback,
  which queue as before;
- post-integration commands, local-target recovery and remote-recovery
  revalidation, which always run the full commands;
- inferred framework preparation (for example `next typegen`). It is not one of
  the tier's configured commands, so in such repositories a lightweight tier
  still waits for that one step unless every command is cached.

**Batches.** A [batch](configuration.md#integration-batching) uses a shared
tier only when every member selected it and the combined paths still match it.
That run bypasses the queue too, because it runs the same lightweight commands
on lightweight paths. Any other combination selects the queued full fallback.

**What you see.** Each bypassing command prints, for example,
`Build queue bypassed (lightweight validation tier task-register; no slot used): source validation [<session>]`,
and `validate` and `integrate` add `lightweight, bypasses the build queue` to
the `Validation tier:` line. While it runs, `seshx queue status` lists it as
`bypassed queue (...; no slot used)` with its session, PID and worktree. These
records live in `bypassed/` under the queue directory. They hold no capacity
and need no recovery: a record left by a crashed owner shows `owner exited` and
the next bypassing command removes it. [Failure evidence](#failure-evidence)
counts bypassing commands separately as `bypassed`, never as running slots.

**Values** must be `true` or `false`; anything else stops every command with a
configuration error. Named `resources` and transient retries still apply.

**Older pinned coordinators** ignore both keys and keep queueing these commands
without failing. That is why setup uses a sibling key instead of an object
entry inside `setupCommands`: older coordinators run each entry as an argument
array, so an object entry would make their setup fail.

## Cancellation and recovery

Ctrl+C or SIGTERM cancels waiting work and stops owned running process trees
before releasing their slots. POSIX uses an owned process group with bounded
TERM/KILL escalation; Windows uses `taskkill /T /F` for the current child.
Commands must wait for their own children and must not daemonize or recursively
invoke queued integrator commands. If termination cannot be verified, the slot
is retained for inspection. When a command ends but leaves a child running
(POSIX), its group gets 10 seconds to empty. Processes still in it then are
named in the command's output and stopped, and the command's own exit code
decides the result, so a passing step stays passed. Only a group that cannot
be stopped keeps the slot, and that error names its processes. Cancellation is never a cached validation success
or an automatic transient retry.

The admission mutex is a short-lived exclusive loopback listener. It accepts no
requests and is closed after each queue transaction; the OS releases it on a
crash. There is no queue daemon or installed service. Waiting is bounded by the
no-progress deadline. A port collision or local network restriction fails closed with an
error; it never admits uncounted work. Queue inspection remains available.

Its port, derived from the queue path, lies in 10000–19999, below the Linux and
IANA ephemeral ranges where outbound and `TIME_WAIT` loopback sockets would
otherwise block it. The mutex also holds the port used by coordinators pinned
before this change, so they stay excluded. It skips that port only while a
non-listening socket occupies it, which rejects their listeners too. On Linux,
the socket table decides: a port held outside this network namespace, such as
a Windows listener, client socket or excluded port range under WSL mirrored
networking, is skipped as well, because older coordinators cannot bind it
either. Any listener in the namespace is still waited for. Native Windows
refuses listeners in its excluded port ranges (blocks that Hyper-V, WinNAT or
Docker reserve): every participant then moves to the next port in the same
range, and skips an excluded older-coordinator port, which nothing can bind.

Dead local waiting owners are safely removed on the next admission. A dead
**running** owner may have surviving children, so its slot stays occupied and
new admissions stop until recovery: each waiter fails promptly with the entry
and its recover command rather than waiting out its deadline. Age,
PID reuse, foreign-host records, malformed records, and permission errors never
justify automatic release. If a PID was reused, recovery refuses until ownership
can be established; do not kill that PID to clear the queue.

To recover a valid orphaned entry:

1. Run `seshx queue status` and identify its session, worktree and owner.
2. Inspect the workload in the OS process tools (for example `ps` on Linux/macOS,
   or Task Manager on Windows). Confirm the original CLI and **all** its build/test
   descendants have stopped. Do not terminate an unrelated or reused PID.
3. Only after that confirmation, run
   `seshx queue recover <entry-id> --confirmed-stopped`.
4. Retry the interrupted `validate` or `resume` using its pinned coordinator.
   Recovery changes no session, Git state, or validation result.

Recovery rechecks the owner under the admission mutex and refuses live, foreign
or ambiguous ownership. Unreadable/corrupt entries require manual inspection;
retain the evidence and stop all participants before repairing queue files.
Do not blindly delete the queue to bypass a stop.

## Validation and caching

Scheduling does not remove, reorder across sequential steps, or substitute any
configured pre-promotion checks. Cache hits require matching tree, command, platform, runtime and execution
environment fingerprints. Environment values are hashed, never persisted; `PWD`
and `OLDPWD` are excluded because worktree paths inherently differ. Older
fingerprints are conservatively missed once because they lack environment evidence.
Only uncached commands consume execution slots; inferred preparation is skipped
when every requested check is already cached. Failure or
cancellation never records a successful result. Parallel siblings settle before
the lifecycle proceeds or releases its repository/resource locks.

With `validationCache: "repository"`, identical concurrent validation plans in the
same repository/runtime share one run. A bounded, OS-owned mutex stays held through
tree verification and cache publication. Waiters recheck the verified cache after
acquiring it. Different trees, plans or environments use separate mutexes. Session
caching remains the default; no repository is silently opted into broader reuse.

Only enable repository caching for checks whose result depends on the tracked tree,
command and environment, independent of worktree path, untracked inputs and external
mutable services. Checks must not need per-worktree output artifacts or side effects.
Use `session` or `off` otherwise. This is result reuse, not build-artifact distribution.
Different repositories never share validation results. Separate runtime homes keep
separate caches even when they share queue capacity.

Cancellation of a reuse waiter leaves the owner running. A crashed owner's mutex is
released by the OS; no success is published before verification. Its running queue
entries still require the normal orphan recovery before new commands can start.
Full local-target recovery continues to bypass validation reuse.

## Test workers

Each queue slot runs one command, but a test runner inside it may start one
worker per CPU. Two such runs at once oversubscribe the machine. This
repository's `vitest.config.ts` therefore bounds Vitest's `maxWorkers`:

```text
maxWorkers = max(1, floor((available CPUs - 1) / min(queue concurrency, full validations)))
Windows:    max(1, floor((available CPUs - 1) / min(queue concurrency, full validations) / 4))
```

With the default of one [full validation at a time](#full-validation-turns),
each run keeps Vitest's own default (15 workers on 16 threads). With
`--full-validations 2` and concurrency `2`, each run uses 7. Windows uses a
quarter of that bound (3 workers on 16 threads): it starts processes several
times slower, and the Git-heavy and CLI tests timed out with 15 workers. Post-integration
checks and directly launched runs can still overlap a validation. An
`unlimited` or unreadable queue setting divides by the resource-aware `auto` estimate,
because any number of runs may then overlap. The config only reads queue
settings; it never joins the queue.

That bound is a ceiling. When a run starts, `pnpm test`
(`scripts/run-tests.mjs`) lowers it to what the machine has free at that
moment, so a new run never pushes running or queued work harder:

- **Other running commands:** the CPUs are shared equally with the build
  queue's other running entries (the run's own entry, by its working
  directory, is not counted).
- **Free CPU:** at most the idle CPU threads (CPUs minus the 1-minute load
  average; a half-second idle sample on Windows, which then keeps a quarter).
- **Free memory:** one worker per 512 MB free after a 1 GB reserve. On macOS,
  free memory includes the inactive and speculative pages `vm_stat` reports,
  which the system reclaims on demand; never-used pages alone held macOS runs
  to the floor (BYT-519).
- **Floor:** never fewer than 2 workers, unless the ceiling itself is lower.

Each run prints the count and why into its output (the validation log), for
example `Vitest workers: 5 (16 CPUs / build queue concurrency 2; 5.6 of 16 CPUs
free, 9.3 GB memory free, 0 other queue commands running; lowered from 7 by
free CPU)`. Running `vitest` directly applies the same sizing in
`vitest.config.ts`.

### Load-only rerun

When a `pnpm test` run fails and every failure is a load symptom (a test or
hook timeout, the test watchdog, `EBUSY`/`resource busy or locked`, or a file
"being used by another process"), it reruns just those tests once with half
the workers. A failed `describe` hook or file-level error reruns its whole file.
The output says so, for example `Load-only test failures: 2 tests failed only
on timeout with 7 workers. Rerunning them once with 3 workers.`, then whether
the rerun passed. Any other failure, an unhandled error, or a failed rerun
fails validation as before (`Test failures not rerun: <reason>.`).

To override the sizing, set a whole number from 1 to 1024. An invalid value
stops the run with an error rather than being ignored. A load-only rerun still
halves an overridden count:

```sh
SESH_VITEST_MAX_WORKERS=15 pnpm test
```

PowerShell uses `$env:SESH_VITEST_MAX_WORKERS = '15'`. Vitest's own
`--maxWorkers` flag also takes precedence. Other repositories configure their
own runner's worker limit the same way.

The suite sets 90 s test and hook timeouts on macOS and Linux (180 s on
Windows) in `vitest.config.ts`; `pnpm test` passes no timeout flags. On
2026-12-18 the former 30 s limit failed 10 of 38 Git-heavy tests on a loaded
macOS host, with many passing at 25-30 s and `test/local-install.test.ts` at
34-44 s. The measurements below, from 2026-10-20 under the old 30 s limit, were taken on
a 16-thread, 11 GB WSL host with the queue at concurrency `2` and both slots
running full suites with 7 workers each. Two measured runs passed 494 tests (2 skipped)
in 352 s and 358 s. The slowest test took 18.0 s, including its
`beforeEach`/`afterEach` hooks, and no other test exceeded 14 s, which leaves
at least 1.6x headroom. The repository workflow tests, then one sequential
`test/handoff.test.ts`, set the suite's wall time; they are now split by
scenario into `test/handoff*.test.ts` files that run in parallel, each still in
sequence. Change a timeout only with new measurements; when
a test times out, check its recorded queue load ([failure
evidence](#failure-evidence)) first.

## Failure evidence

When a validation command fails, its failure record keeps more than the exit
code. The session's `validationFailure` and its incident hold:

- `outputTail`: the last 60 lines (at most 6 KiB) of stdout and of stderr;
- `logPath`: the full output under `<runtime>/logs/validation/`, readable only
  by the current user (`logError` explains a log that could not be written);
- `failingTests` and `firstErrorLine`, parsed from the output (Vitest,
  including project labels, Jest, Bun, pytest, Go, Rust and TAP);
- `failureLocations`: up to 10 `file:line` locations named in the output
  (stack frames, Vitest pointers, compiler errors), test files first and
  relative to the validated checkout;
- `queueLoad`: running and waiting queue entries and the effective capacity
  when the failure was recorded, plus `bypassed`: commands running without a
  slot under [`bypassBuildQueue`](#lightweight-commands).

`running` includes the failed command when it ran to an exit code; its slot is
released just before sampling. A failed lightweight command is counted in
`bypassed` instead. A command that never started, such as one whose
queue wait timed out, is not counted. A failure with several running entries or
waiters suggests resource contention; a repeatable failure on an idle queue
points to a code defect.
`seshx status` and `seshx incident <ticket>` print these facts, including how
many other validations were running or waiting, and each failure prints its log
path when it happens.

Output is stripped of terminal control codes and redacted before it is stored:
values of secret-named environment variables (for example `*_TOKEN`,
`*_SECRET`, `*PASSWORD*`, `*_KEY`) and common shapes such as authorization
headers, URL credentials, signed URL parameters, private keys, JWTs and
provider tokens. Redaction is best-effort, so review a log before sharing it
and keep credentials out of command output. Logs are written only for session
validations and are never removed automatically; delete old files under
`logs/validation/` when they are no longer needed.

Incident fingerprints include the failing test names, or else the first error
line, so unrelated failures of one broad command such as `pnpm test` no longer
share a fingerprint. Durations, digits and SHAs are normalized, so a recurring
failure still groups together. Other incidents keep their previous fingerprints.

## Measurement

Build first, then run:

```sh
pnpm build
node scripts/benchmark-build-queue.mjs /tmp/queue-results.json
```

The benchmark uses disposable Git repositories and an isolated queue. It compares
four directly launched sessions with queue limits of one and two. Each session
runs a real TypeScript check and a fixed memory/CPU test. It records completion
time, failed sessions, and sampled summed process-tree RSS across three rotated
repetitions. RSS sampling currently requires Linux `/proc`; it includes parent
process overhead, double-counts shared pages, and can miss peaks between samples.
It does not impose memory pressure or claim to measure an OOM threshold.

See [the recorded local results](build-queue-results.md) for measurements and
platform coverage. Native Windows queue smoke coverage passed; native macOS execution remains
unverified.

For the follow-up speed comparison against actual earlier installations:

```sh
node scripts/benchmark-validation-reuse.mjs /tmp/reuse-results.json /path/to/pre-queue/dist /path/to/queued/dist
```

This measures four concurrent validation sessions in separate worktrees of two
repositories, with independent checks and explicitly cacheable matching checks.
See [speed comparison results](validation-reuse-results.md).
