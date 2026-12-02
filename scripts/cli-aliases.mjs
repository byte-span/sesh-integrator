// The seshx command and its compatibility aliases in a bin directory: a
// symlink to the CLI on Linux/macOS; on Windows a .cmd launcher (cmd and
// PowerShell) plus an extensionless sh launcher (Git Bash), both naming it.
import { readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const aliases = [
  "seshx",
  "sesh-integrator",
  "pintx",
  "parallel-integrator",
  "codex-handoff",
];
const marker = "sesh-integrator alias for ";

/** The files that make up one alias on this platform. */
export function aliasFiles(bin, name, platform = process.platform) {
  return platform === "win32"
    ? [join(bin, `${name}.cmd`), join(bin, name)]
    : [join(bin, name)];
}

function launchers(cli) {
  return [
    `@echo off\r\nrem ${marker}${cli}\r\nnode "${cli}" %*\r\n`,
    // Forward slashes keep sh from reading backslashes as escapes.
    `#!/bin/sh\n# ${marker}${cli}\nexec node "${cli.replace(/\\/g, "/")}" "$@"\n`,
  ];
}

/**
 * Point every alias at `cli`. Each file is replaced atomically, so an
 * interrupted run leaves every alias usable and a retry converges.
 */
export async function publishAliases(bin, cli, platform = process.platform) {
  for (const name of aliases) {
    const files = aliasFiles(bin, name, platform);
    const contents = platform === "win32" ? launchers(cli) : [undefined];
    for (const [index, file] of files.entries()) {
      const temporary = join(dirname(file), `.${basename(file)}.${process.pid}`);
      if (contents[index] === undefined) await symlink(cli, temporary);
      else await writeFile(temporary, contents[index], { mode: 0o755 });
      await rename(temporary, file);
    }
  }
}

/**
 * The CLI an alias runs, or undefined when it is missing or its files
 * disagree. Symlinks resolve to their physical target.
 */
export async function aliasTarget(bin, name, platform = process.platform) {
  try {
    if (platform !== "win32") return await realpath(join(bin, name));
    const targets = await Promise.all(
      aliasFiles(bin, name, platform).map(async (file) => {
        const line = (await readFile(file, "utf8"))
          .split(/\r?\n/)
          .find((text) => text.includes(marker));
        return line?.slice(line.indexOf(marker) + marker.length).trim();
      }),
    );
    const [cli, sh] = targets;
    return cli && sh === cli ? cli : undefined;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}
