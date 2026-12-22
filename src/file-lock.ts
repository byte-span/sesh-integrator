import { randomUUID } from "node:crypto";
import { lstat, open, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

export interface FileLock {
  path: string;
  token: string;
  dev: number;
  ino: number;
}

function code(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? String(error.code)
    : undefined;
}

// On Windows an unlink in progress can briefly deny creation of the next
// owner's file. Always retry with exclusive creation and surface persistent
// permission errors instead of reporting them as a held lock.
async function openExclusive(path: string) {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await open(path, "wx", 0o600);
    } catch (error) {
      if (process.platform !== "win32" || code(error) !== "EPERM" || wait > 80)
        throw error;
      await delay(wait);
    }
  }
}

/** Use the legacy directory pathname: mkdir and open(wx) exclude each other. */
export async function tryFileLock(
  path: string,
  metadata: Record<string, unknown> = {},
): Promise<FileLock | undefined> {
  let file;
  try {
    file = await openExclusive(path);
  } catch (error) {
    if (code(error) === "EEXIST" || code(error) === "EISDIR") return;
    throw error;
  }
  return withCleanup(
    async () => {
      const identity = await file.stat();
      const handle = {
        path,
        token: randomUUID(),
        dev: identity.dev,
        ino: identity.ino,
      };
      try {
        await file.writeFile(
          JSON.stringify({
            ...metadata,
            pid: process.pid,
            hostname: hostname(),
            startedAt: new Date().toISOString(),
            token: handle.token,
          }) + "\n",
        );
      } catch (error) {
        // A partial record remains locked rather than admitting a second owner.
        throw new Error(
          `Could not initialize lock ${path}; preserve it for inspection: ${message(error)}`,
          { cause: error },
        );
      }
      return handle;
    },
    () => file.close(),
  );
}

export async function releaseFileLock(handle: FileLock): Promise<void> {
  const identity = await lstat(handle.path);
  if (
    !identity.isFile() ||
    identity.dev !== handle.dev ||
    identity.ino !== handle.ino
  ) {
    throw new Error(`Refusing to release replaced lock: ${handle.path}`);
  }
  const owner = JSON.parse(await readFile(handle.path, "utf8")) as {
    token?: unknown;
  };
  if (owner.token !== handle.token)
    throw new Error(`Refusing to release lock no longer owned: ${handle.path}`);
  // Never use recursive rm here: an unexpected directory must remain untouched.
  await unlink(handle.path);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class LockCleanupError extends Error {
  constructor(error: unknown) {
    super(`Lock cleanup failed: ${message(error)}`, { cause: error });
    this.name = "LockCleanupError";
  }
}

/** A failed release must not replace the error from the protected operation. */
export async function withCleanup<T>(
  action: () => Promise<T>,
  cleanup: () => Promise<void>,
  label = "Lock cleanup",
): Promise<T> {
  let value: T;
  try {
    value = await action();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${message(error)}\n${label} also failed: ${message(cleanupError)}`,
        { cause: error },
      );
    }
    throw error;
  }
  try {
    await cleanup();
  } catch (error) {
    if (label === "Lock cleanup") throw new LockCleanupError(error);
    throw new Error(`${label} failed: ${message(error)}`, { cause: error });
  }
  return value;
}
