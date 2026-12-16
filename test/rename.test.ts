// @slow-test (see docs/development.md, "Test tiers")
import { harnessHomeEnv } from "./harness-env.js";
import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveRuntimeRoot } from "../src/runtime.js";
import { aliasTarget } from "../scripts/cli-aliases.mjs";
import { cliInstallers, runInstaller, runProgram } from "./fake-program.js";

it.each(cliInstallers)(
  "installs seshx and both compatibility commands against the same CLI (%s)",
  async (installer) => {
    const root = await mkdtemp(join(tmpdir(), "seshx-install-"));
    try {
      const project = join(root, "project");
      const scripts = join(project, "scripts");
      const bin = join(root, "bin");
      await mkdir(scripts, { recursive: true });
      await cp(join(process.cwd(), "dist"), join(project, "dist"), {
        recursive: true,
      });
      await cp(
        join(process.cwd(), "harnesses.json"),
        join(project, "harnesses.json"),
      );
      await cp(
        join(process.cwd(), "package.json"),
        join(project, "package.json"),
      );
      for (const script of [installer, "cli-aliases.mjs"])
        await cp(join(process.cwd(), "scripts", script), join(scripts, script));
      // Keep this installer test isolated from host hooks, guidance, and systemd.
      await writeFile(
        join(scripts, "install-machine-safeguards.sh"),
        "#!/bin/sh\nexit 0\n",
        { mode: 0o755 },
      );
      const env = { ...process.env, PARALLEL_INTEGRATOR_BIN_DIR: bin };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(runInstaller(join(scripts, installer), [], { env })).toContain(
          "Installed seshx",
        );
      }
      const manifest = JSON.parse(
        await readFile(join(project, "package.json"), "utf8"),
      );
      for (const name of [
        "seshx",
        "sesh-integrator",
        "pintx",
        "parallel-integrator",
        "codex-handoff",
      ]) {
        expect(manifest.bin[name]).toBe("dist/cli.js");
        expect(await aliasTarget(bin, name)).toBe(
          await realpath(join(project, "dist/cli.js")),
        );
        const help = runProgram(join(bin, name), ["--help"]);
        expect(help).toContain("seshx - one-shot Git integration");
        expect(help).toContain("seshx begin");
        expect(help).toContain(
          "Compatibility commands: sesh-integrator, pintx, parallel-integrator, codex-handoff",
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("keeps existing sessions and locks in the original runtime after the rename", async () => {
  const home = await mkdtemp(join(tmpdir(), "sesh-integrator-rename-"));
  try {
    expect(resolveRuntimeRoot({}, home)).toBe(join(home, ".sesh-integrator"));
    await mkdir(join(home, ".parallel-integrator"));
    expect(resolveRuntimeRoot({}, home)).toBe(
      join(home, ".parallel-integrator"),
    );
    expect(
      resolveRuntimeRoot(
        { SESH_INTEGRATOR_HOME: "/new", PARALLEL_INTEGRATOR_HOME: "/old" },
        home,
      ),
    ).toBe("/new");
    await mkdir(join(home, ".codex-handoff"));
    expect(resolveRuntimeRoot({}, home)).toBe(join(home, ".codex-handoff"));
    await mkdir(join(home, ".sesh-integrator"));
    expect(resolveRuntimeRoot({}, home)).toBe(join(home, ".codex-handoff"));
    expect(resolveRuntimeRoot({ CODEX_HANDOFF_HOME: "/legacy" }, home)).toBe(
      "/legacy",
    );
    expect(
      resolveRuntimeRoot(
        {
          CODEX_HANDOFF_HOME: "/legacy",
          PARALLEL_INTEGRATOR_HOME: "/explicit",
        },
        home,
      ),
    ).toBe("/explicit");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each(cliInstallers)(
  "keeps a pinned coordinator working after source rebuilds and later installs (%s)",
  async (installer) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "seshx-stable-")));
    try {
      const project = join(root, "project");
      const bin = join(root, "bin");
      // Exercise macOS-style logical/physical path differences on every platform.
      const physicalProject = join(root, "physical-project");
      await mkdir(physicalProject);
      await symlink(
        physicalProject,
        project,
        process.platform === "win32" ? "junction" : "dir",
      );
      for (const entry of [
        "dist",
        "scripts",
        "skill",
        "systemd",
        "package.json",
        "harnesses.json",
        "GLOBAL_AGENTS_SNIPPET.md",
        "CLOUD_SANDBOX_SNIPPET.md",
      ]) {
        await cp(join(process.cwd(), entry), join(project, entry), {
          recursive: true,
        });
      }
      const env = {
        ...process.env,
        SESH_INTEGRATOR_BIN_DIR: bin,
        SESH_INTEGRATOR_RELEASE_DIR: join(root, "releases"),
      };
      const script = join(project, "scripts", installer);
      const install = () => runInstaller(script, ["--stable"], { env });
      expect(() =>
        runInstaller(script, ["--stable"], {
          env: {
            ...env,
            SESH_INTEGRATOR_RELEASE_DIR: join(project, "releases"),
          },
          stdio: "pipe",
        }),
      ).toThrow();
      expect(install()).toContain("Pinned coordinator:");
      const pinned = (await aliasTarget(bin, "seshx"))!;
      expect(pinned.startsWith(join(root, "releases"))).toBe(true);
      expect(install()).toContain("Pinned coordinator:");
      expect(await aliasTarget(bin, "seshx")).not.toBe(pinned);
      const snapshot = join(pinned, "../..");
      // Machine safeguards (Git hooks, systemd) are POSIX shell tooling.
      if (process.platform !== "win32") {
        // Install snapshot hooks into a separate repository, without systemd.
        const repo = join(root, "repo");
        execFileSync("git", ["init", "--quiet", repo]);
        await writeFile(join(bin, "uname"), "#!/bin/sh\necho Darwin\n", {
          mode: 0o755,
        });
        execFileSync(
          "sh",
          [
            join(snapshot, "scripts/install-machine-safeguards.sh"),
            "--repo",
            repo,
          ],
          {
            env: harnessHomeEnv(join(root, "home"), {
              SESH_INTEGRATOR_BIN_DIR: bin,
              SESH_INTEGRATOR_RELEASE_DIR: join(root, "releases"),
              PATH: `${bin}:${process.env.PATH}`,
            }),
          },
        );
        expect(await realpath(join(repo, ".git/hooks/post-merge"))).toBe(
          join(snapshot, "scripts/self-hosting-post-merge"),
        );
      }
      // Simulate a broken candidate build and missing candidate resources.
      await writeFile(
        join(project, "dist/cli.js"),
        "throw new Error('broken');",
      );
      await rm(join(project, "harnesses.json"));
      const setupEnv = harnessHomeEnv(join(root, "home"), {
        SESH_INTEGRATOR_BIN_DIR: bin,
        SESH_INTEGRATOR_RELEASE_DIR: join(root, "releases"),
        SESH_INTEGRATOR_HOME: join(root, "runtime"),
      });
      // The pinned path itself, and the installed seshx command.
      const commands = [
        (args: string[], env?: NodeJS.ProcessEnv) =>
          execFileSync(process.execPath, [pinned, ...args], {
            encoding: "utf8",
            ...(env ? { env } : {}),
          }),
        (args: string[], env?: NodeJS.ProcessEnv) =>
          runProgram(join(bin, "seshx"), args, env ? { env } : {}),
      ];
      for (const seshx of commands) {
        expect(seshx(["--help"])).toContain("seshx - one-shot Git integration");
        expect(
          seshx(["setup", "--harness", "codex", "--yes"], setupEnv),
        ).toContain("codex");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
