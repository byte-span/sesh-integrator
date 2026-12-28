// Every test of a split file (test/test-parts.ts) runs in exactly one part, and
// every part has its file: a missing part file would skip its tests silently.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPart, testParts } from "./test-parts.js";

const directory = join(process.cwd(), "test");
const files = readdirSync(directory);

describe("split test files", () => {
  it("has one part file for each part after the first, and no others", () => {
    const expected = new Map<string, string>();
    for (const file of files.filter((name) => /\.test\.ts$/.test(name))) {
      const count = /\btestParts\((\d+)\)/.exec(
        readFileSync(join(directory, file), "utf8"),
      )?.[1];
      for (let part = 2; count && part <= Number(count); part += 1)
        expected.set(
          file.replace(/\.test\.ts$/, `.part${part}.test.ts`),
          `await runPart(${part}, () => import("./${file.replace(/\.ts$/, ".js")}"));`,
        );
    }
    const found = new Map(
      files
        .filter((name) => /\.part\d+\.test\.ts$/.test(name))
        .map((name) => [
          name,
          /^await runPart\(.*$/m.exec(
            readFileSync(join(directory, name), "utf8"),
          )?.[0],
        ]),
    );
    expect(found).toEqual(expected);
    expect(expected.size).toBeGreaterThan(0);
  });

  it("gives each test, and each row of a table, to exactly one part", async () => {
    // A stand-in for Vitest's `it` that records what a part registers.
    const recorder = (names: string[]) => {
      const it = (name: string) => void names.push(name);
      it.each = (rows: string[]) => (name: string) =>
        rows.forEach((row) => names.push(name.replace("%s", row)));
      it.skipIf = (skip: boolean) => (name: string) =>
        void names.push(skip ? `skipped ${name}` : name);
      return it as unknown as Parameters<typeof testParts>[1];
    };
    const suite = (it: ReturnType<typeof testParts>) => {
      it("a", () => {});
      it.each(["b", "c", "d"])("row %s", () => {});
      it.skipIf(true)("e", () => {});
      it("f", () => {});
    };
    const parts: string[][] = [];
    for (const part of [1, 2, 3]) {
      const names: string[] = [];
      await runPart(part, async () => suite(testParts(3, recorder(names))));
      parts.push(names);
    }
    expect(parts).toEqual([
      ["a", "row d"],
      ["row b", "skipped e"],
      ["row c", "f"],
    ]);
    // Outside runPart, the file itself is part 1.
    const first: string[] = [];
    suite(testParts(3, recorder(first)));
    expect(first).toEqual(parts[0]);
    expect(() => testParts(1)).toThrow("does not exist");
  });
});
