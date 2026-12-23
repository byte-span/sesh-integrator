# Live progress

[Back to the command reference](commands.md)

While `validate`, `integrate` or `resume` runs, seshx keeps a live record of
each command it runs for the session: setup commands, inferred preparation
(dependency installs), validation commands (parallel ones too) and
post-integration checks. Anyone can read it at any time to tell whether the
work is moving.

Progress is reported only. seshx never stops, kills or times out a command
because of it.

## Read it

```bash
seshx progress --session <session-id>            # summary for people
seshx progress --session <session-id> --json     # one JSON document
seshx progress --session <session-id> --tail 50  # add each step's last 50 output lines
```

- `--tail` without a number shows 40 lines; at most 200 are kept per step.
- `--no-progress-seconds <n>` recomputes the no-progress mark with your own
  threshold.
- Reading takes no session lock, repository lock or build queue slot, so it
  never waits for or slows the running command. It works from any directory.
- With no record yet, `--json` prints a document with `"state": "none"` and
  no steps.

The record lives in `<runtime>/progress/<session-id>.json`, replaced
atomically about once a second while output arrives and at every step change.
The next `validate`, `integrate` or `resume` for the session replaces it.

## Stream it

Add `--progress-json` to `validate`, `integrate` or `resume`:

```bash
seshx validate --session <session-id> --progress-json
```

stdout then carries one JSON line per event and nothing else; all human
output, including the commands' own output, moves to stderr. The exit code
is unchanged. Events:

| `event`         | When                                               |
| --------------- | -------------------------------------------------- |
| `started`       | The command starts (`sessionId` may still be null) |
| `step_started`  | A step starts running, also for each retry         |
| `step_finished` | A step passes or fails                             |
| `no_progress`   | A step is first marked as making no progress       |
| `heartbeat`     | Every 30 seconds while running                     |
| `finished`      | The command ends; `progress.state` is the result   |

```json
{"schema":"sesh-integrator/progress-event@1","event":"step_finished","stepId":"s2","progress":{ ... }}
```

`progress` is the progress document below without output tails.

## Document

`seshx progress --json` prints `sesh-integrator/progress@1`. Fields may be
added within the schema version, never removed or retyped.

```json
{
  "schema": "sesh-integrator/progress@1",
  "sessionId": "session_mxo1rfsi_97b228fe47",
  "command": "validate",
  "pid": 41822,
  "hostname": "build-01",
  "platform": "linux",
  "state": "running",
  "startedAt": "2026-12-15T10:00:00.000Z",
  "updatedAt": "2026-12-15T10:12:03.400Z",
  "finishedAt": null,
  "error": null,
  "elapsedSeconds": 723.4,
  "settings": {
    "noProgressSeconds": 600,
    "sampleSeconds": 15,
    "tailLines": 200
  },
  "readAt": "2026-12-15T10:12:03.900Z",
  "recorderAlive": true,
  "steps": [
    {
      "id": "s1",
      "label": "source validation",
      "command": ["pnpm", "test"],
      "cwd": "/home/me/code/app",
      "group": 1,
      "state": "running",
      "reused": null,
      "attempt": 1,
      "waitingFor": null,
      "pid": 41901,
      "startedAt": "2026-12-15T10:00:02.000Z",
      "finishedAt": null,
      "elapsedSeconds": 721.9,
      "exitCode": null,
      "error": null,
      "lastOutputAt": "2026-12-15T10:01:10.000Z",
      "outputLines": 312,
      "tests": {
        "runner": "pytest",
        "unit": "tests",
        "finished": 118,
        "total": 240
      },
      "check": "test",
      "usual": {
        "seconds": 840,
        "runs": 6,
        "hostname": "build-01",
        "platform": "linux"
      },
      "liveness": {
        "sampledAt": "2026-12-15T10:12:00.000Z",
        "alive": true,
        "processCount": 3,
        "childCount": 2,
        "cpuSeconds": 41.2,
        "cpuIncreasing": false,
        "lastCpuGrowthAt": "2026-12-15T10:01:15.000Z",
        "processes": [
          {
            "pid": 41901,
            "ppid": 41822,
            "name": "pnpm",
            "cpuSeconds": 1.1,
            "commandLine": "pnpm test"
          },
          {
            "pid": 41960,
            "ppid": 41901,
            "name": "python3",
            "cpuSeconds": 40.1,
            "commandLine": "python3 -m pytest"
          },
          {
            "pid": 42010,
            "ppid": 41960,
            "name": "claude",
            "cpuSeconds": 0,
            "commandLine": "claude --print"
          }
        ]
      },
      "noProgress": {
        "since": "2026-12-15T10:01:15.000Z",
        "seconds": 648.4,
        "basis": "output_and_cpu",
        "waitingOn": ["…same entries as liveness.processes…"]
      }
    }
  ],
  "reuse": null,
  "history": []
}
```

An integrate record after an earlier validate (steps shortened):

```json
{
  "command": "integrate",
  "reuse": {
    "outcome": "skipped",
    "reason": "the merged tree differs from the validated source tree outside any single validation tier (1 path(s): src/a.ts)",
    "tier": null,
    "differingPaths": 1,
    "reusedCommands": []
  },
  "history": [
    {
      "command": "validate",
      "state": "passed",
      "startedAt": "2026-12-15T09:00:00.000Z",
      "finishedAt": "2026-12-15T10:10:12.000Z",
      "elapsedSeconds": 4212,
      "error": null,
      "reuse": null,
      "steps": [
        {
          "id": "s1",
          "label": "unit",
          "state": "passed",
          "startedAt": "…",
          "finishedAt": "…",
          "elapsedSeconds": 4190.2,
          "…": "…"
        }
      ]
    }
  ]
}
```

Command:

- `command`: `validate`, `integrate` or `resume`.
- `state`: `running`, `passed` or `failed`. `error` holds the failure message.
- `recorderAlive`: whether the recording seshx process still runs (null when
  read from another host). `state: "running"` with `recorderAlive: false`
  means the command was interrupted and the record is no longer updated.
- `elapsedSeconds` of a running command and its running steps is computed
  when you read.

Steps, in the order seshx learned of them (a validation plan is listed before
it starts):

- `state`: `pending`, `running`, `passed`, `failed`, or `skipped` (never ran
  because the command ended first). Steps running at the same time share a
  `group` (validation step groups; null for setup, preparation and
  post-integration commands).
- `waitingFor`: what a pending step waits for, such as `build queue slot` or
  `validation resources: <keys>`.
- `reused`: `validation cache` or `source validation` when the step passed by
  reusing an earlier result without running.
- `attempt`: run count; transient retries rerun the same step.
- Named checks use the name from `checks.json` as their `label`, including
  parallel and cached steps. Legacy commands keep the phase label.
- `label` is `setup retry` for a dependency install seshx reruns before
  validating, because the earlier install failed, never completed or no longer
  matches the lockfile. It is its own step, after the failed `setup command`
  step when that ran in the same command.
- `lastOutputAt`, `outputLines`: the last output line's time and the line count.
- `tests`: best-effort counts from the output, or null:
  `{ runner, unit, finished, total }`. `total` is set up front where the
  runner prints one (pytest, cargo, TAP plans first), else from its final
  summary, else null. `runner` is `vitest`, `jest`, `pytest`, `tap`,
  `unittest`, `node-test`, `bun`, `cargo`, `go`, or `pattern` when only a
  checks.json declaration's patterns counted. `unit` is `files` (vitest,
  jest), `packages` (plain `go test`) or `tests`. A checks.json `progress`
  declaration wins over detection; see
  [Test progress](configuration.md#test-progress).
- `check`: the checks.json check name, or null for unnamed commands.
- `usual`: how long the check usually takes on this worker, or null with no
  passed run yet; see [Usual duration](#usual-duration).
- `tail` (file and `--tail` only): the last output lines, ANSI colors removed,
  secrets redacted.

Liveness, sampled every `settings.sampleSeconds` for each running step:

- `processes` is the step's process tree: its descendants and, on Linux and
  macOS, members of its process group that outlived their parent. Up to 20
  entries; `commandLine` is cut to 300 characters with secrets redacted.
- `cpuIncreasing`: a process gained CPU time or a new process appeared since
  the previous sample; null on the first sample.
- `error`: the process table could not be read; the other fields are from the
  last good sample.
- Linux reads `/proc`, macOS runs `ps`, Windows asks `Win32_Process` through
  PowerShell with no window.

Integration reuse (`reuse`, null until integration validation decides it):

- `outcome`: `exact-tree`, `applied` or `skipped`, as in
  [SPEC 10.6](../SPEC.md#106-clean-merge); `reason` says why.
- `tier`: the validation tier the differing paths matched, or null.
- `differingPaths`: how many paths differ between the source-validated tree
  and the merged tree.
- `reusedCommands`: the commands that reused a source-tree result once
  validation ends (null before). Exact-tree cache hits show on their steps as
  `reused: "validation cache"` instead.
- The performance record keeps the same values as `integrationSourceReuse*`
  metrics.

Earlier commands (`history`, oldest first, at most 20): when a new
validate, integrate or resume starts for the session, the record it replaces
is kept here as `{ command, state, startedAt, finishedAt, elapsedSeconds,
error, reuse, steps }`. Its steps keep their times, states, exit codes and
test counts, without tails or process samples. `state` is `interrupted` when
that command's process ended without recording an end: its running steps
read as `failed`, its pending ones as `skipped`. So a reader sees every step
of the session's commands in order, across retries and resumes, even after
restarting.

`noProgress` is set on a running step that has had no output and no CPU
growth (`basis: "output_and_cpu"`) for `settings.noProgressSeconds`, default
10 minutes. Without a working process sample it uses output alone
(`basis: "output_only"`). `waitingOn` lists the processes it is waiting on.
The mark clears when output or CPU growth resumes. seshx also prints one line
to stderr the first time a step is marked.

## Usual duration

Each time a named check passes after running (not reused), seshx keeps its
duration for that repository, check name and worker (hostname and platform).
Later steps of the same check carry `usual`:

```json
"usual": { "seconds": 2400, "runs": 7, "hostname": "win-w-dly-480", "platform": "win32" }
```

- `seconds`: the median of the last 10 passed runs on this worker.
- `runs`: how many runs the median uses.
- Together with `elapsedSeconds` a reader can say "usually ~40m on this
  worker, 33m so far". `seshx progress` prints it beside the step.

Durations live in `<runtime>/check-durations/<repository-hash>.json`, keyed by
the repository's Git common directory, so every worktree of a repository
shares them and they survive restarts. Failed runs are not kept. Reading or
writing them never fails or delays a command.

## Settings

Environment variables read by the running command:

| Variable                        | Default | Meaning                                |
| ------------------------------- | ------- | -------------------------------------- |
| `SESHX_NO_PROGRESS_SECONDS`     | 600     | Quiet time before the no-progress mark |
| `SESHX_PROGRESS_SAMPLE_SECONDS` | 15      | Process-tree sample interval           |
| `SESHX_PROGRESS_STREAM_SECONDS` | 30      | `--progress-json` heartbeat interval   |
