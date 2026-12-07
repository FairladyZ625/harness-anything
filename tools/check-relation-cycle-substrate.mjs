#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { listWorktreeFiles } from "./gates/git.mjs";
import { readTextCachedSync } from "./gates/shared-scan-context.mjs";

const canonicalPath = "packages/kernel/src/domain/relation-cycle.ts";
const canonicalFunction = "findRelationCycleWitnesses";
const sourceFilePattern = /\.(?:ts|tsx|mts|js|jsx|mjs)$/u;

export function checkRelationCycleSubstrate(root = process.cwd()) {
  const findings = [];
  const canonicalText = readTextCachedSync(path.join(root, canonicalPath));
  const canonicalDefinitions = countMatches(
    canonicalText,
    new RegExp(`\\bexport\\s+function\\s+${canonicalFunction}\\s*\\([^)]*\\)[^{]*\\{`, "gu"),
  );
  if (canonicalDefinitions !== 1) {
    findings.push(
      `${canonicalPath}: expected exactly one exported ${canonicalFunction} definition, found ${canonicalDefinitions}`,
    );
  }

  for (const rel of listWorktreeFiles(root, ["packages", "tools"]).filter((file) => sourceFilePattern.test(file))) {
    if (rel === canonicalPath || isTestOrFixturePath(rel)) continue;
    const text = readTextCachedSync(path.join(root, rel));
    if (!hasEntityRelationCycleResponsibility(text)) continue;
    if (!looksLikeCycleImplementation(text)) continue;
    if (text.includes(canonicalFunction)) continue;
    findings.push(
      `${rel}: entity relation cycle detection must delegate to ${canonicalPath}#${canonicalFunction}, not implement a second DFS substrate`,
    );
  }
  return findings;
}

export function main() {
  const findings = checkRelationCycleSubstrate();
  if (findings.length > 0) {
    console.error("Relation cycle substrate check failed:");
    for (const finding of findings) console.error(`- ${finding}`);
    return 1;
  }
  console.log(
    `Relation cycle substrate check passed (${canonicalPath}#${canonicalFunction} is the single entity-relation cycle substrate).`,
  );
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}

function hasEntityRelationCycleResponsibility(text) {
  return /\b(?:RelationGraphEdgeRow|EntityRelationRecord|relationType|sourceRef|targetRef)\b/u.test(text);
}

function looksLikeCycleImplementation(text) {
  return (
    /\b(?:detect|find|assert)[A-Za-z0-9_]*Cycle[A-Za-z0-9_]*\s*\(/u.test(text) &&
    /\bvisiting\s*=\s*new\s+Set\b/u.test(text) &&
    /\bvisited\s*=\s*new\s+Set\b/u.test(text) &&
    /\b(?:stack|pathStack)\s*=\s*\[\]/u.test(text) &&
    /\bfunction\s+visit\s*\(/u.test(text)
  );
}

function isTestOrFixturePath(rel) {
  return /(?:^|\/)(?:__fixtures__|fixtures|test|tests)\//u.test(rel) || /\.test\.[cm]?[jt]s$/u.test(rel);
}

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length;
}
