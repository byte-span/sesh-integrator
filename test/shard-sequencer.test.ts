import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assignShards } from "./shard-sequencer.js";

it("runs every test file in exactly one shard, balanced by measured time", () => {
  const weights = JSON.parse(
    readFileSync(join(process.cwd(), "test", "shard-weights.json"), "utf8"),
  ) as Record<string, number>;
  const files = [...Object.keys(weights), "test/new-file.test.ts"];
  const weightOf = (path: string) => weights[path] ?? 1;
  const shards = assignShards(files, weightOf, 6);

  expect(shards).toHaveLength(6);
  expect(shards.flat().sort()).toEqual([...files].sort());
  // Each shard computes the assignment on its own, so it must not depend on order.
  expect(assignShards([...files].reverse(), weightOf, 6)).toEqual(shards);
  const totals = shards.map((shard) =>
    shard.reduce((sum, path) => sum + weightOf(path), 0),
  );
  const heaviest = Math.max(...files.map(weightOf));
  expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(
    heaviest,
  );
});
