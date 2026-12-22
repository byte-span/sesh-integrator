import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Lifecycle fixtures with no project toolchain still need a real check.
export async function registerFixtureCheck(runtime: string) {
  const file = join(runtime, "config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  config.repositories[0].sourceValidationCommands = [
    ["git", "fsck", "--connectivity-only"],
  ];
  await writeFile(file, JSON.stringify(config));
}
