import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// macOS's temp folder (/var/folders/...) is a symlink to /private/var/...
// Git and process.cwd() resolve symlinks, so the CLI records canonical paths.
// Build every fixture under the canonical temp root so expected paths, mocked
// locations and hand-written configuration match what the CLI records. Child
// processes inherit it. os.tmpdir() reads TMPDIR only on POSIX. On Windows
// it reads TEMP, often an 8.3 short path such as C:\Users\RUNNER~1\...,
// while Git and process.cwd() report the long one.
if (process.platform === "win32")
  process.env.TEMP = process.env.TMP = realpathSync.native(tmpdir());
else process.env.TMPDIR = realpathSync(tmpdir());
