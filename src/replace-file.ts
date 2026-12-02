import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Atomically replace `path` with the finished file `temporary`. Windows
 * refuses to replace a file while another process has it open, such as a
 * status or dashboard read or an antivirus scan, with EPERM, EACCES or EBUSY.
 * Those holds last milliseconds, so retry there for about 2.5 seconds before
 * reporting the error. Other platforms replace open files.
 */
export async function replaceFile(
  temporary: string,
  path: string,
): Promise<void> {
  for (let wait = 10; ; wait *= 2) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES", "EBUSY"].includes(code) ||
        wait > 1280
      )
        throw error;
      await delay(wait);
    }
  }
}
