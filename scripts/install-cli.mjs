#!/usr/bin/env node
// Install the seshx command from this checkout or package, on Linux, macOS
// and Windows. With --stable it first copies the build to a new release
// snapshot outside the checkout and points the aliases there. Same behavior
// as install-cli.sh, which needs a POSIX shell.
//
//   node scripts/install-cli.mjs [--stable]
//
// SESH_INTEGRATOR_BIN_DIR (default ~/.local/bin) and SESH_INTEGRATOR_RELEASE_DIR
// (default ~/.local/share/sesh-integrator/releases) choose the destinations.
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { aliasFiles, publishAliases } from "./cli-aliases.mjs";

const snapshotEntries = [
  "dist",
  "skill",
  "scripts",
  "systemd",
  "package.json",
  "harnesses.json",
  "GLOBAL_AGENTS_SNIPPET.md",
  "CLOUD_SANDBOX_SNIPPET.md",
];

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function node(cli, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const samePath = (a, b) =>
  process.platform === "win32"
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);

/**
 * Windows: make the default bin directory available in new terminals by
 * adding it to the user's PATH, keeping the existing entries and value type.
 */
function addToUserPath(directory) {
  const script = `
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$kind = if ($old) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
$parts = @($old -split ';' | Where-Object { $_ })
if ($parts -notcontains $env:SESH_INSTALL_BIN_DIR) {
  $key.SetValue('Path', (($parts + $env:SESH_INSTALL_BIN_DIR) -join ';'), $kind)
  # Tell open programs that the environment changed.
  [Environment]::SetEnvironmentVariable('SESH_INSTALL_PATH_REFRESH', $null, 'User')
}`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SESH_INSTALL_BIN_DIR: directory },
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
    },
  );
  return !result.error && result.status === 0;
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--stable"))
  fail("Usage: node scripts/install-cli.mjs [--stable]");
const stable = args[0] === "--stable";
const project = await realpath(fileURLToPath(new URL("../", import.meta.url)));
let cli = join(project, "dist", "cli.js");
const configuredBin =
  process.env.SESH_INTEGRATOR_BIN_DIR ||
  process.env.PARALLEL_INTEGRATOR_BIN_DIR ||
  process.env.CODEX_HANDOFF_BIN_DIR;
const bin = resolve(configuredBin || join(homedir(), ".local", "bin"));

try {
  if (!(await stat(cli)).isFile()) throw new Error("not a file");
} catch {
  fail(`Missing ${cli}; run pnpm build first.`);
}

// Check candidate compatibility before publishing any alias. npm removal can
// bypass this; every lifecycle command also checks persisted contracts.
node(cli, ["installation-check"]);
node(cli, ["installation-readiness"]);

let release;
try {
  if (stable) {
    // Each release is independent of Git worktrees and previous releases.
    // Pin its printed CLI path for the full lifetime of a development session.
    const configured =
      process.env.SESH_INTEGRATOR_RELEASE_DIR ||
      join(homedir(), ".local", "share", "sesh-integrator", "releases");
    await mkdir(configured, { recursive: true });
    const releases = await realpath(configured);
    const inside = relative(project, releases);
    if (
      !inside ||
      (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))
    )
      fail("Stable releases must be outside the source checkout.");
    release = await mkdtemp(join(releases, "release."));
    for (const entry of snapshotEntries)
      await cp(join(project, entry), join(release, entry), {
        recursive: true,
      });
    cli = join(release, "dist", "cli.js");
  }
  await mkdir(bin, { recursive: true });
  if (process.platform !== "win32") await chmod(cli, 0o755);
  // Publish each alias only after the complete snapshot exists.
  await publishAliases(bin, await realpath(cli));
} catch (error) {
  if (release)
    process.stderr.write(
      `Installation incomplete; preserved release snapshot: ${release}\n`,
    );
  fail(error instanceof Error ? error.message : String(error));
}

process.stdout.write(
  `Installed seshx at ${aliasFiles(bin, "seshx")[0]}\nRun seshx setup to select and install harness integrations.\n`,
);
if (stable) process.stdout.write(`Pinned coordinator: ${cli}\n`);

const onPath = (process.env.PATH ?? "")
  .split(delimiter)
  .some((entry) => entry && samePath(entry, bin));
if (!onPath) {
  if (process.platform === "win32" && !configuredBin && addToUserPath(bin))
    process.stdout.write(
      `Added ${bin} to your user PATH. Open a new terminal to run seshx by name.\n`,
    );
  else
    process.stdout.write(
      `${bin} is not on PATH. Add it to PATH to run seshx by name.\n`,
    );
}
