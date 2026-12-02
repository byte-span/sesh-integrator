// Tests never read the machine's global or system Git configuration. A global
// commit.gpgSign without a reachable gpg failed fixture commits on a Mac, and
// elsewhere fixtures were signed with the operator's key. Fixtures set the
// identity and settings they need per repository; tests that exercise global
// configuration stub GIT_CONFIG_GLOBAL themselves. Child processes inherit it.
process.env.GIT_CONFIG_GLOBAL =
  process.platform === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
