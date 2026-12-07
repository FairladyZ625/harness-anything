// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("every production worktree remove command is enclosed by the node_modules cleanup boundary", () => {
  const files = execFileSync("git", ["ls-files", "-z", "packages", "tools"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(isProductionSource),
    unguarded = files.flatMap((file) =>
      findUnguardedRemovals(
        ts.createSourceFile(file, readFileSync(path.join(repositoryRoot, file), "utf8"), ts.ScriptTarget.Latest, true),
      ).map((call) => `${file}:${call.getStart()}`),
    );

  assert.deepEqual(unguarded, [], "route every Git worktree removal through removeWorktreeAfterNodeModulesCleanup");
});

test("the cleanup contract rejects a direct execFileSync worktree removal", () => {
  const source = ts.createSourceFile(
    "unsafe.mjs",
    "execFileSync('git', ['worktree', 'remove', '--force', cwd]);",
    ts.ScriptTarget.Latest,
    true,
  );

  assert.equal(findUnguardedRemovals(source).length, 1);
});

function isProductionSource(file: string): boolean {
  return (
    ((file.startsWith("packages/") && file.includes("/src/")) || file.startsWith("tools/")) &&
    /\.(?:mjs|js|ts)$/u.test(file) &&
    !file.includes("/test/") &&
    !/\.test\./u.test(file) &&
    !file.startsWith("tools/retro/")
  );
}

function findUnguardedRemovals(source: ts.SourceFile): ts.CallExpression[] {
  const unguarded: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isGitWorktreeRemoval(node) && !hasCleanupBoundary(node)) unguarded.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return unguarded;
}

function isGitWorktreeRemoval(call: ts.CallExpression): boolean {
  const name = callName(call.expression),
    strings: string[] = [];
  if (!["git", "reviewWorktreeGit", "output", "run", "execFileSync", "spawnSync"].includes(name)) return false;
  for (const argument of call.arguments) collectStrings(argument, strings);
  return strings.some((value, index) => value === "worktree" && strings[index + 1] === "remove");
}

function collectStrings(node: ts.Node, values: string[]): void {
  if (ts.isStringLiteralLike(node)) values.push(node.text);
  ts.forEachChild(node, (child) => collectStrings(child, values));
}

function callName(expression: ts.Expression): string {
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : ts.isIdentifier(expression)
      ? expression.text
      : "";
}

function hasCleanupBoundary(call: ts.CallExpression): boolean {
  for (let current: ts.Node | undefined = call.parent; current; current = current.parent) {
    if (!ts.isCallExpression(current) || callName(current.expression) !== "removeWorktreeAfterNodeModulesCleanup")
      continue;
    const callback = current.arguments[1];
    if (callback && callback.getStart() <= call.getStart() && callback.getEnd() >= call.getEnd()) return true;
  }
  return false;
}
