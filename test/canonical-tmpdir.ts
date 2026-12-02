import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// macOS's temp folder (/var/folders/...) is a symlink to /private/var/...
// Git and process.cwd() resolve symlinks, so the CLI records canonical paths.
// Build every fixture under the canonical temp root so expected paths, mocked
// locations and hand-written configuration match what the CLI records. Child
// processes inherit it. os.tmpdir() reads TMPDIR only on POSIX.
if (process.platform !== "win32") process.env.TMPDIR = realpathSync(tmpdir());
