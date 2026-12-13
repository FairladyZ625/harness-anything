#!/usr/bin/env node
/**
 * Workspace C4 DAG, runtime import-cycle, and layer boundary gate backed by `dependency-cruiser`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function resolveDepcruiseBin(rootDir) {
  for (const base of [rootDir, path.resolve(import.meta.dirname, "../..")]) {
    const candidate = path.join(base, "node_modules/dependency-cruiser/bin/dependency-cruiser.mjs");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function collectCruiseTargets(rootDir) {
  const targets = [];
  const packagesDir = path.join(rootDir, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `packages/${entry.name}/src`;
      if (existsSync(path.join(rootDir, srcRel))) targets.push(srcRel);
    }
  }
  if (existsSync(path.join(rootDir, "tools"))) targets.push("tools");
  return targets;
}

export function runDepcruiseCheck(
  rootDir = process.cwd(),
  { config = ".dependency-cruiser.cjs", useCache = true } = {},
) {
  const bin = resolveDepcruiseBin(rootDir);
  if (!bin) throw new Error("dependency-cruiser binary not found in node_modules");
  const targets = collectCruiseTargets(rootDir);
  if (targets.length === 0) return { ok: true, output: "No targets to cruise." };
  const args = [bin, "--config", config];
  if (useCache && existsSync(path.join(rootDir, "node_modules"))) {
    args.push("--cache", "node_modules/.cache/dependency-cruiser");
  }
  args.push(...targets);
  const result = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, status: result.status ?? 1, output };
}

export function main(argv = process.argv.slice(2)) {
  const rootArg = argv.find((a) => !a.startsWith("--"));
  const rootDir = path.resolve(rootArg ?? process.cwd());
  const useCache = !argv.includes("--no-cache");
  const res = runDepcruiseCheck(rootDir, { useCache });
  if (res.output) {
    if (res.ok) console.log(res.output);
    else console.error(res.output);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
