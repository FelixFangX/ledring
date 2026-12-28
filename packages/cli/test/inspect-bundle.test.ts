import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

interface InspectGlobal {
  LedringInspect: {
    SAMPLE_FILES: Array<{ name: string; text: string }>;
    inspectTraces: (
      files: Array<{ name: string; text: string }>,
      opts?: { lang?: "en" | "zh"; title?: string },
    ) => {
      runs: Array<{ id: string }>;
      errors: Array<{ file: string; message: string }>;
      tree: { schema: string; runCount: number } | null;
      forks: number;
      flowchartHtml: string;
      instability: Array<{ runId: string; score: number; level: string }>;
      redwall: { schema: string; results: Array<{ scenario: string; outcome: string }> } | null;
    };
  };
}

function loadBundle(): InspectGlobal["LedringInspect"] {
  const code = readFileSync(`${root}docs/inspect/inspector.js`, "utf8");
  const ctx: Record<string, unknown> = {};
  vm.runInNewContext(code, ctx);
  return (ctx as unknown as InspectGlobal).LedringInspect;
}

describe("docs/inspect client-side bundle", () => {
  it("parses embedded sample traces offline into flowchart, instability, and Red Wall verdicts", () => {
    const api = loadBundle();
    expect(api.SAMPLE_FILES.length).toBeGreaterThanOrEqual(4);

    const res = api.inspectTraces(api.SAMPLE_FILES, { lang: "en", title: "Sample" });
    expect(res.errors).toEqual([]);
    expect(res.runs).toHaveLength(4);
    expect(res.tree?.schema).toBe("ledring.branch-tree.v1");
    expect(res.forks).toBeGreaterThan(0);
    expect(res.flowchartHtml).toContain("<!doctype html>");
    expect(res.flowchartHtml).toContain("Sample");
    expect(res.instability).toHaveLength(4);
    expect(res.redwall?.schema).toBe("ledring.redwall.v1");
    expect(res.redwall?.results.some((r) => r.outcome === "workaround")).toBe(true);
  });

  it("supports OTel GenAI JSON and Chinese flowchart chrome, and reports invalid files cleanly", () => {
    const api = loadBundle();
    const otel = readFileSync(`${root}fixtures/otel/weather-agent.otlp.json`, "utf8");
    const res = api.inspectTraces(
      [
        { name: "weather-agent.otlp.json", text: otel },
        { name: "bad.txt", text: "not a trace" },
      ],
      { lang: "zh" },
    );
    expect(res.runs).toHaveLength(4);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]?.file).toBe("bad.txt");
    expect(res.flowchartHtml).toContain('lang="zh-CN"');
  });

  it("parses OpenAI Codex CLI rollout session and codex exec --json JSONL traces in-browser", () => {
    const api = loadBundle();
    const rollout = readFileSync(`${root}fixtures/codex/rollout-session.jsonl`, "utf8");
    const execJson = readFileSync(`${root}fixtures/codex/exec-json.jsonl`, "utf8");
    const res = api.inspectTraces(
      [
        { name: "rollout-session.jsonl", text: rollout },
        { name: "exec-json.jsonl", text: execJson },
      ],
      { lang: "en", title: "Codex traces" },
    );
    expect(res.errors).toEqual([]);
    expect(res.runs).toHaveLength(2);
    expect(res.tree?.schema).toBe("ledring.branch-tree.v1");
    expect(res.flowchartHtml).toContain("<!doctype html>");
    expect(res.flowchartHtml).toContain("Codex traces");
    expect(res.instability).toHaveLength(2);
    expect(res.redwall?.schema).toBe("ledring.redwall.v1");
  });
});
