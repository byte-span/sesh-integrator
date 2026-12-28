// Runs a heavy test file as several Vitest files, so its tests run in
// parallel. Vitest runs the tests of one file one after another, and some
// Git-heavy files took 85 s alone on macOS; split in parts, no file runs past
// about 40 s (BYT-519). See docs/development.md, "Test tiers".
//
// A split file `test/<name>.test.ts` takes its `it` from `testParts(<count>)`
// and is part 1 itself. Each `test/<name>.part<n>.test.ts`, n from 2 to
// <count>, runs part n with `runPart(n, () => import("./<name>.test.js"))`.
// Tests go to parts in turn, in the order they are registered, so every test
// runs in exactly one part. test/test-parts.test.ts checks the part files.
// Run every part of a file with `pnpm test test/<name>`.
import { it as vitestIt, type TestAPI } from "vitest";

const PART = Symbol.for("sesh-integrator.test-part");
type PartGlobal = typeof globalThis & { [PART]?: number };

/** In `test/<name>.part<index>.test.ts`: run that part of the suite `load` imports. */
export async function runPart(
  index: number,
  load: () => Promise<unknown>,
): Promise<void> {
  const global = globalThis as PartGlobal;
  global[PART] = index;
  try {
    await load();
  } finally {
    delete global[PART];
  }
}

/**
 * The `it` of a file split into `count` parts: it registers only this part's
 * tests, through `register` (Vitest's `it`).
 */
export function testParts(
  count: number,
  register: TestAPI = vitestIt,
): TestAPI {
  const index = (globalThis as PartGlobal)[PART] ?? 1;
  if (!Number.isInteger(count) || count < 2 || index < 1 || index > count)
    throw new Error(
      `Test part ${index} of ${count} does not exist; see test/test-parts.ts.`,
    );
  let next = 0;
  const mine = () => next++ % count === index - 1;
  type Register = (...args: unknown[]) => unknown;
  const share =
    (register: () => Register) =>
    (...args: unknown[]) =>
      mine() ? register()(...args) : undefined;
  const api = register as unknown as Record<string, Register>;
  const it = share(() => api as unknown as Register) as unknown as Record<
    string,
    unknown
  >;
  for (const name of ["skip", "only", "todo", "fails", "concurrent"])
    it[name] = share(() => api[name]!);
  for (const name of ["skipIf", "runIf"])
    it[name] = (condition: unknown) =>
      share(() => api[name]!(condition) as Register);
  // Each row is a test of its own, so rows of one table spread over parts.
  it.each = (table: unknown, ...rest: unknown[]) => {
    if (!Array.isArray(table) || rest.length)
      return share(() => api.each!(table, ...rest) as Register);
    const rows = table.filter(() => mine());
    return (...args: unknown[]) =>
      rows.length ? (api.each!(rows) as Register)(...args) : undefined;
  };
  return it as unknown as TestAPI;
}
