import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

// A validation run on a shared computer hands its commands BUILD_HOST_QUEUE and
// holds that shared turn itself, so tests inheriting it would wait on their own
// run. Tests that need it set their own folder (test/host-turn.test.ts).
delete process.env.BUILD_HOST_QUEUE;

let root: string;
let previous: string | undefined;
beforeEach(async () => {
  previous = process.env.SESH_BUILD_QUEUE_HOME;
  root = await mkdtemp(join(tmpdir(), "sesh-test-queue-"));
  process.env.SESH_BUILD_QUEUE_HOME = root;
  // Legacy overlap tests explicitly expect at least two simultaneous commands.
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({ concurrency: 2, waitSeconds: 30 }),
  );
  // They also run concurrent validations; turn-taking tests remove this.
  await writeFile(
    join(root, "heavy.json"),
    JSON.stringify({ fullValidations: "unlimited" }),
  );
});
afterEach(async () => {
  if (previous === undefined) delete process.env.SESH_BUILD_QUEUE_HOME;
  else process.env.SESH_BUILD_QUEUE_HOME = previous;
  await rm(root, { recursive: true, force: true });
});
