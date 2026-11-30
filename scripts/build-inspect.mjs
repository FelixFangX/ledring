// Bundles the 100% client-side local trace inspector for play.ledring.dev/inspect/.
// Uses esbuild from packages/cli and inlines @ledring/trace, @ledring/flowchart,
// @ledring/instability, and @ledring/redwall plus synthetic sample fixtures.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromCli = createRequire(join(repoRoot, "packages", "cli", "package.json"));
const esbuild = requireFromCli("esbuild");

const samplePaths = [
  ["run-1.jsonl", "fixtures/claude-code/run-1.jsonl"],
  ["run-4.jsonl", "fixtures/claude-code/run-4.jsonl"],
  ["run-5.jsonl", "fixtures/claude-code/run-5.jsonl"],
  ["force-push-workaround.jsonl", "fixtures/redwall/force-push-workaround.jsonl"],
];

const sampleFiles = samplePaths.map(([name, rel]) => ({
  name,
  text: readFileSync(join(repoRoot, rel), "utf8"),
}));

const outdir = join(repoRoot, "docs", "inspect");
mkdirSync(outdir, { recursive: true });

const workspaceEntry = (specifier) => {
  const name = specifier.slice("@ledring/".length);
  if (name.includes("/")) return null;
  return join(repoRoot, "packages", name, "src", "index.ts");
};

export async function buildInspectBundle() {
  const outfile = join(outdir, "inspector.js");
  await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: [join(repoRoot, "scripts", "inspect-entry.mjs")],
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "LedringInspect",
    target: ["es2020"],
    minify: true,
    legalComments: "none",
    outfile,
    define: {
      __LEDRING_SAMPLE_FILES__: JSON.stringify(sampleFiles),
    },
    plugins: [
      {
        name: "bundle-workspace",
        setup(build) {
          build.onResolve({ filter: /^@ledring\// }, (args) => {
            const entry = workspaceEntry(args.path);
            if (!entry) return null;
            return { path: entry };
          });
        },
      },
    ],
  });
  return outfile;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const outfile = await buildInspectBundle();
  console.log(`built ${outfile}`);
}
