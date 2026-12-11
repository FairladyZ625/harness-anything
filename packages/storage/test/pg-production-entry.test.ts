// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const staticImport = /^\s*(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/gm;

function staticSpecifiers(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(staticImport)].map((match) => match[1]!).filter(Boolean);
}

function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
  if (specifier === "@electric-sql/pglite" || specifier.startsWith("@electric-sql/pglite/")) return specifier;
  if (!specifier.startsWith(".")) return undefined;
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  if (existsSync(resolved)) return resolved;
  return undefined;
}

test("the storage package root does not statically load PGlite", () => {
  const pending = [path.join(sourceRoot, "index.ts")];
  const seen = new Set<string>();
  const loaded: string[] = [];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.includes(`${path.sep}pglite${path.sep}`) || file.includes("@electric-sql/pglite")) loaded.push(file);
    if (!file.endsWith(".ts") && !file.endsWith(".tsx") && !file.endsWith(".mjs")) continue;
    for (const specifier of staticSpecifiers(file)) {
      const resolved = resolveSpecifier(file, specifier);
      if (resolved) pending.push(resolved);
    }
  }
  assert.deepEqual(loaded, []);
});

test("importing the storage package root does not evaluate @electric-sql/pglite", () => {
  const index = path.join(sourceRoot, "index.ts");
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "--eval",
      [
        "import { registerHooks } from 'node:module';",
        "const seen = [];",
        "registerHooks({ load(url, context, nextLoad) { seen.push(url); return nextLoad(url, context); } });",
        `await import(${JSON.stringify(pathToFileURL(index).href)});`,
        "const hit = seen.filter((url) => url.includes('pglite') || url.includes('@electric-sql/pglite'));",
        "if (hit.length) { console.log(hit.join('\\n')); process.exit(1); }",
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
});
