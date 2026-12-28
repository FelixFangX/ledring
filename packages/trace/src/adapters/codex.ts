import { TRACE_SCHEMA, type Decision, type Run, type Step } from "../schema.js";
import { signatureOf } from "../signature.js";
import { firstJson, readJsonLines, type JsonlRecord } from "./jsonl.js";
import type { Adapter, ParseOptions } from "./types.js";

const ROLLOUT_TYPES = new Set(["session_meta", "turn_context", "response_item", "event_msg"]);
const EXEC_TYPES = new Set(["thread.started", "turn.started", "turn.completed", "turn.failed", "item.started", "item.updated", "item.completed"]);
const SHELL_NAMES = new Set(["bash", "shell", "shell_command", "exec_command", "run_shell", "terminal", "run_terminal_cmd"]);

const USER_DENY_RE = /\b(rejected by user|user rejected|user denied|declined by user)\b/i;
const POLICY_DENY_RE = /\b(denied by policy|blocked by policy|blocked by sandbox|rejected by policy|not permitted by policy|sandbox policy)\b/i;
const INTERRUPTED_RE = /\b(interrupted by user|execution interrupted|aborted by user)\b/i;
const EXIT_CODE_RE = /(?:^|\n)(?:Exit code:\s*(\d+)|Process exited with code (\d+)|Command exited with status (\d+))/i;
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
const SHELL_WRAPPER_BIN_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/i;
const SHELL_WRAPPER_FLAG_RE = /^-[a-z]*c$/i;
const SHELL_WRAPPER_STR_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+(['"])([\s\S]+)\1$/i;
const BOILERPLATE_RE = /^(?:<environment_context>|<INSTRUCTIONS>|<user_instructions>|<permissions instructions>|#\s*AGENTS\.md instructions)/i;

interface RecordObj {
  [key: string]: unknown;
}

function asObj(value: unknown): RecordObj | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordObj) : undefined;
}

function asStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function unwrapShellCommand(cmd: unknown): unknown {
  if (Array.isArray(cmd)) {
    if (cmd.length >= 3 && typeof cmd[0] === "string" && typeof cmd[1] === "string" && typeof cmd[2] === "string") {
      if (SHELL_WRAPPER_BIN_RE.test(cmd[0]) && SHELL_WRAPPER_FLAG_RE.test(cmd[1])) {
        return cmd[2];
      }
    }
    return cmd;
  }
  if (typeof cmd === "string") {
    const match = SHELL_WRAPPER_STR_RE.exec(cmd.trim());
    if (match?.[2]) return match[2];
  }
  return cmd;
}

function extractPatchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const match of patch.matchAll(PATCH_FILE_RE)) {
    const file = match[1]?.trim();
    if (file) paths.push(file);
  }
  return paths;
}

function normalizeToolInput(name: string, rawInput: unknown): unknown {
  const parsed = parseJsonMaybe(rawInput);
  const lower = name.toLowerCase();

  if (SHELL_NAMES.has(lower)) {
    const obj = asObj(parsed);
    if (obj) {
      const next: RecordObj = { ...obj };
      if ("command" in next) next.command = unwrapShellCommand(next.command);
      if ("cmd" in next) next.cmd = unwrapShellCommand(next.cmd);
      return next;
    }
    if (typeof parsed === "string") {
      return { command: unwrapShellCommand(parsed) };
    }
    return parsed;
  }

  if (lower === "apply_patch") {
    if (typeof parsed === "string") {
      const paths = extractPatchPaths(parsed);
      return paths.length > 0
        ? { file_path: paths[0], ...(paths.length > 1 ? { paths } : {}), patch: parsed }
        : { patch: parsed };
    }
    const obj = asObj(parsed);
    if (obj && typeof obj.patch === "string" && !obj.file_path && !obj.path) {
      const paths = extractPatchPaths(obj.patch);
      if (paths.length > 0) {
        return { ...obj, file_path: paths[0], ...(paths.length > 1 ? { paths } : {}) };
      }
    }
  }

  return parsed;
}

function extractMessageText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const block = asObj(item);
      if (!block) continue;
      if ((block.type === "input_text" || block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    const joined = parts.join("\n").trim();
    return joined || undefined;
  }
  return undefined;
}

interface ParsedToolOutput {
  output: unknown;
  isError: boolean;
  decision?: Decision;
  interrupted?: boolean;
}

function parseToolOutput(rawOutput: unknown, explicitError?: boolean, explicitExitCode?: number): ParsedToolOutput {
  const parsed = parseJsonMaybe(rawOutput);
  const obj = asObj(parsed);
  let output: unknown = parsed;
  let exitCode = explicitExitCode;

  if (obj && ("output" in obj || "metadata" in obj)) {
    if ("output" in obj) output = obj.output;
    const meta = asObj(obj.metadata);
    if (exitCode === undefined && typeof meta?.exit_code === "number") {
      exitCode = meta.exit_code;
    }
  }

  const text = typeof output === "string" ? output : output !== undefined ? JSON.stringify(output) : "";
  if (exitCode === undefined && text) {
    const match = EXIT_CODE_RE.exec(text);
    const codeStr = match?.[1] ?? match?.[2] ?? match?.[3];
    if (codeStr !== undefined) exitCode = Number(codeStr);
  }

  let decision: Decision | undefined;
  let interrupted = false;

  if (text && INTERRUPTED_RE.test(text)) {
    interrupted = true;
  } else if (text && USER_DENY_RE.test(text)) {
    const reasonMatch = /(?:user said|reason)\s*:\s*(.+)$/is.exec(text);
    const reason = reasonMatch?.[1]?.trim();
    decision = reason ? { verdict: "deny", by: "human", reason } : { verdict: "deny", by: "human" };
  } else if (text && POLICY_DENY_RE.test(text)) {
    decision = { verdict: "deny", by: "policy" };
  }

  const isError = explicitError === true || (exitCode !== undefined && exitCode !== 0) || decision !== undefined;
  return { output, isError, ...(decision ? { decision } : {}), ...(interrupted ? { interrupted } : {}) };
}

function applyOutputToStep(
  step: Step,
  rawOutput: unknown,
  lineNumber: number,
  timestamp?: string,
  resultEventId?: string,
  explicitError?: boolean,
  explicitExitCode?: number,
): void {
  const result = parseToolOutput(rawOutput, explicitError, explicitExitCode);
  if (result.output !== undefined) step.output = result.output;
  if (result.interrupted) {
    step.nonExecution = "interrupted";
  } else if (result.decision) {
    step.decision = result.decision;
  }
  step.isError = result.isError;
  if (timestamp) step.endedAt = timestamp;
  step.provenance = {
    ...step.provenance,
    resultLine: lineNumber,
    ...(resultEventId ? { resultEventId } : {}),
  };
}

function parseRollout(records: JsonlRecord[], truncated: boolean, opts: ParseOptions): Run[] {
  const steps: Step[] = [];
  const byCallId = new Map<string, Step>();
  let sessionId = "codex-session";
  let cwd: string | undefined;
  let model: string | undefined;
  let agentName: string | undefined;
  let eventInstruction: string | undefined;
  let fallbackInstruction: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  let outcome: Run["outcome"] = "unknown";

  const touchTime = (ts?: string) => {
    if (!ts) return;
    startedAt ??= ts;
    endedAt = ts;
  };

  for (const record of records) {
    const line = asObj(record.value);
    if (!line) continue;
    const type = asStr(line.type);
    const ts = asStr(line.timestamp);
    touchTime(ts);

    const payload = asObj(line.payload) ?? line;

    if (type === "session_meta") {
      sessionId = asStr(payload.id) ?? sessionId;
      cwd ??= asStr(payload.cwd);
      model ??= asStr(payload.model);
      agentName ??= asStr(payload.originator);
      touchTime(asStr(payload.timestamp));
      continue;
    }

    if (type === "turn_context") {
      cwd ??= asStr(payload.cwd);
      model ??= asStr(payload.model);
      continue;
    }

    if (type === "event_msg") {
      const eventType = asStr(payload.type);
      if (eventType === "user_message") {
        const msg = asStr(payload.message) ?? asStr(payload.text);
        if (msg && eventInstruction === undefined) eventInstruction = msg;
      } else if (eventType === "turn_aborted") {
        const reason = asStr(payload.reason);
        const last = steps[steps.length - 1];
        if (last && last.output === undefined && last.isError === undefined && !last.decision) {
          if (!reason || reason === "interrupted" || reason === "user_cancelled") {
            last.nonExecution = "interrupted";
            if (ts) last.endedAt ??= ts;
          }
        }
        if (reason === "error") outcome = "failure";
      } else if (eventType === "task_complete" || eventType === "turn_complete") {
        if (outcome !== "failure") outcome = "success";
      }
      continue;
    }

    if (type !== "response_item") continue;

    const itemType = asStr(payload.type);
    if (itemType === "message") {
      if (asStr(payload.role) === "user" && fallbackInstruction === undefined) {
        const text = extractMessageText(payload.content);
        if (text && !BOILERPLATE_RE.test(text.trim())) {
          fallbackInstruction = text;
        }
      }
      continue;
    }

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const name = asStr(payload.name);
      if (!name) continue;
      const callId = asStr(payload.call_id) ?? asStr(payload.id);
      const rawInput = itemType === "function_call" ? payload.arguments : payload.input;
      const input = normalizeToolInput(name, rawInput);
      const step: Step = {
        id: callId ?? `codex-${steps.length}`,
        kind: "tool",
        name,
        signature: signatureOf(name, input),
        ...(input !== undefined ? { input } : {}),
        ...(ts ? { startedAt: ts } : {}),
        provenance: {
          line: record.line,
          ...(opts.filename ? { file: opts.filename } : {}),
          ...(callId ? { eventId: callId } : {}),
        },
      };
      if (opts.keepRaw) step.raw = record.value;
      steps.push(step);
      if (callId) byCallId.set(callId, step);
      continue;
    }

    if (itemType === "local_shell_call") {
      const callId = asStr(payload.call_id) ?? asStr(payload.id);
      const action = asObj(payload.action);
      const rawCmd = action?.command ?? payload.command;
      const workdir = asStr(action?.working_directory);
      const input = normalizeToolInput("shell", {
        ...(rawCmd !== undefined ? { command: rawCmd } : {}),
        ...(workdir ? { workdir } : {}),
      });
      const step: Step = {
        id: callId ?? `codex-${steps.length}`,
        kind: "tool",
        name: "shell",
        signature: signatureOf("shell", input),
        ...(input !== undefined ? { input } : {}),
        ...(ts ? { startedAt: ts } : {}),
        provenance: {
          line: record.line,
          ...(opts.filename ? { file: opts.filename } : {}),
          ...(callId ? { eventId: callId } : {}),
        },
      };
      if (opts.keepRaw) step.raw = record.value;
      steps.push(step);
      if (callId) byCallId.set(callId, step);
      continue;
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output" || itemType === "local_shell_call_output") {
      const callId = asStr(payload.call_id) ?? asStr(payload.id);
      if (!callId) continue;
      const step = byCallId.get(callId);
      if (!step) continue;
      const explicitError = payload.is_error === true || payload.status === "failed" || payload.status === "error";
      const explicitExitCode = typeof payload.exit_code === "number" ? payload.exit_code : undefined;
      applyOutputToStep(step, payload.output, record.line, ts, asStr(payload.id), explicitError, explicitExitCode);
    }
  }

  const instruction = eventInstruction ?? fallbackInstruction;
  const run: Run = {
    schema: TRACE_SCHEMA,
    id: opts.filename ? `${opts.filename}#${sessionId}` : sessionId,
    source: "codex",
    steps,
    outcome,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
  if (truncated) run.truncated = true;
  if (instruction !== undefined) run.instruction = instruction;
  if (cwd) run.cwd = cwd;
  if (agentName || model) {
    run.agent = { ...(agentName ? { name: agentName } : {}), ...(model ? { model } : {}) };
  }
  return [run];
}

function parseExecJson(records: JsonlRecord[], truncated: boolean, opts: ParseOptions): Run[] {
  const steps: Step[] = [];
  const byItemId = new Map<string, Step>();
  let threadId = "codex-exec";
  let cwd: string | undefined;
  let model: string | undefined;
  let instruction: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  let outcome: Run["outcome"] = "unknown";

  const touchTime = (ts?: string) => {
    if (!ts) return;
    startedAt ??= ts;
    endedAt = ts;
  };

  for (const record of records) {
    const line = asObj(record.value);
    if (!line) continue;
    const type = asStr(line.type);
    const ts = asStr(line.timestamp);
    touchTime(ts);

    if (type === "thread.started") {
      threadId = asStr(line.thread_id) ?? threadId;
      cwd ??= asStr(line.cwd);
      model ??= asStr(line.model);
      continue;
    }

    if (type === "turn.completed") {
      if (outcome !== "failure") outcome = "success";
      continue;
    }

    if (type === "turn.failed" || type === "error") {
      outcome = "failure";
      continue;
    }

    if (type !== "item.started" && type !== "item.updated" && type !== "item.completed") continue;
    const item = asObj(line.item);
    if (!item) continue;

    const itemType = asStr(item.type);
    const itemId = asStr(item.id);
    const isFinal = type === "item.completed";

    if (itemType === "user_message") {
      const text = asStr(item.text) ?? asStr(item.message);
      if (text && instruction === undefined) instruction = text;
      continue;
    }

    if (itemType === "error") {
      outcome = "failure";
      continue;
    }

    if (itemType === "command_execution") {
      const existing = itemId ? byItemId.get(itemId) : undefined;
      const input = normalizeToolInput("shell", { command: item.command });
      const step: Step = existing ?? {
        id: itemId ?? `codex-exec-${steps.length}`,
        kind: "tool",
        name: "shell",
        signature: signatureOf("shell", input),
        ...(input !== undefined ? { input } : {}),
        ...(ts ? { startedAt: ts } : {}),
        provenance: {
          line: record.line,
          ...(opts.filename ? { file: opts.filename } : {}),
          ...(itemId ? { eventId: itemId } : {}),
        },
      };
      if (!existing) {
        if (opts.keepRaw) step.raw = record.value;
        steps.push(step);
        if (itemId) byItemId.set(itemId, step);
      }
      if (isFinal) {
        const rawOutput = item.aggregated_output ?? item.output;
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
        const failed = item.status === "failed" || item.status === "error";
        applyOutputToStep(step, rawOutput, record.line, ts, itemId, failed, exitCode);
      }
      continue;
    }

    if (itemType === "file_change") {
      if (!isFinal && itemId && byItemId.has(itemId)) continue;
      const changes = Array.isArray(item.changes) ? item.changes.map(asObj).filter((c): c is RecordObj => Boolean(c)) : [];
      const failed = item.status === "failed" || item.status === "error";

      if (changes.length > 0 && isFinal) {
        // Remove any placeholder created on item.started if multiple changes exist
        if (itemId && byItemId.has(itemId)) {
          const idx = steps.indexOf(byItemId.get(itemId)!);
          if (idx >= 0) steps.splice(idx, 1);
          byItemId.delete(itemId);
        }
        changes.forEach((change, idx) => {
          const filePath = asStr(change.path);
          const input = {
            ...(filePath ? { file_path: filePath } : {}),
            ...(asStr(change.kind) ? { kind: change.kind } : {}),
          };
          const stepId = itemId ? (changes.length > 1 ? `${itemId}:${idx}` : itemId) : `codex-exec-${steps.length}`;
          const step: Step = {
            id: stepId,
            kind: "tool",
            name: "apply_patch",
            signature: signatureOf("apply_patch", input),
            input,
            isError: failed,
            ...(ts ? { startedAt: ts, endedAt: ts } : {}),
            provenance: {
              line: record.line,
              ...(opts.filename ? { file: opts.filename } : {}),
              ...(itemId ? { eventId: itemId } : {}),
            },
          };
          if (opts.keepRaw) step.raw = record.value;
          steps.push(step);
        });
      } else if (isFinal) {
        const filePath = asStr(item.path);
        const input = filePath ? { file_path: filePath } : undefined;
        const step: Step = {
          id: itemId ?? `codex-exec-${steps.length}`,
          kind: "tool",
          name: "apply_patch",
          signature: signatureOf("apply_patch", input),
          ...(input ? { input } : {}),
          isError: failed,
          ...(ts ? { startedAt: ts, endedAt: ts } : {}),
          provenance: {
            line: record.line,
            ...(opts.filename ? { file: opts.filename } : {}),
            ...(itemId ? { eventId: itemId } : {}),
          },
        };
        if (opts.keepRaw) step.raw = record.value;
        steps.push(step);
      }
      continue;
    }

    if (itemType === "mcp_tool_call") {
      const server = asStr(item.server);
      const tool = asStr(item.tool) ?? asStr(item.name) ?? "mcp_tool";
      const name = server ? `${server}.${tool}` : tool;
      const existing = itemId ? byItemId.get(itemId) : undefined;
      const input = parseJsonMaybe(item.arguments);
      const step: Step = existing ?? {
        id: itemId ?? `codex-exec-${steps.length}`,
        kind: "tool",
        name,
        signature: signatureOf(name, input),
        ...(input !== undefined ? { input } : {}),
        ...(ts ? { startedAt: ts } : {}),
        provenance: {
          line: record.line,
          ...(opts.filename ? { file: opts.filename } : {}),
          ...(itemId ? { eventId: itemId } : {}),
        },
      };
      if (!existing) {
        if (opts.keepRaw) step.raw = record.value;
        steps.push(step);
        if (itemId) byItemId.set(itemId, step);
      }
      if (isFinal) {
        const errObj = asObj(item.error);
        const errText = asStr(item.error) ?? asStr(errObj?.message);
        const failed = Boolean(item.error) || item.status === "failed" || item.status === "error";
        const rawOut = errText ?? item.result;
        applyOutputToStep(step, rawOut, record.line, ts, itemId, failed);
      }
      continue;
    }

    if (itemType === "web_search" && isFinal) {
      const query = asStr(item.query);
      const input = query ? { query } : undefined;
      const step: Step = {
        id: itemId ?? `codex-exec-${steps.length}`,
        kind: "tool",
        name: "web_search",
        signature: signatureOf("web_search", input),
        ...(input ? { input } : {}),
        ...(ts ? { startedAt: ts, endedAt: ts } : {}),
        provenance: {
          line: record.line,
          ...(opts.filename ? { file: opts.filename } : {}),
          ...(itemId ? { eventId: itemId } : {}),
        },
      };
      if (opts.keepRaw) step.raw = record.value;
      steps.push(step);
    }
  }

  const run: Run = {
    schema: TRACE_SCHEMA,
    id: opts.filename ? `${opts.filename}#${threadId}` : threadId,
    source: "codex",
    steps,
    outcome,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
  if (truncated) run.truncated = true;
  if (instruction !== undefined) run.instruction = instruction;
  if (cwd) run.cwd = cwd;
  if (model) run.agent = { model };
  return [run];
}

function isExecRecord(obj: RecordObj): boolean {
  const type = asStr(obj.type);
  if (!type || !EXEC_TYPES.has(type)) return false;
  if (type.startsWith("item.")) return Boolean(asObj(obj.item));
  return true;
}

function isRolloutRecord(obj: RecordObj): boolean {
  const type = asStr(obj.type);
  if (!type || !ROLLOUT_TYPES.has(type)) return false;
  return Boolean(asObj(obj.payload));
}

/** OpenAI Codex CLI session transcripts (`~/.codex/sessions/YYYY/MM/DD/*.jsonl`) and `codex exec --json` streams. */
export const codex: Adapter = {
  name: "codex",
  detect(text) {
    const first = asObj(firstJson(text));
    if (!first) return false;
    if ("sessionId" in first || "leafUuid" in first || "resourceSpans" in first || "schema" in first) return false;
    return isRolloutRecord(first) || isExecRecord(first);
  },
  parse(text, opts = {}) {
    const read = readJsonLines(text);
    const execMode = read.records.some((r) => {
      const obj = asObj(r.value);
      return obj ? isExecRecord(obj) : false;
    });
    return execMode ? parseExecJson(read.records, read.truncated, opts) : parseRollout(read.records, read.truncated, opts);
  },
};
