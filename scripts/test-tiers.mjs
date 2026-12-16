// Test tiers for `pnpm test`. Canonical description: docs/development.md,
// "Test tiers".
//
// The fast tier runs every quick test file plus the slow test files (marked
// `// @slow-test`) related to the paths a change touches. The full tier runs
// every test file. Whatever this module cannot map safely runs the full tier.
// scripts/run-tests.mjs is the command; this module only decides and runs.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Changes to these paths can break any test, so they run the full suite. */
export const FULL_SUITE_TRIGGERS = [
  {
    reason: "changes how tests build or run",
    paths: [
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "tsconfig.build.json",
      "vitest.config.ts",
      ".gitattributes",
      "scripts/build-info.mjs",
      "scripts/run-tests.mjs",
      "scripts/test-tiers.mjs",
      "test/canonical-tmpdir.ts",
      "test/git-config-isolation.ts",
      "test/queue-isolation.ts",
      "test/skill-isolation.ts",
      "test/test-watchdog.ts",
    ],
  },
  {
    reason: "is handoff or recovery code",
    paths: [
      "src/handoff.ts",
      "src/recovery.ts",
      "src/reconcile.ts",
      "src/promotion.ts",
      "src/sync-target.ts",
      "src/integration-batch.ts",
      "src/source-state.ts",
      "src/coordinator.ts",
    ],
  },
  {
    reason: "is locking code",
    paths: ["src/lock.ts", "src/file-lock.ts", "src/resource-lock.ts"],
  },
  {
    reason: "is validation code",
    paths: [
      "src/validation*.ts",
      "src/cache.ts",
      "src/target-move-reuse.ts",
      "src/build-queue.ts",
      "src/queued-process.ts",
      "src/process.ts",
      "src/process-tree.ts",
      "src/worker-budget.ts",
    ],
  },
  {
    reason: "is shared by every command",
    paths: [
      "src/cli.ts",
      "src/git.ts",
      "src/runtime.ts",
      "src/types.ts",
      "harnesses.json",
    ],
  },
];

/**
 * Paths no test needs to run for. They are checked after test relations, so
 * a file a test reads (such as GLOBAL_AGENTS_SNIPPET.md) still runs that test.
 */
export const NO_TEST_PATHS = [
  "*.md",
  "docs/**",
  "LICENSE",
  "TASKS.json",
  ".gitignore",
  ".github/**",
];

/** Base branches tried, nearest first; SESH_TEST_BASE overrides them. */
export const BASE_CANDIDATES = [
  "dev",
  "main",
  "origin/dev",
  "origin/main",
  "@{upstream}",
];

const TEST_FILE = /\.(?:test|spec)\.(?:c|m)?[jt]sx?$/;
const CODE_FILE = /\.(?:c|m)?[jt]sx?$/;
const SLOW_MARKER = /^[ \t]*\/\/[ \t]*@slow-test\b/m;
const COVERS_MARKER = /^[ \t]*\/\/[ \t]*@covers[ \t]+(.+)$/gm;
const LITERAL = String.raw`(?:"[\w.@/-]+"|'[\w.@/-]+')`;
const LITERAL_SEQUENCE = new RegExp(
  String.raw`${LITERAL}(?:\s*,\s*${LITERAL})*`,
  "g",
);
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
]);
const OWN_FLAGS = new Set(["--fast", "--full", "--plan"]);

/** A RegExp for a `**`, `*` and `?` glob over `/`-separated paths. */
export function globToRegExp(glob) {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      index += 1;
      if (glob[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function matchesAny(path, globs) {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/** Every file under `directory`, as `/`-separated repository paths. */
export function listFiles(root = REPOSITORY_ROOT, directory = "") {
  const absolute = join(root, directory);
  if (!existsSync(absolute)) return [];
  const found = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(root, path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/**
 * Every Vitest test file with its tier and the repository paths it relates
 * to: itself, the modules it and its test helpers import, `src/<name>` for
 * `test/<name>.test.*`, repository paths it names, and `// @covers` globs.
 */
export function scanTests(root = REPOSITORY_ROOT) {
  return listFiles(root)
    .filter((path) => TEST_FILE.test(path))
    .sort()
    .map((path) => {
      const text = readFileSync(join(root, path), "utf8");
      const related = new Set([path]);
      collectReferences(root, path, text, related, new Set([path]));
      const name = posix.basename(path).replace(TEST_FILE, "");
      for (const extension of [".ts", ".mjs"])
        if (existsSync(join(root, `src/${name}${extension}`)))
          related.add(`src/${name}${extension}`);
      return {
        path,
        slow: SLOW_MARKER.test(text),
        covers: [...text.matchAll(COVERS_MARKER)].flatMap((match) =>
          match[1].trim().split(/\s+/),
        ),
        related: [...related].sort(),
      };
    });
}

function collectReferences(root, fromPath, text, related, visited) {
  const directory = posix.dirname(fromPath);
  for (const match of text.matchAll(LITERAL_SEQUENCE)) {
    const literals = [...match[0].matchAll(/["']([\w.@/-]+)["']/g)].map(
      (literal) => literal[1],
    );
    const candidates = literals.filter((literal) => literal.includes("/"));
    // join(process.cwd(), "GLOBAL_AGENTS_SNIPPET.md") names a root file.
    const fromRoot = /cwd\(\)\s*,\s*$/.test(
      text.slice(Math.max(0, match.index - 40), match.index),
    );
    if (literals.length > 1 || fromRoot) candidates.push(literals.join("/"));
    for (const candidate of candidates) {
      if (candidate.startsWith("./") || candidate.startsWith("../")) {
        const module = resolveModule(root, directory, candidate);
        if (!module) continue;
        related.add(module);
        // Follow test helpers, such as test/handoff-fixture.ts.
        if (
          module.startsWith("test/") &&
          CODE_FILE.test(module) &&
          !TEST_FILE.test(module) &&
          !visited.has(module)
        ) {
          visited.add(module);
          const helper = readFileSync(join(root, module), "utf8");
          collectReferences(root, module, helper, related, visited);
        }
        continue;
      }
      for (const path of [candidate, posix.join(directory, candidate)])
        if (
          !path.startsWith("../") &&
          path !== "." &&
          existsSync(join(root, path))
        ) {
          related.add(path.replace(/\/+$/, ""));
          break;
        }
    }
  }
}

function resolveModule(root, directory, specifier) {
  const path = posix.normalize(posix.join(directory, specifier));
  if (path.startsWith("../")) return null;
  const options = path.endsWith(".js")
    ? [path.replace(/\.js$/, ".ts"), path]
    : [path];
  return options.find((option) => existsSync(join(root, option))) ?? null;
}

/** The reason `path` needs the full suite, or null. */
export function fullSuiteTrigger(path) {
  for (const group of FULL_SUITE_TRIGGERS)
    if (matchesAny(path, group.paths)) return group.reason;
  return null;
}

export function relatesTo(test, path) {
  return (
    test.related.some(
      (entry) => path === entry || path.startsWith(`${entry}/`),
    ) || matchesAny(path, test.covers)
  );
}

/**
 * The fast tier for `changed` paths: every quick test file plus the slow
 * ones related to a changed path; or the full tier, with the reason.
 */
export function selectTests(changed, tests) {
  if (changed.length === 0)
    return { tier: "full", reason: "no changes were found against the base" };
  const slowCauses = new Map();
  for (const path of changed) {
    const trigger = fullSuiteTrigger(path);
    if (trigger) return { tier: "full", reason: `${path} ${trigger}` };
    const related = tests.filter((test) => relatesTo(test, path));
    for (const test of related)
      if (test.slow && !slowCauses.has(test.path))
        slowCauses.set(test.path, path);
    // A deleted test file needs nothing; other unmapped paths need everything.
    const needsNothing =
      TEST_FILE.test(path) || matchesAny(path, NO_TEST_PATHS);
    if (related.length || needsNothing) continue;
    return { tier: "full", reason: `no test is mapped to ${path}` };
  }
  const slowTotal = tests.filter((test) => test.slow).length;
  return {
    tier: "fast",
    quick: tests.filter((test) => !test.slow).map((test) => test.path),
    slow: [...slowCauses]
      .map(([path, cause]) => ({ path, cause }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    skipped: slowTotal - slowCauses.size,
  };
}

function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/**
 * Paths changed since the nearest base branch, including uncommitted and
 * untracked files; or an error that sends the run to the full tier.
 */
export function changedFiles(root = REPOSITORY_ROOT, env = process.env) {
  let base = null;
  const refs = env.SESH_TEST_BASE ? [env.SESH_TEST_BASE] : BASE_CANDIDATES;
  for (const ref of refs) {
    const commit = git(root, ["merge-base", "HEAD", ref])?.trim();
    const count = commit
      ? git(root, ["rev-list", "--count", `${commit}..HEAD`])
      : null;
    if (count === null) continue;
    const distance = Number(count);
    if (!base || distance < base.distance) base = { ref, commit, distance };
  }
  if (!base)
    return {
      error: env.SESH_TEST_BASE
        ? `the base ${env.SESH_TEST_BASE} was not found`
        : `no base branch was found (tried ${BASE_CANDIDATES.join(", ")})`,
    };
  const diff = git(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base.commit,
  ]);
  const untracked = git(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (diff === null || untracked === null)
    return { error: "Git could not list the changed files" };
  const paths = new Set(`${diff}\0${untracked}`.split("\0").filter(Boolean));
  return { base: base.ref, paths: [...paths].sort() };
}

function isCi(env) {
  const value = (env.CI ?? "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/**
 * What `pnpm test` runs for `argv`: `vitestArgs` and a description, or an
 * `error`. `options.changed` and `options.tests` replace Git and the scan.
 */
export function planRun(args, env = process.env, options = {}) {
  const root = options.root ?? REPOSITORY_ROOT;
  // `pnpm test -- --plan` may pass the separator through.
  const argv = args.filter((argument) => argument !== "--");
  const requested = (env.SESH_TEST_TIER ?? "").trim().toLowerCase();
  if (!["", "auto", "fast", "full"].includes(requested))
    return { error: "SESH_TEST_TIER must be fast, full or auto." };
  let tier = requested === "auto" ? "" : requested;
  const flags = [];
  let positional = false;
  for (const argument of argv) {
    if (argument === "--fast" || argument === "--full")
      tier = argument.slice(2);
    else if (argument !== "--plan") {
      flags.push(argument);
      positional ||= !argument.startsWith("-");
    }
  }
  const planOnly = argv.includes("--plan");
  const full = (reason) => ({
    tier: "full",
    reason,
    planOnly,
    vitestArgs: flags,
  });
  // Files, filters or flag values given: run Vitest with them, as before.
  if (positional)
    return {
      tier: "custom",
      reason: "Vitest arguments were given",
      planOnly,
      vitestArgs: argv.filter((argument) => !OWN_FLAGS.has(argument)),
    };
  if (tier === "full") return full("requested");
  if (!tier && isCi(env)) return full("CI runs every test");
  const changes = options.changed
    ? { base: options.base ?? "the given base", paths: options.changed }
    : changedFiles(root, env);
  if (changes.error) return full(changes.error);
  const tests = options.tests ?? scanTests(root);
  const selection = selectTests(changes.paths, tests);
  if (selection.tier === "full") return full(selection.reason);
  return {
    ...selection,
    base: changes.base,
    changed: changes.paths,
    planOnly,
    vitestArgs: [
      ...flags,
      ...selection.quick,
      ...selection.slow.map((test) => test.path),
    ],
  };
}

/** Plain lines describing a plan, for people and validation logs alike. */
export function describePlan(plan) {
  if (plan.error) return [plan.error];
  if (plan.tier === "custom") return ["Test tier: custom (Vitest arguments)"];
  if (plan.tier === "full") return [`Test tier: full (${plan.reason})`];
  const lines = [
    `Test tier: fast (${plan.quick.length} quick files, ${plan.slow.length} related slow files; ${plan.skipped} slow files skipped)`,
    `Changed since ${plan.base}: ${plan.changed.length} files`,
  ];
  if (plan.slow.length) {
    lines.push("Related slow files:");
    for (const test of plan.slow)
      lines.push(`  ${test.path} (${test.cause})`);
  }
  lines.push("Every test: pnpm test:full");
  return lines;
}

/** Runs the plan for `argv` and returns the exit code. */
export function main(argv = process.argv.slice(2), env = process.env) {
  const plan = planRun(argv, env);
  const lines = describePlan(plan);
  if (plan.error) {
    process.stderr.write(`${lines.join("\n")}\n`);
    return 2;
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  if (plan.planOnly) {
    if (plan.tier === "fast")
      process.stdout.write(
        `Files:\n${[...plan.quick, ...plan.slow.map((test) => test.path)]
          .map((path) => `  ${path}`)
          .join("\n")}\n`,
      );
    return 0;
  }
  const vitest = join(REPOSITORY_ROOT, "node_modules", "vitest", "vitest.mjs");
  if (!existsSync(vitest)) {
    process.stderr.write(
      "Vitest is not installed. Run pnpm install, then pnpm test again.\n",
    );
    return 1;
  }
  const result = spawnSync(
    process.execPath,
    [vitest, "run", ...plan.vitestArgs],
    { cwd: REPOSITORY_ROOT, stdio: "inherit", windowsHide: true },
  );
  if (result.error) {
    process.stderr.write(`Vitest did not start: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}
