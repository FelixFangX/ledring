import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { discoverLatestClaudeProject, discoverLatestCodexSession, discoverLatestSession, run } from "@ledring/cli";
import { nodeIOForTest } from "./helpers.js";

const fixtures = fileURLToPath(new URL("../../../fixtures/", import.meta.url));

function makeTempProjectsRoot(): string {
  return mkdtempSync(join(tmpdir(), "ledring-autodiscover-"));
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

describe("discoverLatestClaudeProject", () => {
  it("picks the project directory with the most recently modified .jsonl file and ignores empty/non-jsonl dirs", () => {
    const root = makeTempProjectsRoot();
    const older = join(root, "-Users-dev-old-app");
    const newer = join(root, "-Users-dev-new-app");
    const empty = join(root, "-Users-dev-empty-app");
    mkdirSync(older);
    mkdirSync(newer);
    mkdirSync(empty);
    writeFileSync(join(root, "stray.jsonl"), "{}\n");

    const oldFile = join(older, "session-1.jsonl");
    const newFile = join(newer, "session-2.jsonl");
    const nonJsonl = join(empty, "notes.json");
    copyFileSync(join(fixtures, "claude-code/run-1.jsonl"), oldFile);
    copyFileSync(join(fixtures, "claude-code/run-2.jsonl"), newFile);
    writeFileSync(nonJsonl, "{}");

    utimesSync(oldFile, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
    utimesSync(newFile, new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));
    utimesSync(nonJsonl, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));

    expect(discoverLatestClaudeProject(root)).toBe(newer);
  });

  it("supports LEDRING_CLAUDE_DIR pointing to either .claude or .claude/projects", async () => {
    const claudeDir = makeTempProjectsRoot();
    const projectsDir = join(claudeDir, "projects");
    const proj = join(projectsDir, "-Users-dev-proj");
    mkdirSync(proj, { recursive: true });
    copyFileSync(join(fixtures, "claude-code/run-1.jsonl"), join(proj, "s1.jsonl"));

    await withEnv({ LEDRING_CLAUDE_DIR: claudeDir }, () => {
      expect(discoverLatestClaudeProject()).toBe(proj);
    });
    await withEnv({ LEDRING_CLAUDE_DIR: projectsDir }, () => {
      expect(discoverLatestClaudeProject()).toBe(proj);
    });
  });

  it("falls back to $HOME/.claude/projects when LEDRING_CLAUDE_DIR is unset", async () => {
    const fakeHome = makeTempProjectsRoot();
    const proj = join(fakeHome, ".claude", "projects", "-Users-dev-home-proj");
    mkdirSync(proj, { recursive: true });
    copyFileSync(join(fixtures, "claude-code/run-1.jsonl"), join(proj, "s1.jsonl"));

    await withEnv({ LEDRING_CLAUDE_DIR: undefined, HOME: fakeHome }, () => {
      expect(discoverLatestClaudeProject()).toBe(proj);
    });
  });

  it("returns null when the projects directory is missing or has no .jsonl sessions", () => {
    const empty = makeTempProjectsRoot();
    expect(discoverLatestClaudeProject(join(empty, "does-not-exist"))).toBeNull();
    expect(discoverLatestClaudeProject(empty)).toBeNull();
  });
});

describe("CLI zero-arg auto-discovery", () => {
  it("auto-discovers latest project for flowchart via LEDRING_CLAUDE_DIR and prints a stderr note", async () => {
    const claudeProjects = makeTempProjectsRoot();
    const proj = join(claudeProjects, "-Users-dev-login-app");
    mkdirSync(proj);
    copyFileSync(join(fixtures, "claude-code/run-1.jsonl"), join(proj, "run-1.jsonl"));
    copyFileSync(join(fixtures, "claude-code/run-4.jsonl"), join(proj, "run-4.jsonl"));

    const out = join(makeTempProjectsRoot(), "report.html");
    const io = nodeIOForTest();

    await withEnv({ LEDRING_CLAUDE_DIR: claudeProjects }, async () => {
      const code = await run(["flowchart", "--out", out], io);
      expect(code).toBe(0);
    });

    expect(io.stderr()).toContain("using latest Claude Code project");
    expect(io.stderr()).toContain(proj);
    expect(io.stdout()).toMatch(/2 runs/);
    expect(readFileSync(out, "utf8")).toContain("run-1.jsonl");
  });

  it("auto-discovers for instability, redwall, and inspect via IO injection", async () => {
    const claudeDir = join(fixtures, "claude-code");
    const redwallDir = join(fixtures, "redwall");

    const instIo = { ...nodeIOForTest(), discoverClaudeProject: () => claudeDir };
    expect(await run(["instability", "--json"], instIo)).toBe(0);
    expect(instIo.stderr()).toContain(claudeDir);
    expect(JSON.parse(instIo.stdout())).toHaveLength(6);

    const rwIo = { ...nodeIOForTest(), discoverClaudeProject: () => redwallDir };
    expect(await run(["redwall", "--json"], rwIo)).toBe(0);
    expect(rwIo.stderr()).toContain(redwallDir);
    expect(JSON.parse(rwIo.stdout()).schema).toBe("ledring.redwall.v1");

    const inspIo = { ...nodeIOForTest(), discoverClaudeProject: () => claudeDir };
    expect(await run(["inspect"], inspIo)).toBe(0);
    expect(inspIo.stderr()).toContain(claudeDir);
    expect(JSON.parse(inspIo.stdout())).toHaveLength(6);
  });

  it("does not print an auto-discovery note when explicit trace paths are provided", async () => {
    const io = { ...nodeIOForTest(), discoverClaudeProject: () => "/should/not/be/used" };
    expect(await run(["inspect", `${fixtures}claude-code/run-1.jsonl`], io)).toBe(0);
    expect(io.stderr()).toBe("");
  });

  it("exits cleanly with helpful usage when no Claude Code sessions exist", async () => {
    for (const cmd of ["flowchart", "instability", "redwall", "inspect"] as const) {
      const io = { ...nodeIOForTest(), discoverClaudeProject: () => null };
      const code = await run([cmd], io);
      expect(code).toBe(1);
      expect(io.stderr()).toContain(`Usage: ledring ${cmd} <traces...>`);
      expect(io.stderr()).toContain("~/.claude/projects/");
    }
  });
});

describe("discoverLatestCodexSession", () => {
  it("recursively picks the most recently modified .jsonl under YYYY/MM/DD and ignores non-jsonl files", () => {
    const root = makeTempProjectsRoot();
    const olderDir = join(root, "2026", "09", "30");
    const newerDir = join(root, "2026", "10", "02");
    mkdirSync(olderDir, { recursive: true });
    mkdirSync(newerDir, { recursive: true });

    const oldFile = join(olderDir, "rollout-old.jsonl");
    const newFile = join(newerDir, "rollout-new.jsonl");
    const ignoredJson = join(newerDir, "meta.json");
    copyFileSync(join(fixtures, "codex/rollout-session.jsonl"), oldFile);
    copyFileSync(join(fixtures, "codex/exec-json.jsonl"), newFile);
    writeFileSync(ignoredJson, "{}");

    utimesSync(oldFile, new Date("2026-09-30T10:00:00Z"), new Date("2026-09-30T10:00:00Z"));
    utimesSync(newFile, new Date("2026-10-02T10:00:00Z"), new Date("2026-10-02T10:00:00Z"));
    utimesSync(ignoredJson, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));

    expect(discoverLatestCodexSession(root)).toBe(newFile);
  });

  it("supports LEDRING_CODEX_DIR pointing to either .codex or .codex/sessions", async () => {
    const codexDir = makeTempProjectsRoot();
    const sessionsDir = join(codexDir, "sessions");
    const dayDir = join(sessionsDir, "2026", "10", "02");
    mkdirSync(dayDir, { recursive: true });
    const file = join(dayDir, "rollout-1.jsonl");
    copyFileSync(join(fixtures, "codex/rollout-session.jsonl"), file);

    await withEnv({ LEDRING_CODEX_DIR: codexDir }, () => {
      expect(discoverLatestCodexSession()).toBe(file);
    });
    await withEnv({ LEDRING_CODEX_DIR: sessionsDir }, () => {
      expect(discoverLatestCodexSession()).toBe(file);
    });
  });

  it("discovers ~/.codex/sessions under HOME and picks the newer between Claude Code and Codex", async () => {
    const fakeHome = makeTempProjectsRoot();
    const claudeProj = join(fakeHome, ".claude", "projects", "-Users-dev-app");
    const codexDay = join(fakeHome, ".codex", "sessions", "2026", "10", "02");
    mkdirSync(claudeProj, { recursive: true });
    mkdirSync(codexDay, { recursive: true });

    const claudeFile = join(claudeProj, "s1.jsonl");
    const codexFile = join(codexDay, "rollout-1.jsonl");
    copyFileSync(join(fixtures, "claude-code/run-1.jsonl"), claudeFile);
    copyFileSync(join(fixtures, "codex/rollout-session.jsonl"), codexFile);

    utimesSync(claudeFile, new Date("2026-10-01T10:00:00Z"), new Date("2026-10-01T10:00:00Z"));
    utimesSync(codexFile, new Date("2026-10-02T10:00:00Z"), new Date("2026-10-02T10:00:00Z"));

    await withEnv({ LEDRING_CLAUDE_DIR: undefined, LEDRING_CODEX_DIR: undefined, HOME: fakeHome }, () => {
      expect(discoverLatestCodexSession()).toBe(codexFile);
      expect(discoverLatestSession()).toMatchObject({ path: codexFile, latestFile: codexFile, source: "codex" });
    });

    utimesSync(claudeFile, new Date("2026-10-03T10:00:00Z"), new Date("2026-10-03T10:00:00Z"));
    await withEnv({ LEDRING_CLAUDE_DIR: undefined, LEDRING_CODEX_DIR: undefined, HOME: fakeHome }, () => {
      expect(discoverLatestSession()).toMatchObject({ path: claudeProj, latestFile: claudeFile, source: "claude-code" });
    });
  });

  it("auto-discovers a Codex session for CLI inspect and instability via LEDRING_CODEX_DIR", async () => {
    const codexDir = makeTempProjectsRoot();
    const dayDir = join(codexDir, "sessions", "2026", "10", "02");
    mkdirSync(dayDir, { recursive: true });
    const file = join(dayDir, "rollout-session.jsonl");
    copyFileSync(join(fixtures, "codex/rollout-session.jsonl"), file);

    const io = nodeIOForTest();
    await withEnv({ LEDRING_CLAUDE_DIR: undefined, LEDRING_CODEX_DIR: codexDir }, async () => {
      expect(await run(["inspect"], io)).toBe(0);
    });
    expect(io.stderr()).toContain("using latest Codex session");
    expect(io.stderr()).toContain(file);
    const runs = JSON.parse(io.stdout());
    expect(runs).toHaveLength(1);
    expect(runs[0].source).toBe("codex");
  });
});
