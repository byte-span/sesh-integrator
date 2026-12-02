import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeEach, expect } from "vitest";

// A test blocked in a synchronous call, such as a child process that never
// exits, can never reach its own timeout, and the whole run would wait for
// the CI job limit. A watchdog thread keeps running while this one is
// blocked: when one test runs far past the longest test timeout (120s, or
// 300s on Windows), it stops that test's child processes, so the test fails
// and the run goes on.
const limitMs =
  Number(process.env.SESH_TEST_WATCHDOG_MS) ||
  (process.platform === "win32" ? 600_000 : 300_000);
const started = new Float64Array(new SharedArrayBuffer(8));
const name = new Uint8Array(new SharedArrayBuffer(512));
const watchdog = new Worker(
  `const { spawnSync } = require("node:child_process");
const { writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const started = new Float64Array(workerData.started);
const name = new Uint8Array(workerData.name);
const hidden = { encoding: "utf8", windowsHide: true, timeout: 30000 };
function children(pid) {
  if (process.platform === "win32") {
    const listed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_Process -Filter 'ParentProcessId=" + pid + "').ProcessId"], hidden);
    return (listed.stdout || "").split(/\\s+/).filter(Boolean).map(Number);
  }
  const listed = spawnSync("pgrep", ["-P", String(pid)], hidden);
  const direct = (listed.stdout || "").split(/\\s+/).filter(Boolean).map(Number);
  return direct.flatMap((child) => [child, ...children(child)]);
}
setInterval(() => {
  const since = started[0];
  if (!since || Date.now() - since <= workerData.limitMs) return;
  started[0] = 0;
  const test = Buffer.from(name).toString("utf8").replace(/\\0+$/, "");
  const stuck = children(workerData.pid).filter((pid) => pid !== process.pid);
  writeSync(2, "Test watchdog: " + JSON.stringify(test) + " ran over " + workerData.limitMs / 1000 + "s; stopping its child processes " + JSON.stringify(stuck) + ".\\n");
  for (const pid of stuck) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], hidden);
    else try { process.kill(pid, "SIGKILL"); } catch {}
  }
}, 1000);`,
  {
    eval: true,
    workerData: {
      started: started.buffer,
      name: name.buffer,
      limitMs,
      pid: process.pid,
    },
  },
);
watchdog.unref();

beforeEach(() => {
  name.fill(0);
  name.set(
    Buffer.from(expect.getState().currentTestName ?? "").subarray(
      0,
      name.length,
    ),
  );
  started[0] = Date.now();
});
afterEach(() => {
  started[0] = 0;
});
afterAll(async () => {
  await watchdog.terminate();
});
