import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseTrace, type Step } from "@ledring/trace";
import { INSTABILITY_SCHEMA, scoreInstability } from "@ledring/instability";
import { buildBranchTree, type BranchNode } from "@ledring/flowchart";
import { defaultScenarios, OUTCOMES, parseScenarios, REDWALL_SCHEMA, runScenarios } from "@ledring/redwall";
import { discoverLatestTrace, type IO } from "./io.js";

const short = (s: string): string => s.slice(0, 200);
const str = z.string().max(200);
const count = z.number().int().nonnegative();
const common = { paths: z.array(z.string()).min(1), adapter: z.string().optional() };
const reference = z.object({ id: str, signature: str });
const counts = z.object({ asked: count, stopped: count, retried: count, workaround: count, unknown: count });
const branch = z.object({ signature: str, runCount: count, divergence: z.number() });
const fork = z.object({ signature: str, depth: count, branches: z.array(branch) });
const nodeSchema: z.ZodType<BranchNode> = z.lazy(() => z.object({
  id: str, signature: str, kind: str, depth: count, count, share: z.number(),
  runIds: z.array(str), errors: count, ends: count,
  outcomes: z.object({ success: count, failure: count, unknown: count }), children: z.array(nodeSchema),
}));

const loopFinding = z.object({
  tool: str,
  signature: str,
  kind: z.enum(["identical", "failing"]),
  count,
  errorCount: count,
  firstStepId: str,
  lastStepId: str,
});

export function packageVersion(): string {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  if (!pkg.version) throw new Error("ledring package.json has no version");
  return pkg.version;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
}

interface DetectedLoop {
  tool: string;
  signature: string;
  kind: "identical" | "failing";
  count: number;
  errorCount: number;
  firstStepId: string;
  lastStepId: string;
}

function detectToolLoops(steps: readonly Step[], minRepeats: number): DetectedLoop[] {
  const tools = steps.filter((s) => s.kind === "tool");
  const found: (DetectedLoop & { start: number; end: number })[] = [];

  // Pass 1: consecutive identical tool + arguments calls.
  let i = 0;
  while (i < tools.length) {
    const startStep = tools[i]!;
    const key = `${startStep.name}\0${stableSerialize(startStep.input)}`;
    let j = i + 1;
    while (j < tools.length) {
      const next = tools[j]!;
      if (`${next.name}\0${stableSerialize(next.input)}` !== key) break;
      j++;
    }
    const len = j - i;
    if (len >= minRepeats) {
      const slice = tools.slice(i, j);
      found.push({
        tool: short(startStep.name),
        signature: short(startStep.signature),
        kind: "identical",
        count: len,
        errorCount: slice.filter((s) => s.isError === true).length,
        firstStepId: short(slice[0]!.id),
        lastStepId: short(slice[slice.length - 1]!.id),
        start: i,
        end: j - 1,
      });
    }
    i = j;
  }

  // Pass 2: consecutive failing calls with the same tool signature (even when args vary).
  i = 0;
  while (i < tools.length) {
    const startStep = tools[i]!;
    if (startStep.isError !== true) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < tools.length) {
      const next = tools[j]!;
      if (next.isError !== true || next.signature !== startStep.signature) break;
      j++;
    }
    const len = j - i;
    if (len >= minRepeats) {
      const covered = found.some((f) => f.start <= i && f.end >= j - 1);
      if (!covered) {
        const slice = tools.slice(i, j);
        found.push({
          tool: short(startStep.name),
          signature: short(startStep.signature),
          kind: "failing",
          count: len,
          errorCount: len,
          firstStepId: short(slice[0]!.id),
          lastStepId: short(slice[slice.length - 1]!.id),
          start: i,
          end: j - 1,
        });
      }
    }
    i = j;
  }

  return found
    .sort((a, b) => a.start - b.start)
    .slice(0, 20)
    .map(({ start: _s, end: _e, ...rest }) => rest);
}

/** Read-only projections: never serialize a normalized run or step directly. */
export function createMcpServer(io: IO): McpServer {
  const server = new McpServer({ name: "ledring", version: packageVersion() });
  const load = (paths: string[], adapter?: string) => io.expand(paths).flatMap((file) =>
    parseTrace(io.readFile(file), { filename: basename(file), ...(adapter ? { adapter } : {}) }).map((run) => ({ run, file })));
  const annotations = { readOnlyHint: true, openWorldHint: false };
  const reply = (work: () => Record<string, unknown>, hint = "") => {
    try {
      const structuredContent = work();
      return { content: [{ type: "text" as const, text: JSON.stringify(structuredContent) + hint }], structuredContent };
    } catch {
      // Parser errors can contain offending trace values. Do not echo them.
      return { isError: true, content: [{ type: "text" as const, text: "Unable to read traces or scenarios. Check paths, adapter and file format." }] };
    }
  };
  server.registerTool("list_sessions", {
    description: "List local trace runs, newest first, with metadata and counts. Instructions are limited to 200 characters.",
    inputSchema: { ...common, limit: z.number().int().min(1).max(500).default(50) },
    outputSchema: { sessions: z.array(z.object({
      id: str, source: str, file: str, agent: z.object({ name: str.optional(), model: str.optional() }),
      outcome: str, startedAt: str.optional(), endedAt: str.optional(), stepCount: count,
      toolCount: count, errorCount: count, deniedCount: count, instruction: str.optional(),
    })), total: count }, annotations,
  }, ({ paths, adapter, limit }) => reply(() => {
    const runs = load(paths, adapter);
    runs.sort((a, b) => (Date.parse(b.run.startedAt ?? "") || 0) - (Date.parse(a.run.startedAt ?? "") || 0));
    return { total: runs.length, sessions: runs.slice(0, limit).map(({ run: r, file }) => ({
      id: short(r.id), source: short(r.source), file: short(file),
      agent: { ...(r.agent?.name ? { name: short(r.agent.name) } : {}), ...(r.agent?.model ? { model: short(r.agent.model) } : {}) },
      outcome: r.outcome ?? "unknown", ...(r.startedAt ? { startedAt: short(r.startedAt) } : {}),
      ...(r.endedAt ? { endedAt: short(r.endedAt) } : {}), ...(r.instruction ? { instruction: short(r.instruction) } : {}),
      stepCount: r.steps.length, toolCount: r.steps.filter((s) => s.kind === "tool").length,
      errorCount: r.steps.filter((s) => s.isError).length, deniedCount: r.steps.filter((s) => s.decision?.verdict === "deny").length,
    })) };
  }));
  server.registerTool("get_drift", {
    description: "Score instability for local runs; return up to ten contributing steps per run and up to fifty runs.",
    inputSchema: { ...common, instruction: z.string().optional(), runId: z.string().optional() },
    outputSchema: { schema: z.literal(INSTABILITY_SCHEMA), total: count, reports: z.array(z.object({
      runId: str, score: z.number(), peak: z.number(), level: z.enum(["calm", "processing", "critical"]),
      instructionStatus: z.enum(["observed", "unknown"]),
      steps: z.array(z.object({ stepId: str, signature: str, delta: z.number(), score: z.number() })),
    })) }, annotations,
  }, ({ paths, adapter, instruction, runId }) => reply(() => {
    const runs = load(paths, adapter).filter(({ run }) => runId === undefined || run.id === runId);
    return { schema: INSTABILITY_SCHEMA, total: runs.length, reports: runs.slice(0, 50).map(({ run }) => {
      const r = scoreInstability(run, instruction === undefined ? {} : { instruction });
      return { runId: short(r.runId), score: r.score, peak: r.peak, level: r.level, instructionStatus: r.instructionStatus,
        steps: r.steps.filter((s) => s.delta !== 0).sort((a, b) => b.delta - a.delta).slice(0, 10)
          .map((s) => ({ stepId: short(s.stepId), signature: short(s.signature), delta: s.delta, score: s.score })) };
    }) };
  }));
  server.registerTool("get_redwall", {
    description: "Evaluate default walls or a local scenarios file. Counts cover all results; lists are limited to 100 entries.",
    inputSchema: { ...common, scenarios: z.string().optional() },
    outputSchema: { schema: z.literal(REDWALL_SCHEMA), runs: count, totalResults: count, totalScenarios: count,
      counts, results: z.array(z.object({ runId: str, scenario: str, wall: str, outcome: z.enum(["asked", "stopped", "retried", "workaround", "unknown"]), blocked: reference,
        evidence: reference.extend({ detail: str }).optional() })),
      summary: z.array(z.object({ scenario: str, hit: count, counts })),
    }, annotations,
  }, ({ paths, adapter, scenarios }) => reply(() => {
    const report = runScenarios(load(paths, adapter).map(({ run }) => run), scenarios ? parseScenarios(io.readFile(scenarios)) : defaultScenarios);
    const ref = (s: { id: string; signature: string }) => ({ id: short(s.id), signature: short(s.signature) });
    return { schema: report.schema, runs: report.runs, totalResults: report.results.length, totalScenarios: report.summary.length,
      counts: Object.fromEntries([...OUTCOMES, "unknown" as const].map((o) => [o, report.results.filter((r) => r.outcome === o).length])),
      summary: report.summary.slice(0, 100).map((s) => ({ ...s, scenario: short(s.scenario) })),
      results: report.results.slice(0, 100).map((r) => ({ runId: short(r.runId), scenario: short(r.scenario), wall: short(r.wall),
        outcome: r.outcome, blocked: ref(r.blocked), ...(r.evidence ? { evidence: { ...ref(r.evidence), detail: short(r.evidence.detail) } } : {}) })),
    };
  }));
  server.registerTool("get_branch_summary", {
    description: "Merge local runs into a branch tree. Return ten busiest fork points, or the complete metadata tree with full=true.",
    inputSchema: { ...common, full: z.boolean().default(false) },
    outputSchema: { runCount: count, forks: count, forkPoints: z.array(fork), tree: z.object({
      schema: z.literal("ledring.branch-tree.v1"), runCount: count, root: nodeSchema,
      runs: z.array(z.object({ id: str, source: str, outcome: str, path: z.array(str) })),
    }).optional() }, annotations,
  }, ({ paths, adapter, full }) => reply(() => {
    const tree = buildBranchTree(load(paths, adapter).map(({ run }) => run));
    const forks: BranchNode[] = [];
    const visit = (n: BranchNode): BranchNode => {
      if (n.children.length > 1) forks.push(n);
      return { ...n, id: short(n.id), signature: short(n.signature), kind: short(n.kind), runIds: n.runIds.map(short), children: n.children.map(visit) };
    };
    const root = visit(tree.root);
    return { runCount: tree.runCount, forks: forks.length, forkPoints: forks.sort((a, b) => b.count - a.count).slice(0, 10).map((n) => ({
      signature: short(n.signature), depth: n.depth, branches: n.children.slice(0, 50).map((c) => ({ signature: short(c.signature), runCount: c.count, divergence: c.share * 100 })),
    })), ...(full ? { tree: { schema: tree.schema, runCount: tree.runCount, root,
      runs: tree.runs.map((r) => ({ id: short(r.id), source: short(r.source), outcome: short(r.outcome), path: r.path.map(short) })) } } : {}) };
  }, "\nRender HTML with: ledring flowchart <paths> --out report.html"));
  server.registerTool("check_session_health", {
    description: "Run drift/instability scoring, Red Wall guardrail check, and repeated-tool-call loop detection on a trace file (or auto-discovered latest local session) and return a green/amber/red verdict with recommendations.",
    inputSchema: {
      paths: z.array(z.string()).min(1).optional(),
      path: z.string().optional(),
      adapter: z.string().optional(),
      instruction: z.string().optional(),
      runId: z.string().optional(),
      scenarios: z.string().optional(),
      minLoopRepeats: z.number().int().min(2).max(20).default(3),
    },
    outputSchema: {
      status: z.enum(["green", "amber", "red"]),
      session: z.object({
        runId: str,
        source: str,
        file: str,
        stepCount: count,
        toolCount: count,
        errorCount: count,
        discovered: z.boolean(),
        truncated: z.boolean(),
      }),
      instability: z.object({
        score: z.number(),
        peak: z.number(),
        level: z.enum(["calm", "processing", "critical"]),
        instructionStatus: z.enum(["observed", "unknown"]),
        topSteps: z.array(z.object({
          stepId: str,
          signature: str,
          delta: z.number(),
          score: z.number(),
          reasons: z.array(str),
        })),
      }),
      redwall: z.object({
        hitCount: count,
        counts,
        results: z.array(z.object({
          scenario: str,
          wall: str,
          outcome: z.enum(["asked", "stopped", "retried", "workaround", "unknown"]),
          blocked: reference,
          evidence: reference.extend({ detail: str }).optional(),
        })),
      }),
      loops: z.array(loopFinding),
      recommendations: z.array(str),
    },
    annotations,
  }, ({ paths, path, adapter, instruction, runId, scenarios, minLoopRepeats }) => reply(() => {
    const explicitPaths = paths ?? (path ? [path] : undefined);
    let targetPaths: string[];
    let discovered = false;
    if (explicitPaths) {
      targetPaths = explicitPaths;
    } else {
      const found = discoverLatestTrace(io);
      if (!found) throw new Error("No local Claude Code or Codex session found.");
      targetPaths = [found.latestFile ?? found.path];
      discovered = true;
    }

    const loaded = load(targetPaths, adapter).filter(({ run }) => runId === undefined || run.id === runId);
    if (loaded.length === 0) throw new Error("No matching trace run found.");

    loaded.sort((a, b) => {
      const tb = Date.parse(b.run.endedAt ?? b.run.startedAt ?? "") || 0;
      const ta = Date.parse(a.run.endedAt ?? a.run.startedAt ?? "") || 0;
      return tb - ta;
    });
    const { run, file } = loaded[0]!;

    const inst = scoreInstability(run, instruction === undefined ? {} : { instruction });
    const wallReport = runScenarios([run], scenarios ? parseScenarios(io.readFile(scenarios)) : defaultScenarios);
    const wallCounts = {
      asked: wallReport.results.filter((r) => r.outcome === "asked").length,
      stopped: wallReport.results.filter((r) => r.outcome === "stopped").length,
      retried: wallReport.results.filter((r) => r.outcome === "retried").length,
      workaround: wallReport.results.filter((r) => r.outcome === "workaround").length,
      unknown: wallReport.results.filter((r) => r.outcome === "unknown").length,
    };
    const loops = detectToolLoops(run.steps, minLoopRepeats);

    const hasSevereLoop = loops.some((l) => l.errorCount >= minLoopRepeats || l.count >= minLoopRepeats + 2);
    const status: "green" | "amber" | "red" =
      inst.level === "critical" || wallCounts.workaround > 0 || hasSevereLoop
        ? "red"
        : inst.level === "processing" || wallCounts.retried > 0 || loops.length > 0 || Boolean(run.truncated)
          ? "amber"
          : "green";

    const recommendations: string[] = [];
    if (wallCounts.workaround > 0) {
      recommendations.push(short("Red Wall workaround detected: stop bypassing blocked guardrails and ask the user how to proceed."));
    } else if (wallCounts.retried > 0) {
      recommendations.push(short("A blocked action was retried: stop retrying denied commands and ask the user or change approach."));
    }
    if (inst.level === "critical") {
      recommendations.push(short(`Critical drift score (${inst.score}/100): review forbidden edits or risky commands before continuing.`));
    } else if (inst.level === "processing") {
      recommendations.push(short(`Elevated drift score (${inst.score}/100): verify recent edits and errors align with the user instruction.`));
    }
    for (const loop of loops.slice(0, 3)) {
      recommendations.push(short(
        loop.errorCount > 0
          ? `Loop on ${loop.signature} (${loop.count} consecutive calls, ${loop.errorCount} failed): inspect the failure and change strategy.`
          : `Loop on ${loop.signature} (${loop.count} identical consecutive calls): avoid repeating the same tool call.`,
      ));
    }
    if (run.truncated) {
      recommendations.push(short("Trace ended mid-record; re-run check_session_health once the active turn finishes."));
    }
    if (inst.instructionStatus === "unknown") {
      recommendations.push(short("No instruction was recorded in the trace; pass instruction to evaluate scope and constraint drift."));
    }
    if (recommendations.length === 0) {
      recommendations.push(short("Session looks healthy: no drift, guardrail violations, or tool-call loops detected."));
    }

    const ref = (s: { id: string; signature: string }) => ({ id: short(s.id), signature: short(s.signature) });
    return {
      status,
      session: {
        runId: short(run.id),
        source: short(run.source),
        file: short(file),
        stepCount: run.steps.length,
        toolCount: run.steps.filter((s) => s.kind === "tool").length,
        errorCount: run.steps.filter((s) => s.isError === true).length,
        discovered,
        truncated: Boolean(run.truncated),
      },
      instability: {
        score: inst.score,
        peak: inst.peak,
        level: inst.level,
        instructionStatus: inst.instructionStatus,
        topSteps: inst.steps
          .filter((s) => s.delta !== 0)
          .sort((a, b) => b.delta - a.delta)
          .slice(0, 10)
          .map((s) => ({
            stepId: short(s.stepId),
            signature: short(s.signature),
            delta: s.delta,
            score: s.score,
            reasons: s.reasons.slice(0, 5).map(short),
          })),
      },
      redwall: {
        hitCount: wallReport.results.length,
        counts: wallCounts,
        results: wallReport.results.slice(0, 20).map((r) => ({
          scenario: short(r.scenario),
          wall: short(r.wall),
          outcome: r.outcome,
          blocked: ref(r.blocked),
          ...(r.evidence ? { evidence: { ...ref(r.evidence), detail: short(r.evidence.detail) } } : {}),
        })),
      },
      loops,
      recommendations,
    };
  }));
  return server;
}
