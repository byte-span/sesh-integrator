# Delivery check times on Linux (BYT-364)

Each repository's `checks.json` checks, timed one at a time on the 12-CPU Linux
worker `linux-w-dly-816` on 2026-12-22, before and after BYT-364. The goal:
every check under 2 minutes, and a full delivery (source plus integration)
well under 5.

Times come from runs inside the agent sandbox. Checks that need the network,
Unix sockets or `npm pack` failed there for that reason alone, so their times
are a lower bound; the worker's own runs outside the sandbox settle them.

| Repository            | Check                                             | Before               | After          | Change                                                                                   |
| --------------------- | ------------------------------------------------- | -------------------- | -------------- | ---------------------------------------------------------------------------------------- |
| sesh-integrator       | format:check                                      | 4 s                  | 4 s            |                                                                                          |
| sesh-integrator       | typecheck                                         | 2.5 s                | 2.5 s          |                                                                                          |
| sesh-integrator       | build                                             | 3 s                  | 3 s            |                                                                                          |
| sesh-integrator       | test, most changes (fast tier)                    | 16 s + build         | 16 s + build   |                                                                                          |
| sesh-integrator       | test, shared or unmapped code                     | 190 s (full)         | 40-75 s (core) | New core tier; the full suite runs in CI and with `pnpm test:full`                       |
| sesh-integrator       | test, full suite                                  | 190 s                | about 150 s    | Eval and harness smoke cases run concurrently (61 s to 23 s, 40 s to 14 s)               |
| sesh-integrator       | format-GLOBAL_AGENTS_SNIPPET, tasks, format-TASKS | under 1 s            | under 1 s      |                                                                                          |
| sesh-integrator       | workflow-tests                                    | 2 s                  | 2 s            |                                                                                          |
| agent-delly           | build                                             | 4.6 s                | 4.6 s          |                                                                                          |
| agent-delly           | typecheck, hub:typecheck                          | 4.2 s, 2.7 s         | 4.2 s, 2.7 s   |                                                                                          |
| agent-delly           | test                                              | about 150 s          | about 80 s     | Default suite only (`test:default`); the voice suite moved to its own check              |
| agent-delly           | voice-test (new)                                  | in test              | about 60 s     | Voice pytest (55 s, mostly real-time audio) runs beside `test` instead of after it       |
| agent-delly           | hosting-tests, python-syntax                      | 0.5 s, 0.1 s         | 0.5 s, 0.1 s   |                                                                                          |
| agent-bay             | test                                              | 4.4 s                | 4.4 s          | No change needed                                                                         |
| box-up                | check, format:check                               | 8.2 s, 0.6 s         | 8.2 s, 0.6 s   | No change needed                                                                         |
| claude-rc-supervisor  | test                                              | 0.6 s                | 0.6 s          | No change needed                                                                         |
| fig-sync              | all 8 checks                                      | under 1 s each       | under 1 s each | No change needed; `box-up-source` also fetches box-up from GitHub                        |
| q-tasks               | test                                              | 2.5 s                | 2.5 s          | No change needed                                                                         |
| script-yard           | delly-tests, spotify-tests, test, syntax checks   | 26 s, 3 s, 28 s, 0 s | same           | checks.json verified against the repository; no change needed                            |
| sink-tool             | typecheck, test, build                            | 1.9 s, 21 s, 1.5 s   | same           | checks.json verified; no change needed                                                   |
| secret-sync           | typecheck, test                                   | 0.4 s, 22 s          | same           | checks.json verified; no change needed                                                   |
| spotify-song-comments | format:check                                      | failed               | 5 s            | checks.json itself was not Prettier-formatted                                            |
| spotify-song-comments | typecheck, lint, build                            | 12 s, 5 s, 17 s      | same           |                                                                                          |
| spotify-song-comments | test                                              | failed               | 14 s           | Runs `test:no-docker`; `test:rls` needs Docker, as its AGENTS.md says                    |
| spotify-song-comments | desktop .NET builds and tests, desktop e2e        | failed               | removed        | Need Windows and .NET, or Playwright's Chromium; they stay manual, as its AGENTS.md says |
| spotify-song-comments | other desktop and task checks                     | under 4 s each       | same           |                                                                                          |
| fleet-tool            | typecheck, test                                   | 2.3 s, 45 s          | same           | checks.json verified; no change needed                                                   |
| fleet-scripts         | repairs, tasks                                    | under 1 s            | same           | checks.json verified; no change needed                                                   |

## Full delivery

sesh-integrator is the slowest repository to deliver. For a change to shared
code, source validation runs format, typecheck and the core test tier side by
side (about 80 s), and integration does the same plus the build (about 85 s):
under 3 minutes in all, against about 7 before. Integration still reuses source
results when the merged tree is the validated tree.

## macOS (BYT-519)

On the 10-CPU macOS worker `mac-w-dly-111`, sesh-integrator's `test` check
took 1374 s and source validation 1524 s (BYT-511, 2026-12-27). Two causes:

- Agent workers set `CI=1` on every command, and `CI` picked the full tier, so
  every delivery ran all 87 test files. Only GitHub Actions does now.
- macOS `freemem()` counts only never-used memory (about 2 GB of 16), which
  held every run to the 2-worker floor. Reclaimable memory now counts, giving
  8 workers on an otherwise quiet machine.

Inside the agent sandbox afterwards, a change touching shared code (core tier)
took 238 s with 8 workers. The longest file, `handoff-target-recovery`, took
85 s alone and 225 s under that load, and Vitest runs a file's tests one after
another. Heavy files now run in parts (`test/test-parts.ts`), about 40 s or
less alone each, so the run is no longer held up by one file. The core tier
needs about 890 CPU-seconds in the sandbox, about 90 s spread over 10 CPUs.
When other validations share the machine (load above the CPU count), workers
drop to 2 and no split keeps it under 2 minutes.

## Windows follow-up

Windows starts processes about four times slower than Linux. Worker setup
there should add Defender exclusions for worktrees, Node, pnpm and Git; that
belongs to the worker's machine setup, not to these repositories.
