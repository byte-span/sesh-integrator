// @slow-test (see docs/development.md, "Test tiers")
// Pull-request promotion: target pushes, session-branch PRs and PR reuse.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { promoteByPullRequest } from "../src/pull-request.js";
import {
  addWorktree,
  commitFile,
  createFakeGh,
  createFixture,
  git,
  removeTemporaryRoots,
  runCli,
  runCliOkWithEnv,
  sessions,
  updateConfig,
} from "./handoff-fixture.js";
import { testParts } from "./test-parts.js";

const it = testParts(2);

afterEach(removeTemporaryRoots);

describe.sequential("sesh-integrator repository workflow", () => {
  it("pushes the target and opens a configured promotion pull request", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "push", "origin", "main");
    await updateConfig(fixture, (config) => {
      config.defaultTargetBranch = "dev";
      config.defaultPromotion = {
        reviewers: ["reviewer-one", "reviewer-two"],
        assignees: ["assignee-one"],
      };
      config.repositories[0].promotion = {
        type: "pull-request",
        productionBranch: "main",
      };
    });
    const fake = await createFakeGh(fixture);

    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "remote promotion"],
      fake.env,
    );
    commitFile(fixture.repo, "remote.txt", "remote\n", "remote promotion");
    const result = await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "remote promotion complete"],
      fake.env,
    );

    expect(result.stdout).toContain("Completion summary:");
    expect(result.stdout).toContain("Source commit:");
    expect(result.stdout).toContain("Staging integration commit:");
    expect(result.stdout).toContain("Target promotion: dev at");
    expect(result.stdout).toContain(
      "Pull request: https://github.example/pull/17",
    );
    expect(result.stdout).toContain(
      "Manual follow-up: Review and merge https://github.example/pull/17.",
    );
    expect(git(remote, "rev-parse", "refs/heads/dev")).toBe(
      git(fixture.repo, "rev-parse", "dev"),
    );
    const calls = await readFile(fake.log, "utf8");
    expect(calls).toContain("pr list --state open --base main --head dev");
    expect(calls).toContain("--reviewer reviewer-one,reviewer-two");
    expect(calls).toContain("--assignee assignee-one");
    const completed = (await sessions(fixture))[0]!;
    expect(completed.pullRequestUrl).toBe("https://github.example/pull/17");
    expect(completed.remotePromotedAt).toBeTruthy();
  });

  it("opens independent pull requests for concurrent session branches and reuses only the same session PR", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "push", "origin", "main");
    git(fixture.repo, "branch", "dev", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
      config.repositories[0].promotion = {
        type: "pull-request",
        mode: "session-branch",
        productionBranch: "main",
        reviewers: ["reviewer-one"],
        assignees: ["assignee-one"],
      };
    });
    const fake = await createFakeGh(fixture);
    const first = await addWorktree(fixture, "session-one");
    const second = await addWorktree(fixture, "session-two");

    await runCliOkWithEnv(
      fixture,
      first,
      ["begin", "--summary", "one"],
      fake.env,
    );
    commitFile(first, "one.txt", "one\n", "session one");
    await runCliOkWithEnv(
      fixture,
      first,
      ["integrate", "--summary", "one complete"],
      fake.env,
    );
    await runCliOkWithEnv(
      fixture,
      second,
      ["begin", "--summary", "two"],
      fake.env,
    );
    commitFile(second, "two.txt", "two\n", "session two");
    await runCliOkWithEnv(
      fixture,
      second,
      ["integrate", "--summary", "two complete"],
      fake.env,
    );

    const completed = await sessions(fixture);
    expect(completed.map((session) => session.pullRequestUrl)).toEqual([
      "https://github.example/pull/17",
      "https://github.example/pull/18",
    ]);
    expect(git(remote, "rev-parse", "refs/heads/session-one")).toBe(
      completed[0].readyCommit,
    );
    expect(git(remote, "rev-parse", "refs/heads/session-two")).toBe(
      completed[1].readyCommit,
    );
    const callsBeforeRetry = await readFile(fake.log, "utf8");
    expect(callsBeforeRetry).toContain(
      "pr list --state open --base main --head session-one",
    );
    expect(callsBeforeRetry).toContain(
      "pr list --state open --base main --head session-two",
    );
    expect(callsBeforeRetry.match(/pr create/g)).toHaveLength(2);
    expect(callsBeforeRetry).toContain("--reviewer reviewer-one");
    expect(callsBeforeRetry).toContain("--assignee assignee-one");
  });

  it("detects and reuses an existing same-session PR on resume", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "push", "origin", "main");
    git(fixture.repo, "branch", "dev", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
      config.repositories[0].promotion = {
        type: "pull-request",
        mode: "session-branch",
        productionBranch: "main",
        reviewers: ["reviewer-one"],
      };
    });
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "retry"],
      fake.env,
    );
    commitFile(fixture.repo, "retry.txt", "retry\n", "retry source");
    const failed = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "retry complete"],
      {
        ...fake.env,
        FAKE_GH_CREATE_THEN_FAIL: "1",
      },
    );
    expect(failed.code).toBe(1);
    await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);
    const calls = await readFile(fake.log, "utf8");
    expect(calls.match(/pr create/g)).toHaveLength(1);
    expect(calls).toContain(
      "pr edit https://github.example/pull/17 --add-reviewer reviewer-one",
    );
    expect((await sessions(fixture))[0].pullRequestUrl).toBe(
      "https://github.example/pull/17",
    );
  });

  it("preserves session PR promotion failures for resume", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "push", "origin", "main");
    git(fixture.repo, "branch", "dev", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
      config.repositories[0].promotion = {
        type: "pull-request",
        mode: "session-branch",
        productionBranch: "main",
      };
    });
    const fake = await createFakeGh(fixture);
    await runCliOkWithEnv(
      fixture,
      fixture.repo,
      ["begin", "--summary", "failure"],
      fake.env,
    );
    commitFile(fixture.repo, "failure.txt", "failure\n", "failure source");
    const failed = await runCli(
      fixture,
      fixture.repo,
      ["integrate", "--summary", "failure complete"],
      {
        ...fake.env,
        FAKE_GH_FAIL_CREATE: "1",
      },
    );
    expect(failed.code).toBe(1);
    const pending = (await sessions(fixture))[0]!;
    expect(pending.status).toBe("needs_review");
    expect(pending.recoveryPhase).toBe("pull_request");
    expect(pending.latestError).toContain(
      "Could not create promotion pull request",
    );
    await runCliOkWithEnv(fixture, fixture.repo, ["resume"], fake.env);
    expect((await sessions(fixture))[0].pullRequestUrl).toBe(
      "https://github.example/pull/17",
    );
  });

  it("rejects invalid pull-request promotion modes and branch names", async () => {
    const fixture = await createFixture();
    await updateConfig(fixture, (config) => {
      config.repositories[0].promotion = {
        type: "pull-request",
        mode: "per-task",
        productionBranch: "bad..branch",
      };
    });
    const result = await runCli(fixture, fixture.repo, ["status"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Invalid validation configuration");
  });

  it("treats an already-contained pull-request head as satisfied", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    const head = git(fixture.repo, "rev-parse", "main");
    git(fixture.repo, "push", "origin", "main");
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
      config.repositories[0].promotion = {
        type: "pull-request",
        productionBranch: "main",
      };
    });
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    const fake = await createFakeGh(fixture);
    const previousEnvironment = { ...process.env };
    Object.assign(process.env, fake.env);
    try {
      await expect(
        promoteByPullRequest(config.repositories[0], {
          id: "contained",
          branch: "codex/contained",
          promotedCommit: head,
          completionSummary: "already shipped",
        } as any),
      ).resolves.toBeUndefined();
      expect(await readFile(fake.log, "utf8")).not.toContain("pr create");
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, previousEnvironment);
    }
  });

  it("fetches a production branch that moved past the local clone before checking history (BYT-384)", async () => {
    const fixture = await createFixture();
    const remote = join(fixture.root, "remote.git");
    git(fixture.root, "init", "--bare", remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    const head = git(fixture.repo, "rev-parse", "main");
    git(fixture.repo, "push", "origin", "main");
    // Another clone advances the remote's main; this clone never fetches it.
    const other = join(fixture.root, "other");
    git(fixture.root, "clone", "--branch", "main", remote, other);
    git(other, "config", "user.name", "Remote User");
    git(other, "config", "user.email", "remote@example.com");
    commitFile(other, "moved.txt", "moved\n", "main moved on");
    git(other, "push", "origin", "main");
    const moved = git(other, "rev-parse", "HEAD");
    expect(() => git(fixture.repo, "cat-file", "-e", moved)).toThrow();
    await updateConfig(fixture, (config) => {
      config.repositories[0].targetBranch = "dev";
      config.repositories[0].promotion = {
        type: "pull-request",
        productionBranch: "main",
      };
    });
    const config = JSON.parse(
      await readFile(join(fixture.runtime, "config.json"), "utf8"),
    );
    const fake = await createFakeGh(fixture);
    const previousEnvironment = { ...process.env };
    Object.assign(process.env, fake.env);
    try {
      await expect(
        promoteByPullRequest(config.repositories[0], {
          id: "moved-base",
          branch: "codex/moved-base",
          promotedCommit: head,
          completionSummary: "already shipped",
        } as any),
      ).resolves.toBeUndefined();
      expect(await readFile(fake.log, "utf8")).not.toContain("pr create");
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, previousEnvironment);
    }
  });
});
