// Vitest reporter for scripts/run-tests.mjs: writes each failed test's full
// name and error messages to the path in SESH_VITEST_FAILURE_REPORT. Vitest's
// own json reporter keeps only stacks, which for timeouts omit the message.
import { writeFileSync } from "node:fs";

function fullName(task) {
  const names = [];
  for (
    let current = task;
    current && current.type !== "file";
    current = current.suite
  )
    names.unshift(current.name);
  return names.join(" ");
}

function messages(task) {
  return (task.result?.errors ?? []).map((error) =>
    [error?.name, error?.message].filter(Boolean).join(": "),
  );
}

function failedTests(task, out) {
  for (const child of task.tasks ?? []) {
    if (child.type === "test" && child.result?.state === "fail")
      out.push({
        fullName: fullName(child),
        status: "failed",
        failureMessages: messages(child),
      });
    // A failed suite hook fails the suite, not its tests.
    if (child.type === "suite") {
      if (child.result?.state === "fail" && messages(child).length)
        out.push({
          fullName: fullName(child),
          status: "failed",
          suite: true,
          failureMessages: messages(child),
        });
      failedTests(child, out);
    }
  }
  return out;
}

export default class FailureReporter {
  onFinished(files = [], errors = []) {
    const path = process.env.SESH_VITEST_FAILURE_REPORT;
    if (!path) return;
    const report = {
      unhandledErrors: errors.length,
      testResults: files.map((file) => {
        const assertionResults = failedTests(file, []);
        return {
          name: file.filepath,
          status: file.result?.state === "fail" ? "failed" : "passed",
          message: messages(file).join("\n"),
          assertionResults,
        };
      }),
    };
    writeFileSync(path, JSON.stringify(report), { mode: 0o600 });
  }
}
