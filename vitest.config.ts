import { defineConfig } from "vitest/config";
import { plannedWorkers, resolveTestWorkers } from "./src/worker-budget.js";
import WeightedShardSequencer from "./test/shard-sequencer.js";

export default defineConfig(async () => {
  // Size workers from the build queue and what the machine has free, so runs
  // share the CPUs instead of each starting one worker per core.
  // SESH_VITEST_MAX_WORKERS overrides it. `pnpm test` (scripts/run-tests.mjs)
  // sizes and logs the count itself and passes it in.
  const planned = plannedWorkers();
  const workers = planned
    ? { maxWorkers: planned, source: "planned" }
    : await resolveTestWorkers();
  if (!planned && !process.env.VITEST_WORKER_ID)
    process.stderr.write(
      `Vitest workers: ${workers.maxWorkers} (${workers.source})\n`,
    );
  // Windows starts processes about four times slower than Linux and macOS,
  // and Git-heavy tests spawn hundreds of them; hosted runners vary twofold.
  // On macOS and Linux, loaded hosts ran Git-heavy CLI tests at 25-45 s, so
  // 30 s failed on main; 90 s leaves about 2x headroom over the slowest.
  const timeout = process.platform === "win32" ? 180_000 : 90_000;
  return {
    test: {
      testTimeout: timeout,
      hookTimeout: timeout,
      // Each test builds fixtures under the canonical temp root, ignores the
      // machine's Git configuration, exercises disposable queue state, never
      // the operator's queue, and never touches the operator's harness skill
      // directories. A watchdog stops a test file stuck far past its timeout.
      setupFiles: [
        "./test/canonical-tmpdir.ts",
        "./test/git-config-isolation.ts",
        "./test/queue-isolation.ts",
        "./test/skill-isolation.ts",
        "./test/test-watchdog.ts",
      ],
      maxWorkers: workers.maxWorkers,
      // `--shard=i/n` splits files by measured time, not count.
      sequence: { sequencer: WeightedShardSequencer },
    },
  };
});
