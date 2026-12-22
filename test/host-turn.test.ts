import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { acquireValidationTurn, releaseBuildSlot } from "../src/build-queue.js";
import {
  acquireHostTurn,
  releaseHostTurn,
  slotStaleMs,
} from "../src/host-turn.js";

let shared: string;
let previous: string | undefined;
beforeEach(async () => {
  previous = process.env.BUILD_HOST_QUEUE;
  shared = await mkdtemp(join(tmpdir(), "sesh-test-host-queue-"));
});
afterEach(async () => {
  if (previous === undefined) delete process.env.BUILD_HOST_QUEUE;
  else process.env.BUILD_HOST_QUEUE = previous;
  await rm(shared, { recursive: true, force: true });
});
const reading = (name: string, busy: string | null, at = Date.now()) =>
  writeFile(join(shared, name), JSON.stringify({ at, busy }));

it("lets one full validation at a time run across the systems sharing a computer", async () => {
  await reading("host.json", null);
  await reading("guest.json", null);
  process.env.BUILD_HOST_QUEUE = JSON.stringify({
    root: shared,
    id: "native",
    guest: false,
  });
  const signal = new AbortController().signal;
  const native = await acquireValidationTurn(
    "/work/a",
    "source validation",
    "session-a",
    signal,
  );
  expect(native.host).toBeDefined();

  // The guest system waits for the turn, naming who holds it.
  const waits: string[] = [];
  const guest = acquireHostTurn(
    { root: shared, id: "guest", guest: true },
    "integration validation",
    "session-b",
    30,
    signal,
    (reason) => waits.push(reason),
  );
  await expect.poll(() => waits.length).toBeGreaterThan(0);
  expect(waits[0]).toMatch(
    /^held by source validation \[session-a, pid \d+\] on native$/,
  );

  // A busy computer does not take back a running turn; its holder releases it.
  await reading("host.json", "CPU is 97% busy");
  await releaseBuildSlot(native);
  await expect
    .poll(() => waits.at(-1))
    .toBe("physical computer CPU is 97% busy");
  await reading("host.json", null);
  const turn = await guest;
  expect(
    JSON.parse(await readFile(join(shared, "build-slot.json"), "utf8")),
  ).toMatchObject({ participant: "guest", sessionId: "session-b" });
  await releaseHostTurn(turn);
  expect(existsSync(join(shared, "build-slot.json"))).toBe(false);
});

it("takes over a turn whose holder stopped refreshing it", async () => {
  await reading("host.json", null);
  await writeFile(
    join(shared, "build-slot.json"),
    JSON.stringify({
      version: 1,
      token: "old",
      participant: "native",
      sessionId: "session-gone",
      label: "source validation",
      pid: 1,
      hostname: "another-system",
      platform: "win32",
      startedAt: new Date().toISOString(),
      at: Date.now() - slotStaleMs - 1000,
    }),
  );
  const turn = await acquireHostTurn(
    { root: shared, id: "native", guest: false },
    "source validation",
    "session-new",
    30,
    new AbortController().signal,
  );
  await releaseHostTurn(turn);
});
