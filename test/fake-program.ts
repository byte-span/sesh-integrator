import {
  execFileSync,
  type ExecFileSyncOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { spawnTarget } from "../src/executable.js";

/**
 * Write a fake command-line program at `path` that runs Node.js `source`.
 * POSIX gets an executable script. Windows has no executable bit, so it also
 * gets `path.cmd`, a launcher like the ones npm installs for CLIs there.
 * Configure or invoke `path` itself; a bare name finds either form on PATH.
 */
export async function writeNodeProgram(
  path: string,
  source: string,
): Promise<string> {
  await writeFile(path, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  if (process.platform === "win32")
    await writeFile(
      `${path}.cmd`,
      `@"${process.execPath}" "%~dp0${basename(path)}" %*\r\n`,
    );
  return path;
}

/** A fake program that prints `stdout` and exits with `code`. */
export function writeExitProgram(
  path: string,
  code: number,
  stdout = "",
): Promise<string> {
  return writeNodeProgram(
    path,
    `process.stdout.write(${JSON.stringify(stdout)});process.exitCode=${code};\n`,
  );
}

/** PATH holding `directories` first, then the current PATH. */
export function prependPath(...directories: string[]): string {
  return [...directories, process.env.PATH ?? ""].join(delimiter);
}

/**
 * POSIX permission bits of `path`, or `expected` itself on Windows, which
 * has no such bits (Node reports 0o666 or 0o444 there), so assertions on
 * them hold only on POSIX.
 */
export async function posixMode(
  path: string,
  expected: number,
): Promise<number> {
  if (process.platform === "win32") return expected;
  const { stat } = await import("node:fs/promises");
  return (await stat(path)).mode & 0o777;
}

/** Absolute path of the Git program on PATH, for fakes that wrap it. */
export function realGitPath(): string {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Git is required on PATH for this test");
}

/**
 * CLI installers to exercise: the Node installer on every platform, and the
 * POSIX shell installer everywhere but Windows.
 */
export const cliInstallers =
  process.platform === "win32"
    ? ["install-cli.mjs"]
    : ["install-cli.sh", "install-cli.mjs"];

/** Run an installer script with its interpreter. */
export function runInstaller(
  script: string,
  args: string[],
  options: ExecFileSyncOptions = {},
): string {
  return String(
    execFileSync(
      script.endsWith(".mjs") ? process.execPath : "sh",
      [script, ...args],
      { encoding: "utf8", windowsHide: true, ...options },
    ),
  );
}

/** Run a program the way a shell finds it, such as a .cmd launcher. */
export function runProgram(
  command: string,
  args: string[],
  options: ExecFileSyncOptions = {},
): string {
  const target = spawnTarget(command, args, {
    ...(options.env ? { env: options.env } : {}),
  });
  return String(
    execFileSync(target.command, target.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: target.windowsVerbatimArguments === true,
      ...options,
    }),
  );
}

/**
 * A child's stdout and stderr, followed by why it did not finish when it
 * could not: a spawn error such as `spawnSync node ETIMEDOUT` or the signal
 * that stopped it. Without this, a timed-out CLI reads as exit status null.
 */
export function spawnOutput(result: SpawnSyncReturns<string>): string {
  const problems = [
    ...(result.error ? [`spawn error: ${result.error.message}`] : []),
    ...(result.signal ? [`stopped by ${result.signal}`] : []),
  ];
  return `${result.stdout ?? ""}${result.stderr ?? ""}${problems.length ? `\n[${problems.join("; ")}]` : ""}`;
}

/** `text` as a literal in a regular expression, such as a Windows path. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
