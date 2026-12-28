// Test tier selection for `pnpm test` (scripts/test-tiers.mjs). See
// docs/development.md, "Test tiers".
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  CORE_SLOW_TESTS,
  CORE_TRIGGERS,
  REPOSITORY_ROOT,
  changedFiles,
  globToRegExp,
  listFiles,
  planRun,
  scanTests,
} from "../scripts/test-tiers.mjs";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function layout(files) {
  const root = mkdtempSync(join(tmpdir(), "sesh-test-tiers-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const SLOW = "// @slow-test\n";
const REPOSITORY = {
  "src/alpha.ts": "",
  "src/beta.ts": "",
  "src/gamma.ts": "",
  "src/unmapped.ts": "",
  "scripts/tool.sh": "",
  "GLOBAL.md": "",
  "README.md": "",
  "docs/guide.md": "",
  "test/helper.ts": 'export * from "../src/gamma.js";\n',
  "test/quick.test.ts": 'import "../src/alpha.js";\n',
  "test/alpha.test.ts": SLOW,
  "test/beta-flow.test.ts": `${SLOW}// @covers src/beta.ts GLOBAL.md\n`,
  "test/gamma-flow.test.ts": `${SLOW}import "./helper.js";\n`,
  "test/tool.test.ts": `${SLOW}join(process.cwd(), "scripts", "tool.sh");\n`,
  "test/other.test.ts": SLOW,
};

it("runs every quick test plus only the slow tests related to the change", () => {
  const root = layout(REPOSITORY);
  const plan = (changed) => planRun([], {}, { root, changed });
  const slow = (changed) => plan(changed).slow.map((test) => test.path);

  const beta = plan(["src/beta.ts", "docs/guide.md"]);
  expect(beta.tier).toBe("fast");
  expect(beta.slow).toEqual([
    { path: "test/beta-flow.test.ts", cause: "src/beta.ts" },
  ]);
  expect(beta.skipped).toBe(4);
  expect(beta.vitestArgs).toEqual([
    "test/quick.test.ts",
    "test/beta-flow.test.ts",
  ]);
  // Same-name source, imports through a test helper, named paths, @covers.
  expect(slow(["src/alpha.ts"])).toEqual(["test/alpha.test.ts"]);
  expect(slow(["src/gamma.ts"])).toEqual(["test/gamma-flow.test.ts"]);
  expect(slow(["test/helper.ts"])).toEqual(["test/gamma-flow.test.ts"]);
  expect(slow(["scripts/tool.sh"])).toEqual(["test/tool.test.ts"]);
  expect(slow(["GLOBAL.md"])).toEqual(["test/beta-flow.test.ts"]);
  expect(slow(["test/other.test.ts"])).toEqual(["test/other.test.ts"]);
  // Documentation and a deleted test file need no slow test.
  expect(slow(["README.md", "test/removed.test.ts"])).toEqual([]);
});

it("adds the core slow tests for shared or unmapped changes", () => {
  const root = layout(REPOSITORY);
  const core = ["test/other.test.ts", "test/alpha.test.ts"];
  const plan = (changed) => planRun([], {}, { root, changed, core });

  const handoff = plan(["README.md", "src/handoff.ts", "src/alpha.ts"]);
  expect(handoff).toMatchObject({
    tier: "core",
    reason: "src/handoff.ts is handoff or recovery code",
    core: ["test/other.test.ts"],
    slow: [{ path: "test/alpha.test.ts", cause: "src/alpha.ts" }],
    skipped: 3,
  });
  expect(handoff.vitestArgs).toEqual([
    "test/quick.test.ts",
    "test/other.test.ts",
    "test/alpha.test.ts",
  ]);
  expect(plan(["src/validation-output.ts"]).reason).toBe(
    "src/validation-output.ts is validation code",
  );
  expect(plan(["src/lock.ts"]).reason).toBe("src/lock.ts is locking code");
  expect(plan(["vitest.config.ts"]).reason).toBe(
    "vitest.config.ts changes how tests build or run",
  );
  expect(plan(["src/unmapped.ts"])).toMatchObject({
    tier: "core",
    reason: "no test is mapped to src/unmapped.ts",
  });
});

it("runs the full suite for unknown changes, in GitHub Actions and on request", () => {
  const root = layout(REPOSITORY);
  const reason = (changed, { argv = [], env = {} } = {}) => {
    const plan = planRun(argv, env, { root, changed });
    return plan.tier === "full" ? plan.reason : plan.tier;
  };

  expect(reason(["src/handoff.ts"], { argv: ["--full"] })).toBe("requested");
  expect(reason([])).toBe("no changes were found against the base");
  expect(
    reason(["README.md"], { env: { CI: "true", GITHUB_ACTIONS: "true" } }),
  ).toBe("GitHub Actions runs every test");
  // Agent workers set CI=1 for every command; delivery validation stays tiered.
  expect(reason(["README.md"], { env: { CI: "1" } })).toBe("fast");
  expect(
    reason(["README.md"], {
      env: { GITHUB_ACTIONS: "true", SESH_TEST_TIER: "fast" },
    }),
  ).toBe("fast");
  expect(reason(["README.md"], { argv: ["--full"] })).toBe("requested");
  expect(reason(["README.md"], { env: { SESH_TEST_TIER: "full" } })).toBe(
    "requested",
  );
  expect(
    planRun(["test/quick.test.ts", "-t", "name"], {}, { root, changed: [] }),
  ).toMatchObject({
    tier: "custom",
    vitestArgs: ["test/quick.test.ts", "-t", "name"],
  });
  expect(
    planRun([], { SESH_TEST_TIER: "slowest" }, { root, changed: [] }).error,
  ).toMatch(/SESH_TEST_TIER/);
});

it("finds committed, uncommitted and untracked changes since the nearest base", () => {
  const root = layout({ "base.txt": "base\n", "keep.txt": "keep\n" });
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Tier Test", "-c", "user.email=tier@example.com"].concat(
        args,
      ),
      { cwd: root, encoding: "utf8", windowsHide: true },
    );
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "dev");
  writeFileSync(join(root, "dev.txt"), "dev\n");
  git("add", "dev.txt");
  git("commit", "-q", "-m", "dev");
  git("switch", "-q", "-c", "task");
  writeFileSync(join(root, "committed.txt"), "task\n");
  git("add", "committed.txt");
  git("commit", "-q", "-m", "task");
  writeFileSync(join(root, "keep.txt"), "edited\n");
  writeFileSync(join(root, "untracked.txt"), "new\n");

  expect(changedFiles(root, {})).toEqual({
    base: "dev",
    paths: ["committed.txt", "keep.txt", "untracked.txt"],
  });
  expect(changedFiles(root, { SESH_TEST_BASE: "main" }).paths).toEqual([
    "committed.txt",
    "dev.txt",
    "keep.txt",
    "untracked.txt",
  ]);
});

it("keeps every @covers glob, core trigger and core test pointing at real files", () => {
  const files = listFiles(REPOSITORY_ROOT);
  const matches = (glob) => files.some((file) => globToRegExp(glob).test(file));
  const tests = scanTests(REPOSITORY_ROOT);

  expect(
    tests.flatMap((test) =>
      test.covers
        .filter((glob) => !matches(glob))
        .map((glob) => `${test.path}: ${glob}`),
    ),
  ).toEqual([]);
  expect(
    CORE_TRIGGERS.flatMap((group) => group.paths).filter(
      (path) => !matches(path),
    ),
  ).toEqual([]);
  const slow = new Set(
    tests.filter((test) => test.slow).map((test) => test.path),
  );
  expect(CORE_SLOW_TESTS.filter((path) => !slow.has(path))).toEqual([]);
  expect(tests.find((test) => test.path === "test/handoff.test.ts")?.slow).toBe(
    true,
  );
});
