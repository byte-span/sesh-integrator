import { fileURLToPath } from "node:url";

// Tests never read the machine's global or system Git configuration. A global
// commit.gpgSign without a reachable gpg failed fixture commits on a Mac, and
// elsewhere fixtures were signed with the operator's key. Fixtures set the
// identity and settings they need per repository; tests that exercise global
// configuration stub GIT_CONFIG_GLOBAL themselves. Child processes inherit it.
process.env.GIT_CONFIG_GLOBAL =
  process.platform === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Fixtures run thousands of Git commands, and on Windows each process and
// file costs several times more (BYT-401). Two settings change nothing the
// tests check: `git init` and `git clone` copy only info/exclude, not the
// sample hooks, and commits, merges and fetches skip starting a
// `git maintenance run --auto` child, which never has work in a tiny
// repository. A test's own GIT_CONFIG_COUNT entries replace these.
process.env.GIT_TEMPLATE_DIR = fileURLToPath(
  new URL("./fixtures/git-template", import.meta.url),
);
if (!process.env.GIT_CONFIG_COUNT) {
  process.env.GIT_CONFIG_COUNT = "2";
  process.env.GIT_CONFIG_KEY_0 = "maintenance.auto";
  process.env.GIT_CONFIG_VALUE_0 = "false";
  process.env.GIT_CONFIG_KEY_1 = "gc.auto";
  process.env.GIT_CONFIG_VALUE_1 = "0";
}
