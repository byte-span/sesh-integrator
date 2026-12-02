import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { replaceFile } from "../src/replace-file.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

it("replaces a file another reader holds open for a moment", async () => {
  const root = await mkdtemp(join(tmpdir(), "sesh-replace-"));
  roots.push(root);
  const path = join(root, "session.json");
  const temporary = `${path}.tmp`;
  await writeFile(path, "old\n");
  await writeFile(temporary, "new\n");
  // Windows refuses to replace an open file (EPERM) until the reader closes.
  const reader = await open(path, "r");
  const closing = new Promise<void>((resolve) =>
    setTimeout(() => void reader.close().then(resolve), 100),
  );
  await replaceFile(temporary, path);
  await closing;
  expect(await readFile(path, "utf8")).toBe("new\n");
});
