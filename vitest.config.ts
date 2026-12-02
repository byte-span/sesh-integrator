import { defineConfig } from "vitest/config";
import { resolveTestWorkers } from "./src/worker-budget.js";

export default defineConfig(async () => {
  // Bound workers so concurrent queued validations share the CPUs instead of
  // each starting one worker per core. SESH_VITEST_MAX_WORKERS overrides it.
  const workers = await resolveTestWorkers();
  if (!process.env.VITEST_WORKER_ID)
    process.stderr.write(
      `Vitest workers: ${workers.maxWorkers} (${workers.source})\n`,
    );
  return {
    test: {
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
    },
  };
});
