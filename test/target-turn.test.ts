// @slow-test (see docs/development.md, "Test tiers")
// BYT-552: deliveries from separate clones take turns on one remote target.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TargetTurn, targetTurnRef } from "../src/target-turn.js";
import {
  configureSharedTargetPromotion,
  createFixture,
  git,
  removeTemporaryRoots,
} from "./handoff-fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaryRoots();
});

async function remoteWithClones() {
  const fixture = await createFixture();
  const remote = await configureSharedTargetPromotion(fixture);
  const delivery = (
    name: string,
    timing: { waitMs?: number; staleMs?: number; renewMs?: number } = {},
  ) => {
    const cwd = join(fixture.root, name);
    git(fixture.root, "clone", "--branch", "main", remote, cwd);
    git(cwd, "config", "user.name", name);
    git(cwd, "config", "user.email", `${name}@example.com`);
    return new TargetTurn({
      cwd,
      remote: "origin",
      branch: "dev",
      sessionId: name,
      knownCommit: git(cwd, "rev-parse", "HEAD"),
      waitMs: 30_000,
      pollMs: 20,
      ...timing,
    });
  };
  const holder = () => {
    const turn = JSON.parse(
      git(remote, "log", "-1", "--format=%b", targetTurnRef("dev")),
    ) as { session: string; held: boolean };
    return turn.held ? turn.session : undefined;
  };
  return { remote, delivery, holder };
}

describe("remote target turns", () => {
  it("gives simultaneous claims to one delivery at a time", async () => {
    const { delivery, holder } = await remoteWithClones();
    const order: string[] = [];
    await Promise.all(
      ["one", "two", "three"].map(async (name) => {
        const turn = delivery(name);
        await turn.claim();
        order.push(name);
        expect(holder()).toBe(name);
        await delay(50);
        expect(holder()).toBe(name);
        await turn.release();
      }),
    );
    expect(order.sort()).toEqual(["one", "three", "two"]);
    expect(holder()).toBeUndefined();
  });

  it("waits for a holder that keeps renewing only as long as allowed, and releases one that stopped", async () => {
    const { delivery, holder } = await remoteWithClones();
    const crashed = delivery("crashed", { waitMs: 0, renewMs: 50 });
    await crashed.claim();

    const patient = delivery("patient", { waitMs: 1_500, staleMs: 1_000 });
    expect(await crashed.during(() => patient.waitForOthers())).toBe(false);
    expect(holder()).toBe("crashed");

    // It renews no more and never releases, as after a killed process.
    const next = delivery("next", { staleMs: 200 });
    await next.claim();
    expect(holder()).toBe("next");
    // If the one given up on was only slow, it leaves the new holder's turn.
    expect(await crashed.waitForOthers()).toBe(false);
    await crashed.release();
    expect(holder()).toBe("next");
  });

  it("continues without turns when the remote refuses the ref", async () => {
    const { remote, delivery } = await remoteWithClones();
    const hook = join(remote, "hooks", "update");
    await mkdir(join(remote, "hooks"), { recursive: true });
    await writeFile(
      hook,
      '#!/bin/sh\ncase "$1" in refs/sesh-integrator/*) exit 1;; esac\n',
    );
    await chmod(hook, 0o755);
    const warnings = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const turn = delivery("refused");
    await turn.claim();
    expect(await turn.during(async () => "replayed")).toBe("replayed");
    await turn.release();
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings.mock.calls[0]![0]).toContain("continuing without them");
  });
});
