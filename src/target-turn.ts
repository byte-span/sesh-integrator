import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fetchRemoteRefTip } from "./git.js";
import { run } from "./process.js";

/**
 * BYT-552: deliveries from several machines to one shared remote target take
 * turns once a push was rejected. The repository lock only orders sessions of
 * one checkout, and a replay needs a full validation, so without turns a slow
 * delivery can lose every race.
 *
 * The turn is a remote ref outside `refs/heads/`, so it is no branch and
 * starts no branch workflow. It is an append-only chain of commits: taking,
 * renewing and releasing the turn each push a child of the current tip as a
 * normal fast-forward, so of two simultaneous claims the remote accepts one.
 * It is never forced or deleted. Its commits reuse a tree the remote already
 * has and name only the session.
 *
 * Turns are cooperative. People and older coordinators ignore them, and a
 * remote that refuses the ref only loses the ordering: every push of the
 * target itself stays validated and non-force either way.
 */
const TURN_REF_PREFIX = "refs/sesh-integrator/turns";

export function targetTurnRef(branch: string): string {
  return `${TURN_REF_PREFIX}/${branch}`;
}

interface TurnTip {
  commit: string;
  session?: string;
  held: boolean;
}

export interface TargetTurnOptions {
  cwd: string;
  remote: string;
  branch: string;
  sessionId: string;
  /** A commit the remote already has; turn commits reuse its tree. */
  knownCommit: string;
  /** Longest total time one run waits for other deliveries. */
  waitMs: number;
  renewMs?: number;
  /** A holder that has not renewed for this long has stopped. */
  staleMs?: number;
  pollMs?: number;
}

export class TargetTurn {
  private readonly ref: string;
  private readonly label: string;
  private readonly renewMs: number;
  private readonly staleMs: number;
  private readonly pollMs: number;
  private waitLeftMs: number;
  private available = true;
  private owned = false;
  private tip: TurnTip | undefined;
  /** When this process first saw the current tip, on its monotonic clock. */
  private tipSeenAt = 0;

  constructor(private readonly options: TargetTurnOptions) {
    this.ref = targetTurnRef(options.branch);
    this.label = `${options.remote}/${options.branch}`;
    this.renewMs = options.renewMs ?? 60_000;
    this.staleMs = options.staleMs ?? 300_000;
    this.pollMs = options.pollMs ?? 5_000;
    this.waitLeftMs = options.waitMs;
  }

  /**
   * Waits while another delivery holds the turn. False when this run should
   * go on without turns: they are unavailable or its waiting time is used up.
   */
  async waitForOthers(): Promise<boolean> {
    let announced: string | undefined;
    let waitingSince = performance.now();
    while (this.available) {
      if (!(await this.read())) return false;
      const holder = this.tip?.held ? this.tip.session : undefined;
      this.owned = holder === this.options.sessionId;
      if (!holder || this.owned) return true;
      if (performance.now() - this.tipSeenAt >= this.staleMs) {
        // Release it for everyone, so later deliveries do not wait it out too.
        process.stdout.write(
          `${holder} stopped renewing its turn to deliver to ${this.label}; releasing it.\n`,
        );
        if (await this.advance(false)) return true;
        continue;
      }
      if (this.waitLeftMs <= 0) {
        process.stdout.write(
          `${holder} still has the turn to deliver to ${this.label}; continuing without waiting longer.\n`,
        );
        return false;
      }
      if (announced !== holder) {
        process.stdout.write(
          `Waiting for ${holder} to finish delivering to ${this.label}...\n`,
        );
        announced = holder;
      }
      await delay(Math.min(this.pollMs, this.waitLeftMs));
      // Reading the remote takes time too, so count what really passed.
      const now = performance.now();
      this.waitLeftMs -= now - waitingSince;
      waitingSince = now;
    }
    return false;
  }

  /** Takes the turn, after any other holder. Best effort: see the class. */
  async claim(): Promise<void> {
    // Losing a claim means another delivery took the turn, which is then
    // waited for; the cap only guards against a remote that misbehaves.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!(await this.waitForOthers()) || this.owned) return;
      if (await this.advance(true)) {
        this.owned = true;
        process.stdout.write(
          `Took the turn to deliver to ${this.label}; other deliveries wait for this one.\n`,
        );
        return;
      }
    }
  }

  /** Runs `work`, renewing the turn meanwhile when this delivery holds it. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    if (!this.owned) return await work();
    let renewal: Promise<void> | undefined;
    const timer = setInterval(() => {
      renewal ??= this.renew().finally(() => {
        renewal = undefined;
      });
    }, this.renewMs);
    try {
      return await work();
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }

  /** Lets the next delivery go. A failed release expires by itself. */
  async release(): Promise<void> {
    if (!this.owned) return;
    this.owned = false;
    try {
      await this.advance(false);
    } catch (error) {
      this.unavailable(error instanceof Error ? error.message : String(error));
    }
  }

  private async renew(): Promise<void> {
    // Another delivery released this turn as abandoned, and may have taken it.
    if (!this.tip?.held || this.tip.session !== this.options.sessionId) return;
    try {
      await this.advance(true);
    } catch {
      // Renewal must never fail the validation it runs beside.
    }
  }

  /**
   * Pushes the next turn commit on the last tip read. False when the remote
   * refused it because the tip moved; any other refusal disables turns.
   */
  private async advance(held: boolean): Promise<boolean> {
    const { cwd, remote, branch, sessionId, knownCommit } = this.options;
    const previous = this.tip?.commit;
    const created = await run(
      "git",
      [
        "commit-tree",
        `${knownCommit}^{tree}`,
        ...(previous ? ["-p", previous] : []),
        "-m",
        `${held ? "Take" : "Release"} the turn to deliver to ${branch}`,
        "-m",
        JSON.stringify({ version: 1, session: sessionId, held }),
      ],
      { cwd },
    );
    const commit = created.stdout.trim();
    if (created.code !== 0) {
      this.unavailable((created.stderr || created.stdout).trim());
      return false;
    }
    const pushed = await run(
      "git",
      ["push", "--no-follow-tags", remote, `${commit}:${this.ref}`],
      { cwd },
    );
    if (pushed.code === 0) {
      this.see({ commit, session: sessionId, held });
      return true;
    }
    if ((await this.read()) && this.tip?.commit === previous)
      this.unavailable((pushed.stderr || pushed.stdout).trim());
    return false;
  }

  /** Reads the remote's current turn; false when that is impossible. */
  private async read(): Promise<boolean> {
    const { cwd, remote } = this.options;
    const listed = await run("git", ["ls-remote", remote, this.ref], { cwd });
    if (listed.code !== 0) {
      this.unavailable((listed.stderr || listed.stdout).trim());
      return false;
    }
    const advertised = listed.stdout
      .split("\n")
      .map((line) => line.trim().split("\t"))
      .find(([, name]) => name === this.ref)?.[0];
    if (!advertised) {
      this.tip = undefined;
      return true;
    }
    if (advertised === this.tip?.commit) return true;
    const fetched = await fetchRemoteRefTip(cwd, remote, this.ref);
    if (!fetched.ok) {
      this.unavailable(fetched.detail);
      return false;
    }
    const message = await run(
      "git",
      ["log", "-1", "--no-show-signature", "--format=%b", fetched.commit],
      { cwd },
    );
    this.see({ commit: fetched.commit, ...parseTurn(message.stdout) });
    return true;
  }

  private see(tip: TurnTip): void {
    if (this.tip?.commit !== tip.commit) this.tipSeenAt = performance.now();
    this.tip = tip;
  }

  private unavailable(detail: string): void {
    if (!this.available) return;
    this.available = false;
    process.stderr.write(
      `Warning: could not coordinate turns to deliver to ${this.label}; continuing without them${detail ? `: ${detail}` : ""}\n`,
    );
  }
}

/** An unreadable turn holds nobody up. */
function parseTurn(body: string): { session?: string; held: boolean } {
  try {
    const value = JSON.parse(body) as {
      session?: unknown;
      held?: unknown;
    } | null;
    if (typeof value?.session === "string" && value.held === true)
      return { session: value.session, held: true };
  } catch {
    // Not written by this tool.
  }
  return { held: false };
}
