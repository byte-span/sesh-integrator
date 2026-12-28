// Shared fixtures for the handoff*.test.ts scenario files. Each test builds a
// disposable Git repository and drives the built CLI (dist/cli.js) through it.
import { registerFixtureCheck } from "./fixture-validation.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect } from "vitest";
import { prependPath, realGitPath } from "./fake-program.js";

export interface Fixture {
  root: string;
  repo: string;
  runtime: string;
  auditHome: string;
  sourceCodexHome: string;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const temporaryRoots: string[] = [];
const cli =
  process.env.PARALLEL_INTEGRATOR_TEST_CLI ??
  join(process.cwd(), "dist", "cli.js");

/** Remove the fixture roots of the test that just finished (use in afterEach). */
async function removeTemporaryRoots(): Promise<void> {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
}

async function createFixture(sharedContents?: string): Promise<Fixture> {
  const fixture = await createUncheckedFixture(sharedContents);
  await registerFixtureCheck(fixture.runtime);
  return fixture;
}

async function createUncheckedFixture(
  sharedContents?: string,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "sesh-integrator-test-"));
  temporaryRoots.push(root);
  const fixture = {
    root,
    repo: join(root, "repo"),
    runtime: join(root, "runtime"),
    auditHome: join(root, "home"),
    sourceCodexHome: join(root, "source-codex-home"),
  };
  await mkdir(fixture.sourceCodexHome, { recursive: true });
  await writeFile(
    join(fixture.sourceCodexHome, "auth.json"),
    '{"test":true}\n',
  );
  await writeFile(
    join(fixture.sourceCodexHome, "config.toml"),
    'model = "test-model"\n',
  );
  await mkdir(fixture.repo, { recursive: true });
  git(fixture.repo, "init", "-b", "main");
  // One file write instead of three `git config` processes per fixture.
  await appendFile(
    join(fixture.repo, ".git", "config"),
    "[user]\n\tname = Test User\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n",
  );
  await writeFile(join(fixture.repo, "shared.txt"), sharedContents ?? "base\n");
  git(fixture.repo, "add", "shared.txt");
  git(fixture.repo, "commit", "-m", "base");
  await runCliOk(fixture, fixture.repo, ["init"]);
  await runCliOk(fixture, fixture.repo, ["register"]);
  return fixture;
}

async function addWorktree(fixture: Fixture, branch: string): Promise<string> {
  const path = join(fixture.root, branch);
  git(fixture.repo, "worktree", "add", "-b", branch, path, "main");
  return await realpath(path);
}

async function configureSharedTargetPromotion(
  fixture: Fixture,
): Promise<string> {
  const remote = join(fixture.root, "remote.git");
  git(fixture.root, "init", "--bare", remote);
  git(fixture.repo, "remote", "add", "origin", remote);
  git(fixture.repo, "push", "origin", "main");
  await updateConfig(fixture, (config) => {
    config.defaultTargetBranch = "dev";
    config.repositories[0].promotion = {
      type: "pull-request",
      mode: "shared-target",
      productionBranch: "main",
    };
  });
  return remote;
}

function advanceRemote(
  fixture: Fixture,
  remote: string,
  name: string,
  contents: string,
): void {
  const clone = join(
    fixture.root,
    `remote-writer-${Date.now()}-${Math.random()}`,
  );
  git(fixture.root, "clone", remote, clone);
  git(clone, "config", "user.name", "Remote User");
  git(clone, "config", "user.email", "remote@example.com");
  git(clone, "switch", "-c", "dev", "origin/main");
  commitFile(clone, name, contents, "remote movement");
  git(clone, "push", "origin", "dev");
}

function replaceRemoteHistory(fixture: Fixture, remote: string): void {
  const writer = join(fixture.root, `rewritten-${Date.now()}`);
  git(fixture.root, "clone", remote, writer);
  git(writer, "config", "user.name", "Remote User");
  git(writer, "config", "user.email", "remote@example.com");
  git(writer, "switch", "--orphan", "replacement");
  commitFile(writer, "replacement.txt", "replacement\n", "replace history");
  git(writer, "push", "--force", "origin", "HEAD:dev");
}

async function createMovingGit(
  fixture: Fixture,
  remote: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv }> {
  const bin = join(fixture.root, "moving-git-bin");
  const writer = join(fixture.root, "moving-writer");
  await mkdir(bin, { recursive: true });
  git(fixture.root, "clone", remote, writer);
  git(writer, "config", "user.name", "Remote User");
  git(writer, "config", "user.email", "remote@example.com");
  git(writer, "switch", "-c", "dev", "origin/main");
  const executable = join(bin, "git");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const countPath = process.env.FAKE_MOVING_COUNT;
const count = Number(fs.existsSync(countPath) ? fs.readFileSync(countPath, "utf8") : "0") + 1;
if (args[0] === "push" && args.some((arg) => arg.includes("refs/heads/dev")) && count <= Number(process.env.FAKE_MOVING_LIMIT ?? Infinity)) {
  const writer = process.env.FAKE_MOVING_WRITER;
  fs.writeFileSync(countPath, String(count));
  spawnSync(${JSON.stringify(realGitPath())}, ["fetch", "origin", "dev"], { cwd: writer });
  const synced = spawnSync(${JSON.stringify(realGitPath())}, ["merge", "--ff-only", "FETCH_HEAD"], { cwd: writer, stdio: "inherit" });
  if (synced.status !== 0) process.exit(synced.status || 1);
  fs.writeFileSync(writer + "/movement-" + count + ".txt", String(count) + "\\n");
  spawnSync(${JSON.stringify(realGitPath())}, ["add", "."], { cwd: writer });
  spawnSync(${JSON.stringify(realGitPath())}, ["commit", "-m", "movement " + count], { cwd: writer });
  const moved = spawnSync(${JSON.stringify(realGitPath())}, ["push", "origin", "dev"], { cwd: writer, stdio: "inherit" });
  if (moved.status !== 0) process.exit(moved.status || 1);
}
const result = spawnSync(${JSON.stringify(realGitPath())}, args, { cwd: process.cwd(), stdio: "inherit" });
process.exit(result.status == null ? 1 : result.status);
`,
  );
  await chmod(executable, 0o755);
  return {
    env: {
      ...baseEnv,
      PATH: [bin, baseEnv.PATH ?? process.env.PATH ?? ""].join(delimiter),
      FAKE_MOVING_WRITER: writer,
      FAKE_MOVING_COUNT: join(fixture.root, "moving-count"),
    },
  };
}

/**
 * A git whose every fetch is followed, before the caller can read anything,
 * by another tool's fetch of `main` in the same repository, as the Delly
 * worker's `fetchBranch` did on mac-w-dly-111 (BYT-380). That second fetch
 * rewrites FETCH_HEAD with main's tip.
 */
async function createConcurrentFetchGit(
  fixture: Fixture,
  baseEnv: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; log: string }> {
  const bin = join(fixture.root, "concurrent-fetch-git-bin");
  const log = join(fixture.root, "concurrent-fetch.log");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "git");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(realGitPath())}, args, { cwd: process.cwd(), stdio: "inherit" });
if (args[0] === "fetch" && result.status === 0) {
  const other = spawnSync(${JSON.stringify(realGitPath())}, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], { cwd: process.cwd(), stdio: "ignore" });
  fs.appendFileSync(process.env.FAKE_CONCURRENT_FETCH_LOG, args.join(" ") + " -> " + other.status + "\\n");
}
process.exit(result.status == null ? 1 : result.status);
`,
  );
  await chmod(executable, 0o755);
  return {
    log,
    env: {
      ...baseEnv,
      PATH: [bin, baseEnv.PATH ?? process.env.PATH ?? ""].join(delimiter),
      FAKE_CONCURRENT_FETCH_LOG: log,
    },
  };
}

function commitFile(
  worktree: string,
  name: string,
  contents: string,
  message: string,
): string {
  execFileSync(process.execPath, [
    "-e",
    `require('fs').writeFileSync(${JSON.stringify(
      join(worktree, name),
    )},${JSON.stringify(contents)})`,
  ]);
  git(worktree, "add", name);
  git(worktree, "commit", "-m", message);
  return git(worktree, "rev-parse", "HEAD");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function runCli(
  fixture: Fixture,
  cwd: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  const effectiveArgs =
    args[0] === "integrate" &&
    !args.includes("--rollout") &&
    extraEnv.PARALLEL_INTEGRATOR_TEST_REQUIRE_ROLLOUT !== "1"
      ? [...args, "--rollout", "none"]
      : args;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...effectiveArgs], {
      cwd,
      env: {
        ...process.env,
        PARALLEL_INTEGRATOR_HOME: fixture.runtime,
        PARALLEL_INTEGRATOR_AUDIT_HOME: fixture.auditHome,
        PARALLEL_INTEGRATOR_DOCTOR_HOME: fixture.auditHome,
        PARALLEL_INTEGRATOR_TEST_INCIDENT_FALLBACK: "1",
        CODEX_HOME: fixture.sourceCodexHome,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function runCliOkWithEnv(
  fixture: Fixture,
  cwd: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv,
): Promise<CliResult> {
  const result = await runCli(fixture, cwd, args, extraEnv);
  expect(result.code, result.stderr).toBe(0);
  return result;
}

async function createPermissionGit(
  fixture: Fixture,
  path: string,
  inaccessible: boolean,
  mode: "porcelain-deletion" | "sandbox-status-omission" = "porcelain-deletion",
): Promise<{ env: NodeJS.ProcessEnv; state: string }> {
  const bin = join(fixture.root, "fake-git-bin");
  const state = join(fixture.root, "fake-git-state");
  await mkdir(bin, { recursive: true });
  await writeFile(state, inaccessible ? "inaccessible\n" : "normal\n");
  const wrapper = join(bin, "git");
  await writeFile(
    wrapper,
    `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(realGitPath())}, args, { cwd: process.cwd(), encoding: null });
let stdout = result.stdout || Buffer.alloc(0);
let stderr = result.stderr || Buffer.alloc(0);
let code = result.status == null ? 1 : result.status;
const inaccessible = readFileSync(process.env.FAKE_GIT_STATE, "utf8").trim() === "inaccessible";
const target = process.env.FAKE_GIT_PATH;
const isStatus = args.includes("status") && args.includes("--porcelain=v1");
const isWorktreeRaw = args[0] === "diff" && args.includes("--raw") && !args.includes("--cached");
if (inaccessible && (isStatus || isWorktreeRaw)) {
  const blob = spawnSync(${JSON.stringify(realGitPath())}, ["rev-parse", "HEAD:" + target], { cwd: process.cwd(), encoding: "utf8" }).stdout.trim();
  const sandboxStatusOmission = process.env.FAKE_GIT_MODE === "sandbox-status-omission";
  if (!sandboxStatusOmission || isWorktreeRaw) {
    const injected = isStatus
      ? Buffer.from(" D " + target + "\\0")
      : Buffer.from(":100644 000000 " + blob + " 0000000000000000000000000000000000000000 D\\t" + target + "\\0");
    stdout = Buffer.concat([stdout, injected]);
  }
  if (!sandboxStatusOmission || isStatus) {
    stderr = Buffer.concat([stderr, Buffer.from(target + ": Operation not permitted\\n")]);
  }
  if (!sandboxStatusOmission) code = 1;
}
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exit(code);
`,
  );
  await chmod(wrapper, 0o755);
  return {
    state,
    env: {
      PATH: prependPath(bin),
      FAKE_GIT_STATE: state,
      FAKE_GIT_PATH: path,
      FAKE_GIT_MODE: mode,
    },
  };
}

async function createFakeSigningProgram(fixture: Fixture): Promise<string> {
  const signingProgram = join(fixture.root, "fake-gpg");
  await writeFile(
    signingProgram,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("[GNUPG:] SIG_CREATED D 1 10 00 0 0000000000000000000000000000000000000000\\n");
  process.stdout.write("-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n=ZmFr\\n-----END PGP SIGNATURE-----\\n");
});
`,
  );
  await chmod(signingProgram, 0o755);
  return signingProgram;
}

async function createFakeGh(
  fixture: Fixture,
): Promise<{ env: NodeJS.ProcessEnv; log: string }> {
  const bin = join(fixture.root, "fake-gh-bin");
  const log = join(fixture.root, "gh.log");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "gh");
  const state = join(fixture.root, "gh-state.json");
  await writeFile(state, "[]\n");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, args.join(" ") + "\\n");
const prs = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, "utf8"));
const value = (name) => args[args.indexOf(name) + 1];
if (args[0] === "auth" && args[1] === "status") process.exit(process.env.FAKE_GH_FAIL_AUTH ? 1 : 0);
if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify(prs.filter((pr) => pr.base === value("--base") && pr.head === value("--head"))) + "\\n");
} else if (args[0] === "pr" && args[1] === "create") {
  if (process.env.FAKE_GH_FAIL_CREATE) { process.stderr.write("create failed\\n"); process.exit(1); }
  const pr = { url: "https://github.example/pull/" + (17 + prs.length), body: value("--body"), base: value("--base"), head: value("--head") };
  prs.push(pr); fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(prs));
  if (process.env.FAKE_GH_CREATE_THEN_FAIL) { process.stderr.write("connection lost after create\\n"); process.exit(1); }
  process.stdout.write(pr.url + "\\n");
} else if (args[0] === "pr" && args[1] === "edit") process.exit(process.env.FAKE_GH_FAIL_EDIT ? 1 : 0);
else process.exit(2);
`,
  );
  await chmod(executable, 0o755);
  return {
    log,
    env: {
      PATH: prependPath(bin),
      FAKE_GH_LOG: log,
      FAKE_GH_STATE: state,
    },
  };
}

async function runCliOk(
  fixture: Fixture,
  cwd: string,
  args: string[],
): Promise<CliResult> {
  const result = await runCli(fixture, cwd, args);
  expect(result.code, result.stderr).toBe(0);
  return result;
}

async function sessions(fixture: Fixture): Promise<any[]> {
  const directory = join(fixture.runtime, "sessions");
  const names = await readdir(directory);
  const values = await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name) =>
        JSON.parse(await readFile(join(directory, name), "utf8")),
      ),
  );
  return values.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

async function makeRecoveryBundleSnapshotless(
  fixture: Fixture,
  worktree: string,
): Promise<void> {
  const directory = join(fixture.runtime, "sessions");
  const names = (await readdir(directory)).filter((name) =>
    name.endsWith(".json"),
  );
  for (const name of names) {
    const sessionPath = join(directory, name);
    const session = JSON.parse(await readFile(sessionPath, "utf8"));
    if (session.worktreePath !== worktree) continue;
    const manifestPath = join(session.recoveryBundle.path, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.snapshots = [];
    delete manifest.previousManifestHash;
    const snapshotRefs = git(
      fixture.repo,
      "for-each-ref",
      "--format=%(refname)",
      `refs/codex-handoff/recovery/${session.id}/${session.recoveryBundle.attemptId}`,
    )
      .split("\n")
      .filter((ref) => /\/(?:index|tree|validation|staging)-\d+$/.test(ref));
    for (const ref of snapshotRefs) git(fixture.repo, "update-ref", "-d", ref);
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(manifestPath, serialized);
    session.recoveryBundle.manifestHash = createHash("sha256")
      .update(serialized)
      .digest("hex");
    const integrationPath = session.integrationWorktreePath;
    if (integrationPath && (await exists(integrationPath))) {
      git(fixture.repo, "worktree", "remove", "--force", integrationPath);
    }
    await writeFile(sessionPath, `${JSON.stringify(session, null, 2)}\n`);
    return;
  }
  throw new Error(`Session not found for ${worktree}`);
}

async function updateConfig(
  fixture: Fixture,
  mutate: (config: any) => void,
): Promise<void> {
  const path = join(fixture.runtime, "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  mutate(config);
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function managedBlock(contents: string): string {
  const trimmed = contents.trim();
  return trimmed.startsWith("<!-- codex-handoff:managed:start -->")
    ? `${trimmed}\n`
    : `<!-- codex-handoff:managed:start -->\n${trimmed}\n<!-- codex-handoff:managed:end -->\n`;
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function visit(path: string, relative: string): Promise<void> {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name);
      const childRelative = join(relative, name);
      const info = await stat(child);
      if (info.isDirectory()) await visit(child, childRelative);
      else result[childRelative] = await readFile(child, "utf8");
    }
  }
  await visit(root, "");
  return result;
}

export {
  addWorktree,
  advanceRemote,
  cli,
  commitFile,
  configureSharedTargetPromotion,
  createFakeGh,
  createFakeSigningProgram,
  createFixture,
  createUncheckedFixture,
  createConcurrentFetchGit,
  createMovingGit,
  createPermissionGit,
  exists,
  git,
  makeRecoveryBundleSnapshotless,
  managedBlock,
  removeTemporaryRoots,
  replaceRemoteHistory,
  runCli,
  runCliOk,
  runCliOkWithEnv,
  sessions,
  snapshot,
  temporaryRoots,
  updateConfig,
};
