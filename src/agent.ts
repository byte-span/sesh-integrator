import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessCommand, harnessInfo, type Harness } from "./harness.js";
import { ensureRuntime, prepareCodexResolverHome } from "./runtime.js";
import { run } from "./process.js";
import { redactSecrets } from "./redaction.js";
import { beginUsageCall, finishUsageCall } from "./usage.js";
import type { CommandResult, Config } from "./types.js";

/**
 * The agent ran and answered, but its answer could not be decoded. Unlike a
 * timeout or a failed run, asking once more can succeed.
 */
export class AgentAnswerError extends Error {}

const reasonLength = 200;

/** One short, redacted line of a harness's own output. */
function shortReason(text: string): string {
  const line = redactSecrets(text.replace(/\s+/g, " ").trim());
  return line.length > reasonLength
    ? `${line.slice(0, reasonLength - 1)}…`
    : line;
}

/**
 * Why a harness run failed, in its own words: the error a JSON envelope
 * carries, or else the last line it printed to stderr.
 */
function failureReason(result: CommandResult): string | undefined {
  let envelope: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (parsed && typeof parsed === "object")
      envelope = parsed as Record<string, unknown>;
  } catch {
    // Not a JSON envelope; fall back to the text streams.
  }
  if (envelope) {
    const error = envelope.error as { message?: unknown } | string | undefined;
    for (const value of [
      envelope.result,
      typeof error === "string" ? error : error?.message,
      envelope.subtype,
      Array.isArray(envelope.errors) ? envelope.errors.join("; ") : undefined,
    ])
      if (typeof value === "string" && value.trim()) return shortReason(value);
  }
  const lastError = result.stderr.trim().split(/\r?\n/).pop();
  if (lastError) return shortReason(lastError);
  if (envelope) return undefined;
  const firstOutput = result.stdout.split(/\r?\n/).find((line) => line.trim());
  return firstOutput ? shortReason(firstOutput) : undefined;
}

/**
 * Decode an answer that should be one JSON object. Agents sometimes wrap it in
 * a Markdown fence or a sentence; the object inside is still the answer.
 */
export function parseJsonAnswer(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  // The outermost braces, without a ```json fence or surrounding prose.
  const open = trimmed.indexOf("{");
  const close = trimmed.lastIndexOf("}");
  if (open >= 0 && close > open)
    candidates.push(trimmed.slice(open, close + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next reading.
    }
  }
  throw new AgentAnswerError(
    `answer was not JSON: ${shortReason(trimmed) || "(empty)"}`,
  );
}

/** The lifecycle owns prompts, validation and recovery; adapters own CLI syntax. */
export async function runAgent(options: {
  config: Config;
  harness: Harness;
  purpose: "resolve" | "diagnose";
  cwd: string;
  prompt: string;
  schema?: object;
  /** Directories outside `cwd` the agent may read, such as validation logs. */
  readDirectories?: string[];
  timeoutMs?: number;
}): Promise<unknown> {
  const { config, harness, purpose, cwd, schema } = options;
  const diagnosis = purpose === "diagnose";
  // Plan mode is a prompt prefix, not a read-only security boundary.
  if (harness === "antigravity" && diagnosis)
    throw new Error(
      "Antigravity automated diagnosis is unavailable: use current-session investigation; plan mode does not enforce read-only access.",
    );
  const paths = await ensureRuntime();
  const temporary = await mkdtemp(join(paths.root, "agent-call-"));
  let usageCall: Awaited<ReturnType<typeof beginUsageCall>>;
  let usageOutput = "";
  let failed = true;
  try {
    const prompt =
      options.prompt +
      (schema
        ? `\nReturn only a JSON object matching this schema:\n${JSON.stringify(schema)}`
        : "");
    const promptPath = join(temporary, "prompt.txt");
    const schemaPath = join(temporary, "schema.json");
    const outputPath = join(temporary, "result.json");
    await writeFile(promptPath, prompt, { mode: 0o600 });
    if (schema)
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
    let args: string[];
    let input: string | undefined;
    const env = { ...process.env };
    switch (harness) {
      case "codex":
        env.CODEX_HOME = await prepareCodexResolverHome();
        args = [
          "exec",
          "--sandbox",
          diagnosis ? "read-only" : "workspace-write",
          ...(diagnosis
            ? [
                "--ephemeral",
                "--output-schema",
                schemaPath,
                "--output-last-message",
                outputPath,
              ]
            : []),
          "-",
        ];
        input = prompt;
        break;
      case "claude":
        args = [
          "-p",
          // Bare mode reads only ANTHROPIC_API_KEY, so every run signed in with
          // a Claude account exited 1. Safe mode keeps the normal sign-in and
          // still turns off CLAUDE.md, hooks, plugins, skills and MCP servers.
          "--safe-mode",
          "--output-format",
          "json",
          "--no-session-persistence",
          "--permission-mode",
          diagnosis ? "plan" : "acceptEdits",
          "--tools",
          diagnosis ? "Read,Glob,Grep" : "Read,Glob,Grep,Edit,Write",
          ...(options.readDirectories ?? []).flatMap((directory) => [
            "--add-dir",
            directory,
          ]),
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--disable-slash-commands",
          "--max-turns",
          "30",
          ...(diagnosis ? ["--json-schema", JSON.stringify(schema)] : []),
        ];
        input = prompt;
        break;
      case "antigravity":
        args = [
          "--print",
          prompt,
          "--output-format",
          "json",
          "--mode",
          "accept-edits",
          "--disable-slash-commands",
          "--sandbox",
          "--print-timeout",
          "5m",
        ];
        break;
      case "gemini": {
        // A per-call policy prevents a user's broader approvals from turning
        // diagnosis into an editing session, including via shell or MCP tools.
        const policyPath = join(temporary, "policy.toml");
        const readTools = [
          "read_file",
          "read_many_files",
          "list_directory",
          "glob",
          "grep_search",
        ];
        const tools = diagnosis
          ? readTools
          : [...readTools, "replace", "write_file"];
        const policy = `[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 998\n\n[[rule]]\ntoolName = ${JSON.stringify(tools)}\ndecision = "allow"\npriority = 999\n`;
        await writeFile(policyPath, policy, { mode: 0o600 });
        args = [
          "-p",
          "Follow the task supplied on stdin.",
          "--output-format",
          "json",
          "--approval-mode",
          diagnosis ? "plan" : "auto_edit",
          "--policy",
          policyPath,
        ];
        input = prompt;
        break;
      }
      case "grok":
        args = [
          "--no-auto-update",
          "--prompt-file",
          promptPath,
          "--output-format",
          "json",
          "--sandbox",
          diagnosis ? "read-only" : "workspace",
          "--no-subagents",
          "--no-memory",
          "--no-plan",
          "--disable-web-search",
          "--tools",
          diagnosis
            ? "read_file,grep,list_dir"
            : "read_file,grep,list_dir,search_replace",
          "--deny",
          "MCPTool",
          "--max-turns",
          "30",
          "--allow",
          "Read",
          "--allow",
          "Grep",
          ...(diagnosis ? [] : ["--allow", "Edit", "--allow", "Write"]),
        ];
        break;
    }
    usageCall = await beginUsageCall(harness);
    if (usageCall && harness === "codex") args.splice(1, 0, "--json");
    const timeoutMs = options.timeoutMs ?? (diagnosis ? 120_000 : 300_000);
    const result = await run(harnessCommand(config, harness), args, {
      cwd,
      env,
      ...(input === undefined ? {} : { input }),
      timeoutMs,
    });
    usageOutput = result.stdout;
    const name = harnessInfo[harness].name;
    // run() notes its own time limit on stderr before stopping the process.
    if (result.stderr.includes(`Process timed out after ${timeoutMs}ms`))
      throw new Error(
        `${name} ${purpose} timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    if (result.code !== 0) {
      const reason = failureReason(result);
      throw new Error(
        `${name} ${purpose} exited ${result.code}${reason ? `: ${reason}` : "; inspect the preserved session evidence"}`,
      );
    }
    if (harness === "codex") {
      const answer = diagnosis
        ? parseJsonAnswer(await readFile(outputPath, "utf8"))
        : undefined;
      failed = false;
      return answer;
    }
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      throw new Error(
        `${name} printed no JSON result: ${shortReason(result.stdout) || "(no output)"}`,
      );
    }
    if (
      !envelope ||
      typeof envelope !== "object" ||
      envelope.error ||
      envelope.is_error ||
      envelope.type === "error" ||
      (harness === "antigravity" &&
        (envelope.status !== "SUCCESS" ||
          (Array.isArray(envelope.denied_actions) &&
            envelope.denied_actions.length > 0)))
    ) {
      const reason = failureReason(result);
      throw new Error(
        `${name} reported an unsuccessful response${reason ? `: ${reason}` : ""}`,
      );
    }
    if (!diagnosis) {
      failed = false;
      return undefined;
    }
    if (harness === "claude" && envelope.structured_output !== undefined) {
      failed = false;
      return envelope.structured_output;
    }
    const answer =
      harness === "claude"
        ? envelope.result
        : harness === "grok"
          ? envelope.text
          : envelope.response;
    if (typeof answer !== "string")
      throw new AgentAnswerError(`${name} returned no diagnosis`);
    const parsed = parseJsonAnswer(answer);
    failed = false;
    return parsed;
  } finally {
    try {
      await finishUsageCall(usageCall, usageOutput, failed);
    } catch {
      process.stderr.write(
        "WARNING: Could not finalize token usage; the pending call remains unknown.\n",
      );
    }
    await rm(temporary, { recursive: true, force: true });
  }
}
