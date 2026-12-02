import { closeSync, openSync, readSync, statSync } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";

/**
 * How to start a program on this platform. On POSIX it is the command as
 * given. On Windows, Node's spawn finds only .com and .exe files and cannot
 * start .cmd/.bat files without a shell, so npm-installed CLIs (codex.cmd,
 * pnpm.cmd), scripts with a shebang and names without an extension need
 * the resolution below.
 */
export interface SpawnTarget {
  command: string;
  args: string[];
  /** The arguments are already quoted for cmd.exe. */
  windowsVerbatimArguments?: boolean;
}

/** PATH value from an environment, whatever the variable's case. */
export function pathValue(env: NodeJS.ProcessEnv): string {
  if (env.PATH !== undefined) return env.PATH;
  for (const [key, value] of Object.entries(env))
    if (key.toUpperCase() === "PATH" && value !== undefined) return value;
  return "";
}

/** Extensions Windows treats as programs, from PATHEXT. */
export function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const value =
    env.PATHEXT ??
    Object.entries(env).find(([key]) => key.toUpperCase() === "PATHEXT")?.[1];
  const list = (value || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter((extension) => extension.startsWith("."));
  return list.length > 0 ? list : [".COM", ".EXE", ".BAT", ".CMD"];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const hasPathSeparator = (command: string) =>
  command.includes("/") || command.includes("\\");

/**
 * The file Windows would run for `command`: an explicit path, or the first
 * PATH entry holding the name, either with a PATHEXT extension or as a
 * script whose #! line names its interpreter. Unlike CreateProcess, the
 * working directory is never searched for a bare name, so a repository
 * cannot substitute its own git or harness program.
 */
export function resolveWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  options: { bare?: boolean } = {},
): string | undefined {
  const bare = options.bare ?? true;
  const extensions = windowsExtensions(env);
  const runnable = (base: string): string | undefined => {
    const lower = base.toLowerCase();
    if (extensions.some((extension) => lower.endsWith(extension.toLowerCase())))
      return isFile(base) ? base : undefined;
    for (const extension of extensions)
      if (isFile(base + extension)) return base + extension;
    return bare && isFile(base) && readShebang(base) ? base : undefined;
  };
  if (isAbsolute(command) || hasPathSeparator(command))
    return runnable(resolve(cwd, command));
  // Lifecycle commands start Git hundreds of times; a PATH search costs
  // several file checks per entry, so reuse a result that still exists.
  const key = [command, pathValue(env), extensions.join(";"), bare].join("\0");
  const cached = resolved.get(key);
  if (cached && isFile(cached)) return cached;
  for (const entry of pathValue(env).split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!directory || !isAbsolute(directory)) continue;
    const found = runnable(join(directory, command));
    if (found) {
      resolved.set(key, found);
      return found;
    }
  }
  resolved.delete(key);
  return undefined;
}

const resolved = new Map<string, string>();

/**
 * Interpreter and arguments from a `#!` line, without an `env` hop. A
 * Windows interpreter path ending in .exe may contain spaces.
 */
export function readShebang(file: string): string[] | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, "r");
    const buffer = Buffer.alloc(256);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    const line = buffer.toString("utf8", 0, length).split(/\r?\n/)[0] ?? "";
    if (!line.startsWith("#!")) return undefined;
    const match = /^([A-Za-z]:[\\/].*?\.exe|\S+)(?:\s+(.*))?$/i.exec(
      line.slice(2).trim(),
    );
    if (!match) return undefined;
    const program = match[1]!;
    const argument = match[2]?.trim();
    if (programName(program) === "env") {
      const words = (argument ?? "")
        .split(/\s+/)
        .filter((word) => word && word !== "-S" && !word.includes("="));
      return words.length > 0 ? words : undefined;
    }
    return argument ? [program, argument] : [program];
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

const programName = (path: string) => basename(path.replace(/\\/g, "/"));

// cmd.exe metacharacters, escaped with ^. Based on https://qntm.org/cmd.
const cmdMeta = /([()\][%!^"`<>&|;, *?])/g;

function quoteForCmd(argument: string): string {
  if (/[\r\n\0]/.test(argument))
    throw new Error(
      "An argument contains a line break, which cmd.exe cannot pass to a .cmd or .bat program; configure the program's .exe or a Node.js script instead",
    );
  const quoted = argument
    // Backslashes before a quote double, and the quote is escaped.
    .replace(/(\\*)"/g, '$1$1\\"')
    // Trailing backslashes double before the closing quote.
    .replace(/(\\+)$/, "$1$1");
  return `"${quoted}"`.replace(cmdMeta, "^$1").replace(cmdMeta, "^$1");
}

/**
 * Resolve `command` for spawn without a shell. On Windows, a .cmd or .bat
 * program runs through cmd.exe with every argument quoted, and a script
 * with a shebang runs through its interpreter, found the same way.
 */
export function spawnTarget(
  command: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    platform?: NodeJS.Platform;
  } = {},
): SpawnTarget {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command, args: [...args] };
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  let file = resolveWindowsExecutable(command, env, cwd);
  if (!file) return { command, args: [...args] };
  let fileArgs = [...args];
  if (!/\.(com|exe|bat|cmd)$/i.test(file)) {
    const shebang = readShebang(file);
    if (!shebang) return { command: file, args: fileArgs };
    const [interpreter, ...interpreterArgs] = shebang;
    // A POSIX interpreter path such as /bin/sh or /usr/bin/env's node is
    // looked up by name on PATH, as Git for Windows does.
    const program =
      /^[A-Za-z]:[\\/].*\.(com|exe)$/i.test(interpreter!) &&
      isFile(interpreter!)
        ? interpreter!
        : resolveWindowsExecutable(programName(interpreter!), env, cwd);
    if (!program || !/\.(com|exe|bat|cmd)$/i.test(program))
      return {
        command: interpreter!,
        args: [...interpreterArgs, file, ...fileArgs],
      };
    fileArgs = [...interpreterArgs, file, ...fileArgs];
    file = program;
  }
  if (/\.(com|exe)$/i.test(file)) return { command: file, args: fileArgs };
  // Batch programs such as npm's CLI shims pass their arguments on with %*,
  // which cmd.exe parses a second time, so metacharacters escape twice.
  const line = [
    file.replace(cmdMeta, "^$1"),
    ...fileArgs.map((argument) => quoteForCmd(argument)),
  ].join(" ");
  return {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Whether `command` names a program on PATH. On Windows a name needs a
 * PATHEXT extension there, as the shell would require.
 */
export async function executableOnPath(
  command: string,
  path: string = pathValue(process.env),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const extensions = platform === "win32" ? windowsExtensions(env) : [""];
  for (const directory of path.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, command + extension);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isDirectory()) continue;
        return true;
      } catch {
        /* Try the next candidate. */
      }
    }
  }
  return false;
}
