import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface IO {
  out(text: string): void;
  err(text: string): void;
  readFile(path: string): string;
  writeFile(path: string, text: string): void;
  /** Expand directories into the trace files they contain. */
  expand(paths: string[]): string[];
  /** Discover the most recently modified Claude Code project directory with `.jsonl` files. */
  discoverClaudeProject?: () => string | null;
  /** Discover the most recently modified Codex CLI session `.jsonl` file. */
  discoverCodexSession?: () => string | null;
}

export interface DiscoveredSession {
  /** Directory (Claude Code project) or file (Codex session) to inspect. */
  path: string;
  /** Most recently modified `.jsonl` file within the discovered location. */
  latestFile: string;
  source: "claude-code" | "codex";
  mtimeMs: number;
}

function resolveHome(): string {
  return process.env.HOME?.trim() || homedir();
}

function resolveClaudeProjectsRoot(baseDir?: string): string {
  if (baseDir) return baseDir;
  const envDir = process.env.LEDRING_CLAUDE_DIR?.trim();
  if (envDir) {
    const nested = join(envDir, "projects");
    try {
      if (statSync(nested).isDirectory()) return nested;
    } catch {
      // Fall through and treat envDir itself as the projects directory.
    }
    return envDir;
  }
  return join(resolveHome(), ".claude", "projects");
}

function resolveCodexSessionsRoot(baseDir?: string): string {
  if (baseDir) return baseDir;
  const envDir = process.env.LEDRING_CODEX_DIR?.trim();
  if (envDir) {
    const nested = join(envDir, "sessions");
    try {
      if (statSync(nested).isDirectory()) return nested;
    } catch {
      // Fall through and treat envDir itself as the sessions directory.
    }
    return envDir;
  }
  return join(resolveHome(), ".codex", "sessions");
}

function discoverLatestClaudeDetails(baseDir?: string): DiscoveredSession | null {
  const projectsRoot = resolveClaudeProjectsRoot(baseDir);
  let entries: string[];
  try {
    if (!statSync(projectsRoot).isDirectory()) return null;
    entries = readdirSync(projectsRoot);
  } catch {
    return null;
  }

  let best: { path: string; name: string; latestFile: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    const dir = join(projectsRoot, name);
    let files: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }

    let latestMtimeMs = -1;
    let latestFile = "";
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const full = join(dir, file);
      try {
        const st = statSync(full);
        if (st.isFile() && (st.mtimeMs > latestMtimeMs || (st.mtimeMs === latestMtimeMs && full > latestFile))) {
          latestMtimeMs = st.mtimeMs;
          latestFile = full;
        }
      } catch {
        continue;
      }
    }

    if (latestMtimeMs < 0) continue;
    if (!best || latestMtimeMs > best.mtimeMs || (latestMtimeMs === best.mtimeMs && name > best.name)) {
      best = { path: dir, name, latestFile, mtimeMs: latestMtimeMs };
    }
  }

  return best ? { path: best.path, latestFile: best.latestFile, source: "claude-code", mtimeMs: best.mtimeMs } : null;
}

function discoverLatestCodexDetails(baseDir?: string): DiscoveredSession | null {
  const sessionsRoot = resolveCodexSessionsRoot(baseDir);
  try {
    if (!statSync(sessionsRoot).isDirectory()) return null;
  } catch {
    return null;
  }

  const state: { best: { path: string; mtimeMs: number } | null } = { best: null };
  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile() && name.endsWith(".jsonl")) {
          if (!state.best || st.mtimeMs > state.best.mtimeMs || (st.mtimeMs === state.best.mtimeMs && full > state.best.path)) {
            state.best = { path: full, mtimeMs: st.mtimeMs };
          }
        }
      } catch {
        continue;
      }
    }
  };

  walk(sessionsRoot, 0);
  return state.best ? { path: state.best.path, latestFile: state.best.path, source: "codex", mtimeMs: state.best.mtimeMs } : null;
}

/**
 * Find the most recently modified Claude Code project directory under
 * `~/.claude/projects/` (or `$LEDRING_CLAUDE_DIR` / `baseDir`) containing at least
 * one `.jsonl` trace file. Returns `null` if none exist.
 */
export function discoverLatestClaudeProject(baseDir?: string): string | null {
  return discoverLatestClaudeDetails(baseDir)?.path ?? null;
}

/**
 * Find the most recently modified Codex CLI session `.jsonl` file under
 * `~/.codex/sessions/` (or `$LEDRING_CODEX_DIR` / `baseDir`). Returns `null` if none exist.
 */
export function discoverLatestCodexSession(baseDir?: string): string | null {
  return discoverLatestCodexDetails(baseDir)?.path ?? null;
}

/**
 * Find the most recently modified local session across `~/.claude/projects/` and `~/.codex/sessions/`.
 * When only one of `$LEDRING_CLAUDE_DIR` or `$LEDRING_CODEX_DIR` is set, only that source is scanned.
 */
export function discoverLatestSession(): DiscoveredSession | null {
  const hasClaudeEnv = Boolean(process.env.LEDRING_CLAUDE_DIR?.trim());
  const hasCodexEnv = Boolean(process.env.LEDRING_CODEX_DIR?.trim());

  const claude = !hasCodexEnv || hasClaudeEnv ? discoverLatestClaudeDetails() : null;
  const codex = !hasClaudeEnv || hasCodexEnv ? discoverLatestCodexDetails() : null;

  if (claude && codex) {
    return codex.mtimeMs > claude.mtimeMs ? codex : claude;
  }
  return claude ?? codex;
}

function latestJsonlInPath(target: string): { file: string; mtimeMs: number } | null {
  try {
    const st = statSync(target);
    if (st.isFile()) return { file: target, mtimeMs: st.mtimeMs };
    if (!st.isDirectory()) return null;
    let best: { file: string; mtimeMs: number } | null = null;
    for (const name of readdirSync(target)) {
      if (!/\.(jsonl|json)$/.test(name)) continue;
      const full = join(target, name);
      try {
        const fst = statSync(full);
        if (fst.isFile() && (!best || fst.mtimeMs > best.mtimeMs || (fst.mtimeMs === best.mtimeMs && full > best.file))) {
          best = { file: full, mtimeMs: fst.mtimeMs };
        }
      } catch {
        continue;
      }
    }
    return best;
  } catch {
    return null;
  }
}

/**
 * Discover the latest trace location respecting optional `IO` overrides for deterministic tests.
 */
export function discoverLatestTrace(io: IO): { path: string; latestFile?: string; source: "claude-code" | "codex" } | null {
  const customClaude = io.discoverClaudeProject !== undefined && io.discoverClaudeProject !== nodeIO.discoverClaudeProject;
  const customCodex = io.discoverCodexSession !== undefined && io.discoverCodexSession !== nodeIO.discoverCodexSession;

  if (!customClaude && !customCodex) {
    return discoverLatestSession();
  }

  const claudePath = customClaude ? io.discoverClaudeProject!() : null;
  const codexPath = customCodex ? io.discoverCodexSession!() : null;

  if (claudePath && codexPath) {
    const claudeLatest = latestJsonlInPath(claudePath);
    const codexLatest = latestJsonlInPath(codexPath);
    if (codexLatest && (!claudeLatest || codexLatest.mtimeMs > claudeLatest.mtimeMs)) {
      return { path: codexPath, latestFile: codexLatest.file, source: "codex" };
    }
    return { path: claudePath, ...(claudeLatest ? { latestFile: claudeLatest.file } : {}), source: "claude-code" };
  }
  if (claudePath) {
    const latest = latestJsonlInPath(claudePath);
    return { path: claudePath, ...(latest ? { latestFile: latest.file } : {}), source: "claude-code" };
  }
  if (codexPath) {
    const latest = latestJsonlInPath(codexPath);
    return { path: codexPath, ...(latest ? { latestFile: latest.file } : {}), source: "codex" };
  }
  return null;
}

export const nodeIO: IO = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  readFile: (p) => readFileSync(p, "utf8"),
  writeFile: (p, t) => writeFileSync(p, t),
  expand: (paths) =>
    paths.flatMap((p) =>
      statSync(p).isDirectory()
        ? readdirSync(p).filter((f) => /\.(jsonl|json)$/.test(f)).sort().map((f) => join(p, f))
        : [resolve(p)],
    ),
  discoverClaudeProject: () => discoverLatestClaudeProject(),
  discoverCodexSession: () => discoverLatestCodexSession(),
};
