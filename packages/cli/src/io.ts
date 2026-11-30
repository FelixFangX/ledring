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
  const home = process.env.HOME?.trim() || homedir();
  return join(home, ".claude", "projects");
}

/**
 * Find the most recently modified Claude Code project directory under
 * `~/.claude/projects/` (or `$LEDRING_CLAUDE_DIR` / `baseDir`) containing at least
 * one `.jsonl` trace file. Returns `null` if none exist.
 */
export function discoverLatestClaudeProject(baseDir?: string): string | null {
  const projectsRoot = resolveClaudeProjectsRoot(baseDir);
  let entries: string[];
  try {
    if (!statSync(projectsRoot).isDirectory()) return null;
    entries = readdirSync(projectsRoot);
  } catch {
    return null;
  }

  let best: { path: string; name: string; mtimeMs: number } | null = null;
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
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      try {
        const st = statSync(join(dir, file));
        if (st.isFile() && st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
    }

    if (latestMtimeMs < 0) continue;
    if (!best || latestMtimeMs > best.mtimeMs || (latestMtimeMs === best.mtimeMs && name > best.name)) {
      best = { path: dir, name, mtimeMs: latestMtimeMs };
    }
  }

  return best?.path ?? null;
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
};
