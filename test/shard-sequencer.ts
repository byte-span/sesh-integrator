// Balanced `vitest --shard`: Vitest's own sharding splits files by count, so
// one shard can draw most of the Git-heavy files. This gives every shard about
// the same expected time instead, from the measured seconds per file in
// test/shard-weights.json. Every shard computes the same assignment from the
// same file list, so each file runs in exactly one shard. CI's Windows job
// uses it (see .github/workflows/ci.yml).
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

const SLOW_MARKER = /^[ \t]*\/\/[ \t]*@slow-test\b/m;
/** Seconds assumed for files missing from the weights: a typical file of its tier. */
const DEFAULT_SLOW_SECONDS = 15;
const DEFAULT_QUICK_SECONDS = 1;

/**
 * Split `paths` (repository-relative, `/`-separated) into `count` shards of
 * about equal total weight: the heaviest files first, each to the lightest
 * shard so far (ties to the lowest shard, then by path, so it is stable).
 */
export function assignShards(
  paths: string[],
  weightOf: (path: string) => number,
  count: number,
): string[][] {
  const shards = Array.from({ length: count }, () => ({
    total: 0,
    files: [] as string[],
  }));
  const ordered = [...new Set(paths)]
    .map((path) => ({ path, weight: weightOf(path) }))
    .sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
  for (const { path, weight } of ordered) {
    let lightest = shards[0]!;
    for (const shard of shards)
      if (shard.total < lightest.total) lightest = shard;
    lightest.files.push(path);
    lightest.total += weight;
  }
  return shards.map((shard) => shard.files.sort());
}

function readWeights(root: string): Record<string, number> {
  try {
    return JSON.parse(
      readFileSync(join(root, "test", "shard-weights.json"), "utf8"),
    ) as Record<string, number>;
  } catch {
    return {};
  }
}

function weightOf(
  root: string,
  weights: Record<string, number>,
  path: string,
): number {
  const measured = weights[path];
  if (typeof measured === "number") return measured;
  try {
    const text = readFileSync(join(root, path), "utf8");
    return SLOW_MARKER.test(text)
      ? DEFAULT_SLOW_SECONDS
      : DEFAULT_QUICK_SECONDS;
  } catch {
    return DEFAULT_QUICK_SECONDS;
  }
}

export default class WeightedShardSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const root = this.ctx.config.root;
    const weights = readWeights(root);
    const key = (spec: TestSpecification) =>
      relative(root, spec.moduleId).split("\\").join("/");
    const selected = new Set(
      assignShards(
        files.map(key),
        (path) => weightOf(root, weights, path),
        count,
      )[index - 1],
    );
    return files.filter((spec) => selected.has(key(spec)));
  }
}
