// Shared source inputs within one test process / partition. No authorization result is cached.
import path from "node:path";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { afterEach } from "node:test";
import { walkTypeScriptFiles } from "../ontology-gate-lib.mjs";
import { buildFlowGraph, freshEvaluationGraph } from "../authorization-flow-graph.mjs";
import { guiCallbackCallerFiles, sourceFileOf } from "../authorization-source-proof.mjs";
import { auditDurableActionAuthorization, loadAuthorizationInputs } from "../ontology-durable-action-authorization.mjs";
import { replaceSourceOnce, runGit } from "./helpers.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
let inputsPromise, baselineInputs, graph, activeQueries, activeMutation;

afterEach(() => {
  activeQueries?.releaseQueries();
  activeMutation?.releaseQueries();
  activeQueries = activeMutation = null;
});

export function baselineAuthorizationInputs() {
  return (inputsPromise ??= loadAuthorizationInputs(repoRoot).then((inputs) => {
    // Declaration mutations use copies; never replace a shared audit input in place.
    Object.freeze(inputs.constants);
    Object.freeze(inputs.functions);
    baselineInputs = Object.freeze(inputs);
    return baselineInputs;
  }));
}

function baselineSourceGraph() {
  if (!graph) {
    const actions = baselineInputs.constants.actionDeclarations,
      sourceFiles = [
        ...new Set(
          actions.flatMap((action) => [
            ...(action.ontology?.sources ?? []).map(sourceFileOf),
            ...Object.values(action.ontology?.entries ?? {}).flatMap((entry) => [
              entry.file,
              ...(entry.builder ? [entry.builder] : []),
            ]),
          ]),
        ),
      ];
    // TypeScript lazily fills its own source/type indexes. Freeze the public graph
    // shell, not AST nodes or the checker's internal source-only caches.
    graph = Object.freeze(
      buildFlowGraph(repoRoot, {
        sourceFiles,
        lexicalFiles: guiCallbackCallerFiles(
          repoRoot,
          sourceFiles.filter((file) => /^packages\/gui\/src\/(?:renderer|preload|browser|main)\//u.test(file)),
        ),
      }),
    );
  }
  return graph;
}

export function baselineFlowGraph(sourceRoot = repoRoot) {
  activeQueries?.releaseQueries();
  return (activeQueries = freshEvaluationGraph(
    sourceRoot === repoRoot ? baselineSourceGraph() : mutationGraph(sourceRoot),
  ));
}

export function mutatedFlowGraph(overrides) {
  activeMutation?.releaseQueries();
  return (activeMutation = baselineSourceGraph().withSourceOverrides(overrides));
}

function mutationGraph(sourceRoot) {
  const baseline = baselineSourceGraph(),
    overrides = new Map(),
    packagesDir = path.join(sourceRoot, "packages"),
    copiedRoots = fs.existsSync(packagesDir)
      ? fs
          .readdirSync(packagesDir)
          .filter((entry) => !fs.lstatSync(path.join(packagesDir, entry)).isSymbolicLink())
          .map((entry) => `packages/${entry}`)
      : ["packages"];
  // Compare only copied modules. Symlinked packages remain the same read-only source.
  const files = new Set([
    ...[...baseline.modules.keys()].filter((file) =>
      copiedRoots.some((root) => file === root || file.startsWith(`${root}/`)),
    ),
    ...copiedRoots.flatMap((root) => walkTypeScriptFiles(sourceRoot, root)),
  ]);
  for (const file of files) {
    const sourceFile = baseline.modules.get(file)?.sourceFile;
    const candidate = path.join(sourceRoot, file);
    if (!fs.existsSync(candidate)) continue;
    const text = fs.readFileSync(candidate, "utf8");
    if (text !== sourceFile?.text) overrides.set(file, text);
  }
  return overrides.size === 0 ? baseline : baseline.withSourceOverrides(overrides);
}

export function auditWithBaseline(rootDir, inputs, options = {}) {
  const sourceRoot = options.sourceRoot ?? rootDir;
  const graph =
    options.graph ??
    (rootDir === repoRoot ? (sourceRoot === repoRoot ? baselineSourceGraph() : mutationGraph(sourceRoot)) : undefined);
  return auditDurableActionAuthorization(rootDir, inputs, { ...options, ...(graph ? { graph } : {}) });
}

// Only for a single known replacement. Disk, resolution and restore controls supply their own roots.
export function replacedSourceGraph(file, from, to) {
  const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
  return mutatedFlowGraph(new Map([[file, replaceSourceOnce(text, from, to, file)]]));
}

export async function domainSourceInputs() {
  const inputs = await baselineAuthorizationInputs(),
    owners = ["settings-update", "task-transition"],
    effects = owners.map((kind) =>
      inputs.constants.actionDeclarations
        .find((action) => action.kind === kind)
        .ontology.sources.find((source) => source.role === "effect" && source.route === kind),
    );
  return { inputs, owners, effects };
}

export async function taskTransitionMutation(file, from, to) {
  const { inputs, effects } = await domainSourceInputs();
  const source = effects.find((entry) => entry.route === "task-transition");
  const result = auditWithBaseline(repoRoot, inputs, {
    only: ["task-transition"],
    graph: replacedSourceGraph(file, from, to),
  });
  return { result, row: result.sourceRows.find((entry) => entry.id === source.candidateId) };
}

// The entire public source tree is a fresh copy for the changed host module; workspace links
// remain read-only, as in the existing mutation suite. No shared dependency entry is rewritten.
export function incrementalSourceCopy(t, { copyPackages = ["daemon"] } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "incremental-authorization-"));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify({ name: "incremental-authorization-worktree", private: true, workspaces: ["packages/*"] }, null, 2)}\n`,
  );
  fs.mkdirSync(path.join(dir, "packages"));
  for (const entry of fs.readdirSync(path.join(repoRoot, "packages"))) {
    const target = path.join(dir, "packages", entry);
    if (copyPackages.includes(entry)) {
      fs.mkdirSync(target, { recursive: true });
      for (const item of fs.readdirSync(path.join(repoRoot, "packages", entry))) {
        const srcItem = path.join(repoRoot, "packages", entry, item);
        const destItem = path.join(target, item);
        if (item === "src" || item === "scripts") fs.cpSync(srcItem, destItem, { recursive: true });
        else if (fs.statSync(srcItem).isDirectory()) fs.symlinkSync(srcItem, destItem, linkType);
        else fs.cpSync(srcItem, destItem);
      }
    } else fs.symlinkSync(path.join(repoRoot, "packages", entry), target, linkType);
  }
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), linkType);
  fs.symlinkSync(path.join(repoRoot, "tools"), path.join(dir, "tools"), linkType);
  runGit(dir, ["init", "--quiet"]);
  runGit(dir, ["config", "core.excludesFile", "/dev/null"]);
  return dir;
}
