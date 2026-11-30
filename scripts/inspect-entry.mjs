import { buildBranchTree, renderHtml } from "@ledring/flowchart";
import { scoreInstability } from "@ledring/instability";
import { defaultScenarios, runScenarios } from "@ledring/redwall";
import { parseTrace } from "@ledring/trace";

const REVIEW_KINDS = new Set(["plan", "tool", "agent", "handoff", "human"]);
const PREVIEW = 280;

function clip(value) {
  if (value === undefined) return {};
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= PREVIEW ? { text } : { text: text.slice(0, PREVIEW), cut: true };
}

function mapFindings(list) {
  return list.map((finding) => ({
    status: finding.status,
    code: finding.code,
    text: finding.text,
    ...(finding.provenance ? { provenance: finding.provenance } : {}),
  }));
}

function reviewOf(runs, paths, reportsByRunId) {
  return runs.map((run) => {
    const report = reportsByRunId.get(run.id) ?? scoreInstability(run);
    const byStep = new Map(report.steps.map((step) => [step.stepId, step]));
    const shown = run.steps.filter((step) => REVIEW_KINDS.has(step.kind));
    const path = paths.get(run.id) ?? [];
    const steps = shown.map((step, index) => {
      const input = clip(step.input);
      const output = clip(step.output);
      const view = {
        stepId: step.id,
        ...(path[index + 1] ? { nodeId: path[index + 1] } : {}),
        signature: step.signature,
        kind: step.kind,
        findings: mapFindings(byStep.get(step.id)?.findings ?? []),
      };
      if (typeof step.isError === "boolean") view.isError = step.isError;
      if (step.decision) {
        view.decision = {
          verdict: step.decision.verdict,
          by: step.decision.by,
          ...(step.decision.reason ? { reason: step.decision.reason } : {}),
        };
      }
      if (step.nonExecution) view.nonExecution = step.nonExecution;
      if (step.startedAt) view.startedAt = step.startedAt;
      if (step.parentId) view.parentId = step.parentId;
      if (step.provenance) {
        view.provenance = {
          ...(step.provenance.file ? { file: step.provenance.file } : {}),
          ...(step.provenance.line ? { line: step.provenance.line } : {}),
          ...(step.provenance.eventId ? { eventId: step.provenance.eventId } : {}),
          ...(step.provenance.resultLine ? { resultLine: step.provenance.resultLine } : {}),
          ...(step.provenance.resultEventId ? { resultEventId: step.provenance.resultEventId } : {}),
        };
      }
      if (input.text !== undefined) view.inputPreview = input.text;
      if (input.cut) view.inputCut = true;
      if (output.text !== undefined) view.outputPreview = output.text;
      if (output.cut) view.outputCut = true;
      return view;
    });
    return {
      id: run.id,
      ...(run.truncated ? { truncated: true } : {}),
      instructionStatus: report.instructionStatus,
      omitted: run.steps.length - shown.length,
      ...(run.omittedSidechains ? { omittedSidechains: run.omittedSidechains } : {}),
      findings: mapFindings(report.findings),
      steps,
    };
  });
}

function countForks(node) {
  return (node.children.length > 1 ? 1 : 0) + node.children.reduce((acc, child) => acc + countForks(child), 0);
}

/**
 * Parse one or more local trace files in-browser and return the branch tree,
 * rendered self-contained HTML flowchart, instability reports, and Red Wall verdict.
 */
export function inspectTraces(files, opts = {}) {
  const runs = [];
  const errors = [];
  for (const file of files) {
    try {
      const parsed = parseTrace(file.text, { filename: file.name });
      runs.push(...parsed);
    } catch (error) {
      errors.push({
        file: file.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (runs.length === 0) {
    return {
      runs: [],
      errors,
      tree: null,
      forks: 0,
      flowchartHtml: "",
      instability: [],
      redwall: null,
    };
  }

  const tree = buildBranchTree(runs);
  const instability = runs.map((run) => scoreInstability(run));
  const reportsByRunId = new Map(instability.map((r) => [r.runId, r]));
  const pathMap = new Map(tree.runs.map((run) => [run.id, run.path]));
  const lang = opts.lang === "zh" ? "zh" : "en";
  const title = opts.title || (lang === "zh" ? "本地轨迹报告" : "Local trace report");
  const flowchartHtml = renderHtml(tree, {
    lang,
    title,
    review: reviewOf(runs, pathMap, reportsByRunId),
  });
  const redwall = runScenarios(runs, defaultScenarios);

  return {
    runs,
    errors,
    tree,
    forks: countForks(tree.root),
    flowchartHtml,
    instability,
    redwall,
  };
}

// Injected at build time by scripts/build-inspect.mjs from fixtures/.
/* global __LEDRING_SAMPLE_FILES__ */
export const SAMPLE_FILES = typeof __LEDRING_SAMPLE_FILES__ !== "undefined" ? __LEDRING_SAMPLE_FILES__ : [];
