import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { run } from "../src/process.js";
import { writeNodeProgram } from "./fake-program.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sesh-executable-"));
  roots.push(root);
  return root;
}

const echoArguments =
  "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
// Characters cmd.exe treats specially, JSON as agent CLIs receive it, and
// backslashes next to quotes.
const awkward = [
  "plain",
  "two words",
  "",
  '{"mcpServers":{}}',
  "a&b|c<d>e^f(g)",
  "100% %PATH% !PATH!",
  'back\\"slash',
  "trailing\\",
  "semi;colon,comma=equals",
];

it("passes every argument unchanged to a program found by name on PATH", async () => {
  const root = await fixture();
  const bin = join(root, "bin");
  await mkdir(bin);
  // On Windows this is found as fake-cli.cmd, like an npm-installed CLI.
  await writeNodeProgram(join(bin, "fake-cli"), echoArguments);
  const result = await run("fake-cli", awkward, {
    cwd: root,
    env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) },
  });
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(awkward);
});

it("runs a script through the interpreter its #! line names", async () => {
  const root = await fixture();
  const script = join(root, "script.cjs");
  await writeFile(script, `#!/usr/bin/env node\n${echoArguments}`, {
    mode: 0o755,
  });
  const result = await run(script, awkward, { cwd: root });
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(awkward);
});

it.skipIf(process.platform !== "win32")(
  "refuses a line break for a .cmd program instead of truncating it (Windows only: .cmd programs exist only there)",
  async () => {
    const root = await fixture();
    const program = await writeNodeProgram(join(root, "fake"), echoArguments);
    await expect(
      run(program, ["first line\nsecond line"], { cwd: root }),
    ).rejects.toThrow("line break");
  },
);

it.skipIf(process.platform !== "win32")(
  "prefers an earlier PATH entry's script over a later .cmd and never searches the working directory (Windows only: PATHEXT lookup)",
  async () => {
    const root = await fixture();
    const first = join(root, "first");
    const later = join(root, "later");
    await mkdir(first);
    await mkdir(later);
    await writeFile(
      join(first, "tool"),
      `#!${process.execPath}\nprocess.stdout.write("first");\n`,
    );
    await writeFile(join(later, "tool.cmd"), "@echo later\r\n");
    await writeFile(join(root, "tool.cmd"), "@echo working-directory\r\n");
    const env = { ...process.env, PATH: [first, later].join(delimiter) };
    expect((await run("tool", [], { cwd: root, env })).stdout).toBe("first");
    await rm(join(first, "tool"));
    expect((await run("tool", [], { cwd: root, env })).stdout.trim()).toBe(
      "later",
    );
  },
);
