import { spawn } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";

/** One process from a process-table snapshot. */
export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** POSIX process group; absent on Windows. */
  pgid?: number;
  name: string;
  /** Cumulative user + system CPU time. */
  cpuSeconds: number;
  /** Full command line when the platform reports it. */
  commandLine?: string;
}

/**
 * Add command lines to the given entries where the snapshot lacked them
 * (Linux /proc). Entries that exited meanwhile keep their name only.
 */
export async function withCommandLines(
  entries: ProcessEntry[],
): Promise<ProcessEntry[]> {
  if (process.platform !== "linux") return entries;
  return await Promise.all(
    entries.map(async (entry) => {
      if (entry.commandLine !== undefined) return entry;
      try {
        const raw = await readFile(`/proc/${entry.pid}/cmdline`, "utf8");
        const argv = raw.split("\0").filter(Boolean);
        if (argv.length === 0) return entry;
        // /proc's name can be a thread name such as Node's "MainThread".
        const name = argv[0]!.split("/").pop() || entry.name;
        return { ...entry, name, commandLine: argv.join(" ") };
      } catch {
        return entry;
      }
    }),
  );
}

/**
 * Read the machine's process table without stopping or signalling anything.
 * Linux reads /proc, macOS (and Linux without /proc) runs `ps`, Windows asks
 * CIM through PowerShell with no window. Used only to report liveness.
 */
export async function processSnapshot(): Promise<ProcessEntry[]> {
  if (process.platform === "win32") return await windowsSnapshot();
  if (process.platform === "linux") {
    try {
      return await procSnapshot();
    } catch {
      // Fall back to ps when /proc is unavailable.
    }
  }
  return await psSnapshot();
}

/**
 * BYT-249: each readable process's working directory, on Linux (/proc); empty
 * elsewhere. Processes of other users that can't be read are left out.
 */
export async function processWorkingDirectories(): Promise<
  Map<number, string>
> {
  const found = new Map<number, string>();
  if (process.platform !== "linux") return found;
  const names = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  await Promise.all(
    names.map(async (name) => {
      try {
        found.set(Number(name), await readlink(`/proc/${name}/cwd`));
      } catch {
        // Exited meanwhile, or not readable by this user.
      }
    }),
  );
  return found;
}

/**
 * The processes belonging to a command started as `rootPid`: its descendants,
 * plus (on POSIX, where commands run as their own process group) members of
 * its group that were reparented after their parent exited.
 */
export function processTree(
  rootPid: number,
  snapshot: ProcessEntry[],
): ProcessEntry[] {
  const children = new Map<number, ProcessEntry[]>();
  for (const entry of snapshot) {
    const list = children.get(entry.ppid) ?? [];
    list.push(entry);
    children.set(entry.ppid, list);
  }
  const found = new Map<number, ProcessEntry>();
  const queue = snapshot.filter(
    (entry) => entry.pid === rootPid || entry.pgid === rootPid,
  );
  while (queue.length > 0) {
    const entry = queue.shift()!;
    if (found.has(entry.pid)) continue;
    found.set(entry.pid, entry);
    for (const child of children.get(entry.pid) ?? []) queue.push(child);
  }
  return [...found.values()].sort((left, right) => left.pid - right.pid);
}

const LINUX_CLOCK_TICKS = 100;

async function procSnapshot(): Promise<ProcessEntry[]> {
  const names = await readdir("/proc");
  const entries = await Promise.all(
    names
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        try {
          return parseProcStat(await readFile(`/proc/${name}/stat`, "utf8"));
        } catch {
          // The process exited between listing and reading.
          return undefined;
        }
      }),
  );
  return entries.filter((entry): entry is ProcessEntry => entry !== undefined);
}

/** Parse one /proc/<pid>/stat line. Exported for tests. */
export function parseProcStat(line: string): ProcessEntry | undefined {
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const pid = Number(line.slice(0, open).trim());
  const name = line.slice(open + 1, close);
  // Fields after the name start at field 3 (state).
  const fields = line
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (![pid, ppid, pgid, utime, stime].every(Number.isFinite)) return undefined;
  // A zombie has exited; it is not doing work.
  if (fields[0] === "Z") return undefined;
  return {
    pid,
    ppid,
    pgid,
    name,
    cpuSeconds: (utime + stime) / LINUX_CLOCK_TICKS,
  };
}

async function psSnapshot(): Promise<ProcessEntry[]> {
  const output = await capture("ps", [
    "-A",
    "-o",
    "pid=,ppid=,pgid=,time=,stat=,args=",
  ]);
  return output
    .split(/\r?\n/)
    .map(parsePsLine)
    .filter((entry): entry is ProcessEntry => entry !== undefined);
}

/** Parse one `ps -o pid=,ppid=,pgid=,time=,stat=,args=` line. Exported for tests. */
export function parsePsLine(line: string): ProcessEntry | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*?)\s*$/.exec(
    line,
  );
  if (!match) return undefined;
  if (match[5]!.startsWith("Z")) return undefined;
  const cpuSeconds = parseCpuTime(match[4]!);
  if (cpuSeconds === undefined) return undefined;
  const commandLine = match[6]!;
  const program = commandLine.split(" ")[0]!;
  return {
    pid: Number(match[1]),
    ppid: Number(match[2]),
    pgid: Number(match[3]),
    name: program.split("/").pop() || program,
    cpuSeconds,
    commandLine,
  };
}

/** `[[dd-]hh:]mm:ss[.ss]` as printed by ps. */
export function parseCpuTime(value: string): number | undefined {
  const [days, clock] = value.includes("-")
    ? [Number(value.split("-")[0]), value.split("-")[1]!]
    : [0, value];
  const parts = clock.split(":").map(Number);
  if (!Number.isFinite(days) || parts.some((part) => !Number.isFinite(part)))
    return undefined;
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return days * 86_400 + seconds;
}

async function windowsSnapshot(): Promise<ProcessEntry[]> {
  const script =
    "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.KernelModeTime)`t$($_.UserModeTime)`t$($_.Name)`t$(($_.CommandLine -replace '[\\t\\r\\n]', ' '))\" }";
  const output = await capture("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
  return output
    .split(/\r?\n/)
    .map(parseWindowsLine)
    .filter((entry): entry is ProcessEntry => entry !== undefined);
}

/** Parse one tab-separated Win32_Process line. Exported for tests. */
export function parseWindowsLine(line: string): ProcessEntry | undefined {
  const [pid, ppid, kernel, user, name, commandLine] = line
    .replace(/\r$/, "")
    .split("\t");
  const values = [pid, ppid, kernel, user].map((value) =>
    value === undefined || value.trim() === "" ? NaN : Number(value),
  );
  if (!name || values.some((value) => !Number.isFinite(value)))
    return undefined;
  return {
    pid: values[0]!,
    ppid: values[1]!,
    name,
    // CIM reports CPU time in 100-nanosecond units.
    cpuSeconds: (values[2]! + values[3]!) / 1e7,
    ...(commandLine?.trim() ? { commandLine: commandLine.trim() } : {}),
  };
}

function capture(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let output = "";
    const timer = setTimeout(() => child.kill(), 20_000);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`${command} exited with ${code}`));
    });
  });
}
