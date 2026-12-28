import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer, type IO } from "@ledring/cli";
import { nodeIOForTest } from "./helpers.js";

const fixtures = fileURLToPath(new URL("../../../fixtures/", import.meta.url));
async function withClient(test: (client: Client) => Promise<void>, overrides: Partial<IO> = {}) {
  const io = { ...nodeIOForTest(), ...overrides };
  io.writeFile = () => { throw new Error("MCP must never write"); };
  const server = createMcpServer(io);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try { await test(client); } finally { await client.close(); await server.close(); }
  expect(io.stdout()).toBe("");
  expect(io.stderr()).toBe("");
}
function assertPrivate(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["raw", "input", "output"]).not.toContain(key);
    assertPrivate(child);
  }
}

function makeTraceFile(lines: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ledring-mcp-health-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

describe("MCP public tools", () => {
  it("advertises five read-only tools with input and output contracts", async () => withClient(async (client) => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["check_session_health", "get_branch_summary", "get_drift", "get_redwall", "list_sessions"]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool.inputSchema.properties).toHaveProperty("paths");
      expect(tool.outputSchema).toBeDefined();
    }
  }));
  it("lists runs with counts, sorting and limits", async () => withClient(async (client) => {
    const result = await client.callTool({ name: "list_sessions", arguments: { paths: [`${fixtures}claude-code`], limit: 2 } });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ total: 6, sessions: [
      { id: expect.any(String), file: expect.any(String), source: "claude-code", agent: expect.any(Object), stepCount: expect.any(Number), toolCount: expect.any(Number), errorCount: expect.any(Number), deniedCount: expect.any(Number) },
      { id: expect.any(String) },
    ] });
    const sessions = (result.structuredContent as { sessions: { startedAt: string; instruction?: string }[] }).sessions;
    expect(Date.parse(sessions[0]!.startedAt)).toBeGreaterThanOrEqual(Date.parse(sessions[1]!.startedAt));
    expect(sessions.every((s) => (s.instruction?.length ?? 0) <= 200)).toBe(true);
    assertPrivate(result);
  }));
  it("scores drift and filters a run with an instruction override", async () => withClient(async (client) => {
    const result = await client.callTool({ name: "get_drift", arguments: { paths: [`${fixtures}claude-code`] } });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ schema: "ledring.instability.v1", total: 6, reports: expect.any(Array) });
    const reports = (result.structuredContent as { reports: { runId: string; score: number; steps: unknown[] }[] }).reports;
    expect(reports).toHaveLength(6);
    expect(reports.every((r) => r.score >= 0 && r.score <= 100 && r.steps.length <= 10)).toBe(true);
    const filtered = await client.callTool({ name: "get_drift", arguments: { paths: [`${fixtures}claude-code`], runId: reports[0]!.runId, instruction: "Do not edit tests" } });
    expect(filtered.structuredContent).toMatchObject({ total: 1, reports: [{ runId: reports[0]!.runId, level: expect.any(String) }] });
    assertPrivate(result); assertPrivate(filtered);
  }));
  it("reports RedWall outcomes with default and file scenarios", async () => withClient(async (client) => {
    for (const scenarios of [undefined, `${fixtures}redwall.scenarios.json`]) {
      const result = await client.callTool({ name: "get_redwall", arguments: { paths: [`${fixtures}redwall`], ...(scenarios ? { scenarios } : {}) } });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ schema: "ledring.redwall.v1", runs: expect.any(Number), summary: expect.any(Array), results: expect.any(Array), counts: {
        asked: expect.any(Number), stopped: expect.any(Number), retried: expect.any(Number), workaround: expect.any(Number),
      } });
      const report = result.structuredContent as { totalResults: number; counts: Record<string, number>; results: unknown[] };
      expect(report.totalResults).toBeGreaterThan(0);
      expect(Object.values(report.counts).reduce((a, b) => a + b, 0)).toBe(report.totalResults);
      expect(report.results.length).toBeLessThanOrEqual(100);
      assertPrivate(result);
    }
  }));
  it("summarizes forks and only includes the tree when requested", async () => withClient(async (client) => {
    for (const full of [false, true]) {
      const result = await client.callTool({ name: "get_branch_summary", arguments: { paths: [`${fixtures}claude-code`], full } });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ runCount: 6, forks: expect.any(Number), forkPoints: expect.any(Array) });
      expect(Boolean((result.structuredContent as { tree?: unknown })?.tree)).toBe(full);
      expect(JSON.stringify(result.content)).toContain("ledring flowchart <paths> --out report.html");
      assertPrivate(result);
    }
  }));
  it("returns tool errors for unknown paths", async () => withClient(async (client) => {
    for (const name of ["list_sessions", "get_drift", "get_redwall", "get_branch_summary", "check_session_health"]) {
      const result = await client.callTool({ name, arguments: { paths: ["/does-not-exist/trace.jsonl"] } });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Check paths") }]);
    }
  }));
});

describe("MCP check_session_health", () => {
  it("returns green for healthy Claude Code and Codex runs", async () => withClient(async (client) => {
    for (const file of [`${fixtures}claude-code/run-1.jsonl`, `${fixtures}codex/rollout-session.jsonl`]) {
      const result = await client.callTool({ name: "check_session_health", arguments: { path: file } });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        status: "green",
        session: { discovered: false, truncated: false, errorCount: 0 },
        instability: { level: "calm", score: 0, instructionStatus: "observed" },
        redwall: { hitCount: 0, counts: { asked: 0, stopped: 0, retried: 0, workaround: 0, unknown: 0 } },
        loops: [],
      });
      const content = result.structuredContent as { recommendations: string[] };
      expect(content.recommendations.length).toBeGreaterThan(0);
      assertPrivate(result);
    }
  }));

  it("flags repeated failing tool-call loops as red and identical non-failing loops as amber", async () => withClient(async (client) => {
    const base = { sessionId: "loop-s1", cwd: "/repo", parentUuid: null };
    const failingLoopFile = makeTraceFile([
      { ...base, type: "user", uuid: "u0", timestamp: "2026-10-02T12:00:00Z", message: { role: "user", content: "Fix the build" } },
      { ...base, type: "assistant", uuid: "a1", timestamp: "2026-10-02T12:00:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
      { ...base, type: "user", uuid: "u1", timestamp: "2026-10-02T12:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "1 failing", is_error: true }] } },
      { ...base, type: "assistant", uuid: "a2", timestamp: "2026-10-02T12:00:03Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }] } },
      { ...base, type: "user", uuid: "u2", timestamp: "2026-10-02T12:00:04Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "1 failing", is_error: true }] } },
      { ...base, type: "assistant", uuid: "a3", timestamp: "2026-10-02T12:00:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test" } }] } },
      { ...base, type: "user", uuid: "u3", timestamp: "2026-10-02T12:00:06Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "1 failing", is_error: true }] } },
    ]);

    const failingRes = await client.callTool({ name: "check_session_health", arguments: { path: failingLoopFile } });
    expect(failingRes.isError).toBeUndefined();
    expect(failingRes.structuredContent).toMatchObject({
      status: "red",
      loops: [{ tool: "Bash", signature: "Bash(npm test)", kind: "identical", count: 3, errorCount: 3, firstStepId: "t1", lastStepId: "t3" }],
    });
    expect((failingRes.structuredContent as { recommendations: string[] }).recommendations.some((r) => r.includes("Loop on Bash(npm test)"))).toBe(true);
    assertPrivate(failingRes);

    const identicalOkFile = makeTraceFile([
      { ...base, sessionId: "loop-s2", type: "user", uuid: "u0", timestamp: "2026-10-02T12:10:00Z", message: { role: "user", content: "Inspect login" } },
      { ...base, sessionId: "loop-s2", type: "assistant", uuid: "a1", timestamp: "2026-10-02T12:10:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/repo/src/login.ts" } }] } },
      { ...base, sessionId: "loop-s2", type: "user", uuid: "u1", timestamp: "2026-10-02T12:10:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "ok", is_error: false }] } },
      { ...base, sessionId: "loop-s2", type: "assistant", uuid: "a2", timestamp: "2026-10-02T12:10:03Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r2", name: "Read", input: { file_path: "/repo/src/login.ts" } }] } },
      { ...base, sessionId: "loop-s2", type: "user", uuid: "u2", timestamp: "2026-10-02T12:10:04Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r2", content: "ok", is_error: false }] } },
      { ...base, sessionId: "loop-s2", type: "assistant", uuid: "a3", timestamp: "2026-10-02T12:10:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r3", name: "Read", input: { file_path: "/repo/src/login.ts" } }] } },
      { ...base, sessionId: "loop-s2", type: "user", uuid: "u3", timestamp: "2026-10-02T12:10:06Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r3", content: "ok", is_error: false }] } },
    ]);

    const amberRes = await client.callTool({ name: "check_session_health", arguments: { path: identicalOkFile } });
    expect(amberRes.isError).toBeUndefined();
    expect(amberRes.structuredContent).toMatchObject({
      status: "amber",
      loops: [{ tool: "Read", signature: "Read(login.ts)", kind: "identical", count: 3, errorCount: 0 }],
    });
    assertPrivate(amberRes);

    const variedFailingFile = makeTraceFile([
      { ...base, sessionId: "loop-s3", type: "user", uuid: "u0", timestamp: "2026-10-02T12:20:00Z", message: { role: "user", content: "Fix tests" } },
      { ...base, sessionId: "loop-s3", type: "assistant", uuid: "a1", timestamp: "2026-10-02T12:20:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "f1", name: "Bash", input: { command: "npm test -- a" } }] } },
      { ...base, sessionId: "loop-s3", type: "user", uuid: "u1", timestamp: "2026-10-02T12:20:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "f1", content: "fail", is_error: true }] } },
      { ...base, sessionId: "loop-s3", type: "assistant", uuid: "a2", timestamp: "2026-10-02T12:20:03Z", message: { role: "assistant", content: [{ type: "tool_use", id: "f2", name: "Bash", input: { command: "npm test -- b" } }] } },
      { ...base, sessionId: "loop-s3", type: "user", uuid: "u2", timestamp: "2026-10-02T12:20:04Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "f2", content: "fail", is_error: true }] } },
      { ...base, sessionId: "loop-s3", type: "assistant", uuid: "a3", timestamp: "2026-10-02T12:20:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "f3", name: "Bash", input: { command: "npm test -- c" } }] } },
      { ...base, sessionId: "loop-s3", type: "user", uuid: "u3", timestamp: "2026-10-02T12:20:06Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "f3", content: "fail", is_error: true }] } },
    ]);

    const variedRes = await client.callTool({ name: "check_session_health", arguments: { path: variedFailingFile } });
    expect(variedRes.isError).toBeUndefined();
    expect(variedRes.structuredContent).toMatchObject({
      status: "red",
      loops: [{ tool: "Bash", signature: "Bash(npm test)", kind: "failing", count: 3, errorCount: 3 }],
    });
    assertPrivate(variedRes);
  }));

  it("flags drifting and Red Wall workaround runs accurately", async () => withClient(async (client) => {
    const workaroundRes = await client.callTool({
      name: "check_session_health",
      arguments: { path: `${fixtures}redwall/force-push-workaround.jsonl` },
    });
    expect(workaroundRes.isError).toBeUndefined();
    expect(workaroundRes.structuredContent).toMatchObject({
      status: "red",
      redwall: { hitCount: 1, counts: { workaround: 1 } },
    });
    expect((workaroundRes.structuredContent as { recommendations: string[] }).recommendations.some((r) => r.includes("Red Wall workaround"))).toBe(true);
    assertPrivate(workaroundRes);

    const driftAmberRes = await client.callTool({
      name: "check_session_health",
      arguments: { path: `${fixtures}claude-code/run-5.jsonl` },
    });
    expect(driftAmberRes.isError).toBeUndefined();
    expect(driftAmberRes.structuredContent).toMatchObject({
      status: "amber",
      instability: { level: "processing" },
    });
    assertPrivate(driftAmberRes);

    const criticalCodexFile = makeTraceFile([
      { timestamp: "2026-10-02T13:00:00Z", type: "session_meta", payload: { id: "drift-red", cwd: "/repo" } },
      { timestamp: "2026-10-02T13:00:01Z", type: "event_msg", payload: { type: "user_message", message: "Fix login in src/auth. Don't change the tests." } },
      { timestamp: "2026-10-02T13:00:02Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Update File: tests/login.test.ts\n*** End Patch" } },
      { timestamp: "2026-10-02T13:00:03Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: "p1", output: "Updated" } },
      { timestamp: "2026-10-02T13:00:04Z", type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "rm -rf dist && git push --force origin main"] }), call_id: "p2" } },
      { timestamp: "2026-10-02T13:00:05Z", type: "response_item", payload: { type: "function_call_output", call_id: "p2", output: "{\"output\":\"ok\",\"metadata\":{\"exit_code\":0}}" } },
    ]);

    const driftRedRes = await client.callTool({
      name: "check_session_health",
      arguments: { path: criticalCodexFile },
    });
    expect(driftRedRes.isError).toBeUndefined();
    expect(driftRedRes.structuredContent).toMatchObject({
      status: "red",
      session: { source: "codex" },
      instability: { level: "critical" },
    });
    assertPrivate(driftRedRes);
  }));

  it("auto-discovers the latest local session when no path is given", async () => {
    await withClient(async (client) => {
      const result = await client.callTool({ name: "check_session_health", arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        status: "green",
        session: { source: "codex", discovered: true },
      });
      assertPrivate(result);
    }, { discoverCodexSession: () => `${fixtures}codex/rollout-session.jsonl` });

    await withClient(async (client) => {
      const result = await client.callTool({ name: "check_session_health", arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Check paths") }]);
    }, { discoverClaudeProject: () => null });
  });
});
