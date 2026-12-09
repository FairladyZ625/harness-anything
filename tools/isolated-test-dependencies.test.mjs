// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  browserRuntimeEnabled,
  cacheLimitBytes,
  dependencyInputs,
  installRuntimeDownloads,
  prepareDependencies,
  treeBytes,
} from "./isolated-test-dependencies.mjs";

function fixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-dependency-cache-"));
  const cache = path.join(root, "cache");
  function workspace(name) {
    const dir = path.join(root, name);
    mkdirSync(path.join(dir, "packages", "local"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", workspaces: ["packages/*"] }));
    writeFileSync(
      path.join(dir, "packages/local/package.json"),
      JSON.stringify({ name: "local", scripts: { prepare: "compile current source" } }),
    );
    writeFileSync(
      path.join(dir, "package-lock.json"),
      JSON.stringify({ packages: { "": {}, "packages/local": {}, "node_modules/external": {} } }),
    );
    return dir;
  }
  try {
    return run({ root, cache, workspace });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function install(root, args) {
  if (args[0] === "ci") {
    mkdirSync(path.join(root, "node_modules"));
    writeFileSync(path.join(root, "node_modules/value"), "installed");
    symlinkSync(
      path.join(root, "packages/local"),
      path.join(root, "node_modules/local"),
      process.platform === "win32" ? "junction" : "dir",
    );
    mkdirSync(path.join(root, "packages/local/node_modules"));
    writeFileSync(path.join(root, "packages/local/node_modules/nested"), "nested dependency");
    mkdirSync(path.join(root, ".test-runtime/playwright/chromium-1234"), { recursive: true });
    writeFileSync(path.join(root, ".test-runtime/playwright/chromium-1234/marker"), "runtime");
  }
  writeFileSync(path.join(root, "packages/local/output"), readFileSync(path.join(root, "packages/local/source")));
}

test("cache copies isolate dependency writes, rebase workspace links and rebuild current source", () =>
  fixture(({ cache, workspace }) => {
    const first = workspace("first"),
      second = workspace("second");
    writeFileSync(path.join(first, "packages/local/source"), "first source");
    writeFileSync(path.join(second, "packages/local/source"), "second source");
    const calls = [];
    const record = (root, args) => {
      calls.push(args);
      install(root, args);
    };
    prepareDependencies(first, cache, record);
    writeFileSync(path.join(first, "node_modules/value"), "mutated by first test");
    writeFileSync(path.join(first, "packages/local/node_modules/nested"), "mutated nested");
    prepareDependencies(second, cache, record);
    assert.equal(readFileSync(path.join(second, "node_modules/value"), "utf8"), "installed");
    assert.equal(readFileSync(path.join(second, "packages/local/node_modules/nested"), "utf8"), "nested dependency");
    assert.equal(
      realpathSync(path.join(second, "node_modules/local")),
      realpathSync(path.join(second, "packages/local")),
    );
    assert.equal(readFileSync(path.join(second, "packages/local/output"), "utf8"), "second source");
    assert.deepEqual(calls, [
      ["ci", "--no-audit", "--no-fund"],
      ["run", "prepare", "--workspace", "packages/local", "--ignore-scripts"],
    ]);
    assert.ok(treeBytes(path.join(cache, "current")) < cacheLimitBytes);
  }));

test("lock, manifest, runtime and effective npm configuration select distinct installations", () =>
  fixture(({ workspace }) => {
    const root = workspace("source");
    const key = () => dependencyInputs(root, ["linux", "arm64", "24", "11"], { omit: [] }).key;
    const original = key();
    assert.notEqual(dependencyInputs(root, ["win32", "x64", "24", "11"], { omit: [] }).key, original);
    assert.notEqual(dependencyInputs(root, ["linux", "arm64", "24", "11"], { omit: ["dev"] }).key, original);
    writeFileSync(path.join(root, "packages/local/package.json"), '{"name":"changed"}');
    assert.notEqual(key(), original);
    const manifestKey = key();
    writeFileSync(
      path.join(root, "package-lock.json"),
      '{"packages":{"":{},"packages/local":{},"node_modules/new":{}}}',
    );
    assert.notEqual(key(), manifestKey);
  }));

test("failed installs surface unchanged and a later owner discards partial publication", () =>
  fixture(({ cache, workspace }) => {
    const root = workspace("source");
    writeFileSync(path.join(root, "packages/local/source"), "source");
    const failure = new Error("install failed");
    assert.throws(
      () =>
        prepareDependencies(root, cache, () => {
          throw failure;
        }),
      (error) => error === failure,
    );
    assert.equal(existsSync(path.join(cache, "current")), false);
    mkdirSync(path.join(cache, "pending"), { recursive: true });
    writeFileSync(path.join(cache, "pending/stale"), "partial");
    prepareDependencies(root, cache, install);
    assert.equal(existsSync(path.join(cache, "pending")), false);
    assert.equal(existsSync(path.join(cache, "current/stale")), false);
  }));

async function waitForFile(file, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} did not appear within ${deadlineMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function spawnCreator(cache, code, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, cache], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.on("error", reject);
    child.on("close", resolve);
  });
}

test("concurrent creators install independently; publication stays single-winner", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-cache-concurrent-"));
  try {
    const cache = path.join(root, "cache");
    const module = new URL("./isolated-test-dependencies.mjs", import.meta.url).href;
    const workspaces = ["one", "two"].map((name) => {
      const dir = path.join(root, name);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "package.json"), '{"name":"fixture"}');
      writeFileSync(path.join(dir, "package-lock.json"), '{"packages":{"":{}}}');
      return dir;
    });
    // Both children record the install and stop inside it until released, so
    // both installs provably overlap before either can publish a generation.
    const gatedCreator = (gate, release) =>
      `import {prepareDependencies} from ${JSON.stringify(module)}; import {mkdirSync,writeFileSync,appendFileSync,existsSync} from 'node:fs'; import path from 'node:path'; prepareDependencies(process.argv[1],process.argv[2],(root,args)=>{appendFileSync(path.join(process.argv[2],'installs'),args[0]+'\\n'); appendFileSync(path.join(process.argv[2],${JSON.stringify(gate)}),''); const latch=new Int32Array(new SharedArrayBuffer(4)); const deadline=Date.now()+60000; while (!existsSync(path.join(process.argv[2],${JSON.stringify(release)})) && Date.now()<deadline) Atomics.wait(latch,0,0,25); mkdirSync(path.join(root,'node_modules')); writeFileSync(path.join(root,'node_modules/value'),'installed');});`;
    const gates = [
      ["gate-one", "release-one"],
      ["gate-two", "release-two"],
    ];
    const exits = [];
    const running = workspaces.map((dir, index) =>
      spawnCreator(cache, gatedCreator(...gates[index]), dir).then((code) => exits.push(code)),
    );
    for (const [gate] of gates) await waitForFile(path.join(cache, gate));
    for (const [, release] of gates) writeFileSync(path.join(cache, release), "");
    await Promise.all(running);
    assert.deepEqual(exits, [0, 0]);
    assert.equal(readFileSync(path.join(cache, "installs"), "utf8"), "ci\nci\n");
    assert.equal(readFileSync(path.join(workspaces[1], "node_modules/value"), "utf8"), "installed");
    const third = path.join(root, "three");
    mkdirSync(third);
    writeFileSync(path.join(third, "package.json"), '{"name":"new-generation"}');
    writeFileSync(path.join(third, "package-lock.json"), '{"packages":{"":{}}}');
    const plainCreator = `import {prepareDependencies} from ${JSON.stringify(module)}; import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs'; import path from 'node:path'; prepareDependencies(process.argv[1],process.argv[2],(root,args)=>{appendFileSync(path.join(process.argv[2],'installs'),args[0]+'\\n'); mkdirSync(path.join(root,'node_modules')); writeFileSync(path.join(root,'node_modules/value'),'installed');});`;
    assert.equal(await spawnCreator(cache, plainCreator, third), 0);
    assert.equal(readFileSync(path.join(cache, "installs"), "utf8"), "ci\nci\nci\n");
    assert.equal(readFileSync(path.join(workspaces[0], "node_modules/value"), "utf8"), "installed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("warm preparation completes while a cold preparation is still installing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-cache-parallel-"));
  try {
    const cache = path.join(root, "cache");
    const module = new URL("./isolated-test-dependencies.mjs", import.meta.url).href;
    const warm = path.join(root, "warm"),
      cold = path.join(root, "cold");
    for (const [dir, manifest] of [
      [warm, '{"name":"warm"}'],
      [cold, '{"name":"cold"}'],
    ]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "package.json"), manifest);
      writeFileSync(path.join(dir, "package-lock.json"), '{"packages":{"":{}}}');
    }
    const install = (workspaceRoot) => {
      mkdirSync(path.join(workspaceRoot, "node_modules"), { recursive: true });
      writeFileSync(path.join(workspaceRoot, "node_modules/value"), "installed");
      mkdirSync(path.join(workspaceRoot, ".test-runtime/playwright/chromium-1234"), { recursive: true });
      writeFileSync(path.join(workspaceRoot, ".test-runtime/playwright/chromium-1234/marker"), "runtime");
    };
    prepareDependencies(warm, cache, install);
    const warmKey = readFileSync(path.join(cache, "current/key"), "utf8");
    // The cold preparation holds a different generation key and stops inside
    // its install until released; the warm one must not wait behind it.
    const coldCreator = `import {prepareDependencies} from ${JSON.stringify(module)}; import {mkdirSync,writeFileSync,appendFileSync,existsSync} from 'node:fs'; import path from 'node:path'; prepareDependencies(process.argv[1],process.argv[2],(root,args)=>{if (args[0] !== 'ci') return; appendFileSync(path.join(process.argv[2],'cold-entered'),''); const latch=new Int32Array(new SharedArrayBuffer(4)); const deadline=Date.now()+60000; while (!existsSync(path.join(process.argv[2],'cold-release')) && Date.now()<deadline) Atomics.wait(latch,0,0,25); mkdirSync(path.join(root,'node_modules')); writeFileSync(path.join(root,'node_modules/value'),'installed'); mkdirSync(path.join(root,'.test-runtime/playwright/chromium-1234'),{recursive:true}); writeFileSync(path.join(root,'.test-runtime/playwright/chromium-1234/downloaded'),'runtime'); appendFileSync(path.join(process.argv[2],'cold-exited'),'');});`;
    const coldChild = spawnCreator(cache, coldCreator, cold);
    await waitForFile(path.join(cache, "cold-entered"));
    prepareDependencies(warm, cache, install);
    assert.equal(
      existsSync(path.join(cache, "cold-exited")),
      false,
      "warm preparation waited for the cold installation to finish",
    );
    writeFileSync(path.join(cache, "cold-release"), "");
    assert.equal(await coldChild, 0);
    assert.notEqual(readFileSync(path.join(cache, "current/key"), "utf8"), warmKey);
    assert.equal(readFileSync(path.join(warm, "node_modules/value"), "utf8"), "installed");
    assert.equal(readFileSync(path.join(warm, ".test-runtime/playwright/chromium-1234/marker"), "utf8"), "runtime");
    assert.equal(
      readFileSync(path.join(cache, "current/runtime/playwright/chromium-1234/downloaded"), "utf8"),
      "runtime",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("oversized installations fail before publishing or allocating a cache copy", () =>
  fixture(({ cache, workspace }) => {
    const root = workspace("large");
    assert.throws(
      () =>
        prepareDependencies(root, cache, () => {
          mkdirSync(path.join(root, "node_modules"));
          const file = path.join(root, "node_modules/large");
          writeFileSync(file, "");
          truncateSync(file, cacheLimitBytes + 1);
        }),
      /dependency cache exceeds/,
    );
    assert.equal(existsSync(path.join(cache, "current")), false);
  }));

test("warm preparation restores dependencies and rebuilds workspaces against current source", () =>
  fixture(({ cache, workspace }) => {
    const first = workspace("first-real"),
      second = workspace("second-real");
    for (const root of [first, second]) {
      writeFileSync(
        path.join(root, "packages/local/package.json"),
        JSON.stringify({
          name: "local",
          scripts: { prepare: `node -e "require('node:fs').copyFileSync('source','output')"` },
        }),
      );
      writeFileSync(path.join(root, "packages/local/source"), root === first ? "old" : "new");
    }
    prepareDependencies(first, cache, install);
    prepareDependencies(second, cache, (root, args) => {
      assert.deepEqual(args, ["run", "prepare", "--workspace", "packages/local", "--ignore-scripts"]);
      install(root, args);
    });
    assert.equal(readFileSync(path.join(second, "packages/local/output"), "utf8"), "new");
  }));

test("build cache follows snapshot bytes and remains independent after source changes", () =>
  fixture(({ cache, workspace }) => {
    const calls = [];
    const build = (root, args) => {
      calls.push(args[0]);
      install(root, args);
      mkdirSync(path.join(root, "packages/local/dist"), { recursive: true });
      writeFileSync(
        path.join(root, "packages/local/dist/output"),
        readFileSync(path.join(root, "packages/local/source")),
      );
    };
    const roots = ["first", "second", "third"].map((name) => {
      const root = workspace(name);
      writeFileSync(path.join(root, "packages/local/source"), "old");
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync(
        "git",
        ["add", "package.json", "package-lock.json", "packages/local/package.json", "packages/local/source"],
        { cwd: root },
      );
      return root;
    });
    prepareDependencies(roots[0], cache, build);
    prepareDependencies(roots[1], cache, build);
    assert.deepEqual(calls, ["ci", "run"]);
    assert.equal(readFileSync(path.join(roots[1], "packages/local/dist/output"), "utf8"), "old");
    writeFileSync(path.join(roots[2], "packages/local/source"), "new");
    prepareDependencies(roots[2], cache, build);
    assert.deepEqual(calls, ["ci", "run", "run"]);
    assert.equal(readFileSync(path.join(roots[2], "packages/local/dist/output"), "utf8"), "new");
    assert.equal(readFileSync(path.join(roots[1], "packages/local/dist/output"), "utf8"), "old");
    writeFileSync(path.join(roots[2], "packages/local/dist/output"), "test mutation");
    assert.equal(readFileSync(path.join(cache, "build/packages/local/dist/output"), "utf8"), "new");
  }));

const retiredTestServerPatterns = [
  { id: "retired-ip", pattern: /\b123\.207\.201\.126\b/u },
  { id: "retired-ssh-user", pattern: /\bharness-test@/u },
  { id: "retired-host-alias", pattern: /\bcjsz-tencent-server\b/u },
  { id: "retired-server-config", pattern: /\bisolated-test-server(?:\.json)?\b/u },
  { id: "retired-target-flag", pattern: /--target\s+server\b/u },
  { id: "retired-zh-test-server", pattern: /测试服务器/u },
];

function findRetiredTestServerReferences(entries) {
  const hits = [];
  for (const [relativePath, content] of Object.entries(entries)) {
    const lines = content.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      for (const { id, pattern } of retiredTestServerPatterns) {
        if (pattern.test(lines[index])) {
          hits.push(`${relativePath}:${index + 1} (${id}): ${lines[index].trim()}`);
        }
      }
    }
  }
  return hits;
}

test("public test-isolation surfaces omit retired test server target and positive control catches reintroduction", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const trackedSurfaces = [
    "test-isolation.config.json",
    "tools/isolated-test-dependencies.mjs",
    "tools/scale/CENTER-BENCH.md",
    "skills/harness-contributing/SKILL.md",
  ];
  const entries = Object.fromEntries(
    trackedSurfaces.map((relPath) => [relPath, readFileSync(path.join(repoRoot, relPath), "utf8")]),
  );
  assert.deepEqual(findRetiredTestServerReferences(entries), []);

  // Positive control: restoring any retired test server target reference must fail the gate.
  const reintroduced = findRetiredTestServerReferences({
    "test-isolation.config.json": '{"fallback":"harness-test@123.207.201.126"}',
    "tools/scale/CENTER-BENCH.md": "node <isolation-dispatcher> --target server --file a.test.mjs",
    "skills/harness-contributing/SKILL.md": "交给测试服务器运行 isolated-test-server.json (cjsz-tencent-server)",
  });
  assert.equal(reproducedIds(reintroduced).size, retiredTestServerPatterns.length);
});

function reproducedIds(hits) {
  return new Set(hits.map((line) => /\((retired-[a-z-]+)\):/u.exec(line)?.[1]).filter((value) => value !== undefined));
}

export function extractLocalModuleReferences(source) {
  const imports = [];
  const assets = [];
  let index = 0;
  let braceDepth = 0;
  let parenDepth = 0;

  const skipWhitespaceAndComments = (pos) => {
    let cursor = pos;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (/\s/u.test(ch)) {
        cursor += 1;
        continue;
      }
      if (ch === "/" && source[cursor + 1] === "/") {
        cursor += 2;
        while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
        continue;
      }
      if (ch === "/" && source[cursor + 1] === "*") {
        const end = source.indexOf("*/", cursor + 2);
        cursor = end === -1 ? source.length : end + 2;
        continue;
      }
      break;
    }
    return cursor;
  };

  const skipStringLiteral = (pos) => {
    const quote = source[pos];
    let cursor = pos + 1;
    while (cursor < source.length) {
      if (source[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      if (quote === "`" && source[cursor] === "$" && source[cursor + 1] === "{") {
        cursor += 2;
        let exprDepth = 1;
        while (cursor < source.length && exprDepth > 0) {
          cursor = skipWhitespaceAndComments(cursor);
          if (cursor >= source.length) break;
          const inner = source[cursor];
          if (inner === "'" || inner === '"' || inner === "`") {
            cursor = skipStringLiteral(cursor);
            continue;
          }
          if (inner === "{") exprDepth += 1;
          else if (inner === "}") exprDepth -= 1;
          cursor += 1;
        }
        continue;
      }
      if (source[cursor] === quote) return cursor + 1;
      cursor += 1;
    }
    return cursor;
  };

  while (index < source.length) {
    index = skipWhitespaceAndComments(index);
    if (index >= source.length) break;
    const ch = source[index];
    if (ch === "'" || ch === '"' || ch === "`") {
      index = skipStringLiteral(index);
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0) {
      const topSlice = source.slice(index);
      const declMatch =
        /^(?:import|export)\s*\{([^}]*)\}\s*from\s*["'](\.\/[^"']+)["']/u.exec(topSlice) ??
        /^(?:import|export)\s+\*\s+(?:as\s+[A-Za-z0-9_$]+\s+)?from\s*["'](\.\/[^"']+)["']/u.exec(topSlice);
      if (declMatch !== null) {
        if (declMatch.length === 3) {
          const importedNames = declMatch[1]
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0 && !part.startsWith("type "))
            .map((part) => part.split(/\s+as\s+/u)[0].trim());
          imports.push({ specifier: declMatch[2], importedNames });
        } else {
          imports.push({ specifier: declMatch[1], importedNames: [] });
        }
        index += declMatch[0].length;
        continue;
      }
    }
    const urlMatch = /^new\s+URL\(\s*["'](\.\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/u.exec(source.slice(index));
    if (urlMatch !== null) {
      assets.push(urlMatch[1]);
      index += urlMatch[0].length;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    index += 1;
  }
  return { imports, assets };
}

export function verifyIsolationModuleGraph(skillDir, repoRoot) {
  const errors = [];
  const entries = readdirSync(skillDir).sort();
  const mjsFiles = entries.filter((name) => name.endsWith(".mjs"));
  const runtimeModules = mjsFiles.filter((name) => !name.endsWith(".test.mjs"));
  const probeEnv = { ...process.env, HARNESS_CANONICAL_ROOT: repoRoot };

  const loaderCode = [
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    "const [dir, ...files] = process.argv.slice(1);",
    "const exportsMap = {};",
    "for (const name of files) {",
    "  const ns = await import(pathToFileURL(path.join(dir, name)).href);",
    "  exportsMap[name] = Object.keys(ns).sort();",
    "}",
    "process.stdout.write(JSON.stringify(exportsMap));",
  ].join(" ");
  const loadArgs = ["--input-type=module", "-e", loaderCode, skillDir, ...runtimeModules];
  const loadResult = spawnSync(process.execPath, loadArgs, {
    cwd: repoRoot,
    env: probeEnv,
    encoding: "utf8",
  });
  let exportsByModule = null;
  if (loadResult.status !== 0) {
    const detail = (loadResult.stderr || loadResult.stdout).trim();
    errors.push(`ESM runtime instantiation failed (exit=${loadResult.status}): ${detail}`);
  } else {
    exportsByModule = JSON.parse(loadResult.stdout);
  }

  const dispatchEntry = path.join(skillDir, "dispatch-isolated-test.mjs");
  if (existsSync(dispatchEntry)) {
    const helpResult = spawnSync(process.execPath, [dispatchEntry, "--help"], {
      cwd: repoRoot,
      env: probeEnv,
      encoding: "utf8",
    });
    if (helpResult.status !== 0) {
      const detail = (helpResult.stderr || helpResult.stdout).trim();
      errors.push(`dispatch-isolated-test.mjs --help failed (exit=${helpResult.status}): ${detail}`);
    }
  }

  for (const fileName of mjsFiles) {
    const source = readFileSync(path.join(skillDir, fileName), "utf8");
    const { imports, assets } = extractLocalModuleReferences(source);
    for (const assetRel of assets) {
      const resolvedAsset = path.resolve(skillDir, assetRel);
      if (!existsSync(resolvedAsset)) {
        errors.push(`${fileName}: missing local URL asset ${assetRel}`);
      }
    }
    for (const { specifier, importedNames } of imports) {
      const targetName = path.posix.normalize(specifier.slice(2));
      const targetPath = path.resolve(skillDir, specifier);
      if (!existsSync(targetPath)) {
        errors.push(`${fileName}: missing relative module ${specifier}`);
        continue;
      }
      if (exportsByModule !== null && Object.hasOwn(exportsByModule, targetName)) {
        const available = new Set(exportsByModule[targetName]);
        for (const symbol of importedNames) {
          if (!available.has(symbol)) {
            errors.push(`${fileName}: '${specifier}' does not provide an export named '${symbol}'`);
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function resolveLiveTestIsolationSkillDir(repoRoot, env = process.env) {
  const canonicalSkillDir = env.HARNESS_CANONICAL_ROOT
    ? path.join(env.HARNESS_CANONICAL_ROOT, "harness", "skills", "test-isolation")
    : undefined;
  const candidates = [
    env.HARNESS_TEST_ISOLATION_SKILL_DIR,
    path.join(repoRoot, "harness", "skills", "test-isolation"),
    path.join(repoRoot, ".harness", "ledger-files", "skills", "test-isolation"),
    canonicalSkillDir,
  ].filter(Boolean);
  return candidates.find((dir) => existsSync(path.join(dir, "dispatch-isolated-test.mjs")));
}

test("isolation ESM module graph verifies exports and catches runServer / re-export / asset drift", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));

  // 1. Public tools referenced by test-isolation.config.json and dispatcher sharding must instantiate cleanly.
  const publicToolsCheck = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import "./tools/isolated-test-dependencies.mjs";',
        'import "./tools/test-tier-manifest.mjs";',
        'import "./tools/integration-test-shards.mjs";',
        'import "./tools/tool-command-contract.mjs";',
      ].join(" "),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(publicToolsCheck.status, 0, publicToolsCheck.stderr);

  // 2. Hermetic baseline + positive controls for named import, re-export, test import, and URL asset drift.
  const sandbox = mkdtempSync(path.join(tmpdir(), "ha-esm-export-contract-"));
  try {
    writeFileSync(path.join(sandbox, "isolated-test-colab.json"), '{"remoteRoot":"/tmp/colab"}\n');
    writeFileSync(
      path.join(sandbox, "queue-execution.mjs"),
      "export async function runColab() { return 0; }\nexport async function runLocal() { return 0; }\n",
    );
    writeFileSync(
      path.join(sandbox, "test-resources.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'const cfg = JSON.parse(readFileSync(new URL("./isolated-test-colab.json", import.meta.url), "utf8"));',
        "export function colabRunMetrics() { return { root: cfg.remoteRoot }; }",
      ].join("\n") + "\n",
    );
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.mjs"),
      [
        'import { runColab, runLocal } from "./queue-execution.mjs";',
        'export { runLocal } from "./queue-execution.mjs";',
        'import { colabRunMetrics } from "./test-resources.mjs";',
        'if (process.argv.includes("--help")) { console.log(typeof runColab, typeof colabRunMetrics); }',
      ].join("\n") + "\n",
    );
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.test.mjs"),
      [
        'import { runLocal } from "./dispatch-isolated-test.mjs";',
        "const sampleLiteral = `export { ghost } from './nonexistent.mjs';`;",
        "void runLocal; void sampleLiteral;",
      ].join("\n") + "\n",
    );

    const cleanResult = verifyIsolationModuleGraph(sandbox, repoRoot);
    assert.equal(cleanResult.ok, true, cleanResult.errors.join("\n"));

    // Positive control A: importing removed `runServer` from `./queue-execution.mjs` fails with SyntaxError.
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.mjs"),
      [
        'import { runColab, runLocal, runServer } from "./queue-execution.mjs";',
        'export { runLocal } from "./queue-execution.mjs";',
        "void runColab; void runServer;",
      ].join("\n") + "\n",
    );
    const missingRunServer = verifyIsolationModuleGraph(sandbox, repoRoot);
    assert.equal(missingRunServer.ok, false);
    assert.ok(
      missingRunServer.errors.some((line) => line.includes("SyntaxError") && line.includes("runServer")),
      `expected SyntaxError naming runServer, got: ${missingRunServer.errors.join("; ")}`,
    );

    // Positive control B: re-exporting removed `serverQueueCommand` fails closed.
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.mjs"),
      [
        'import { runColab, runLocal } from "./queue-execution.mjs";',
        'export { runLocal, serverQueueCommand } from "./queue-execution.mjs";',
        "void runColab;",
      ].join("\n") + "\n",
    );
    const missingReexport = verifyIsolationModuleGraph(sandbox, repoRoot);
    assert.equal(missingReexport.ok, false);
    assert.ok(
      missingReexport.errors.some((line) => line.includes("serverQueueCommand")),
      `expected missing serverQueueCommand error, got: ${missingReexport.errors.join("; ")}`,
    );

    // Positive control C: restore clean dispatcher, then introduce stale test-file import + missing JSON asset.
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.mjs"),
      [
        'import { runColab, runLocal } from "./queue-execution.mjs";',
        'export { runLocal } from "./queue-execution.mjs";',
        'if (process.argv.includes("--help")) { console.log(typeof runColab); process.exit(0); }',
      ].join("\n") + "\n",
    );
    writeFileSync(
      path.join(sandbox, "dispatch-isolated-test.test.mjs"),
      [
        'import { runLocal, staleExport } from "./dispatch-isolated-test.mjs";',
        'const missingUrl = new URL("./deleted-config.json", import.meta.url);',
        "void runLocal; void staleExport; void missingUrl;",
      ].join("\n") + "\n",
    );
    const brokenTestRefs = verifyIsolationModuleGraph(sandbox, repoRoot);
    assert.equal(brokenTestRefs.ok, false);
    assert.ok(brokenTestRefs.errors.some((line) => line.includes("staleExport")));
    assert.ok(brokenTestRefs.errors.some((line) => line.includes("./deleted-config.json")));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 3. When the live test-isolation skill directory is materialized locally, verify its full module graph too.
  const liveSkillDir = resolveLiveTestIsolationSkillDir(repoRoot);
  if (liveSkillDir !== undefined) {
    const liveResult = verifyIsolationModuleGraph(liveSkillDir, repoRoot);
    assert.equal(liveResult.ok, true, liveResult.errors.join("\n"));
  }
});

function installRuntimeProbes(root) {
  mkdirSync(path.join(root, "node_modules/electron"), { recursive: true });
  mkdirSync(path.join(root, "node_modules/playwright-core"), { recursive: true });
  writeFileSync(
    path.join(root, "node_modules/electron/install.js"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "fs.writeFileSync(path.join(process.cwd(), 'electron-downloaded.json'), JSON.stringify({",
      "  electronCache: process.env.ELECTRON_CACHE ?? null,",
      "  electronSkip: process.env.ELECTRON_SKIP_BINARY_DOWNLOAD ?? null,",
      "}));",
    ].join("\n"),
  );
  writeFileSync(
    path.join(root, "node_modules/playwright-core/cli.js"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "fs.writeFileSync(path.join(process.cwd(), 'playwright-downloaded.json'), JSON.stringify({",
      "  args: process.argv.slice(2),",
      "  browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null,",
      "  playwrightSkip: process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ?? null,",
      "}));",
    ].join("\n"),
  );
}

test("dependencyInputs separates cache keys between without-runtime-downloads and with-runtime-downloads", () =>
  fixture(({ workspace }) => {
    const root = workspace("cache-key-split");
    const runtime = ["linux", "x64", "24", "11"];
    const config = { omit: [] };
    const defaultInputs = dependencyInputs(root, runtime, config);
    const withoutDownloads = dependencyInputs(root, runtime, config, { withBrowserRuntime: false });
    const withDownloads = dependencyInputs(root, runtime, config, { withBrowserRuntime: true });
    assert.equal(defaultInputs.runtimeDownloadMode, "without-runtime-downloads");
    assert.equal(withoutDownloads.runtimeDownloadMode, "without-runtime-downloads");
    assert.equal(withDownloads.runtimeDownloadMode, "with-runtime-downloads");
    assert.equal(defaultInputs.key, withoutDownloads.key);
    assert.notEqual(withoutDownloads.key, withDownloads.key);
  }));

test("prepareDependencies skips Electron and Chromium downloads and injects skip env vars by default", () =>
  fixture(({ cache, workspace }) => {
    const root = workspace("default-skip");
    const warmRoot = workspace("default-skip-warm");
    writeFileSync(path.join(root, "packages/local/source"), "source");
    writeFileSync(path.join(warmRoot, "packages/local/source"), "warm-source");
    const recordedEnvs = [];
    const record = (workspaceRoot, args, env) => {
      recordedEnvs.push({ args, env });
      if (args[0] === "ci") {
        installRuntimeProbes(workspaceRoot);
        mkdirSync(path.join(workspaceRoot, "packages/local/node_modules"), { recursive: true });
      }
      writeFileSync(
        path.join(workspaceRoot, "packages/local/output"),
        readFileSync(path.join(workspaceRoot, "packages/local/source")),
      );
    };

    prepareDependencies(root, cache, record, {
      env: { PATH: process.env.PATH },
    });
    prepareDependencies(warmRoot, cache, record, {
      env: { PATH: process.env.PATH },
    });

    assert.equal(recordedEnvs.length, 2);
    assert.equal(recordedEnvs[0].args[0], "ci");
    assert.equal(recordedEnvs[1].args[0], "run");
    for (const entry of recordedEnvs) {
      assert.equal(entry.env?.ELECTRON_SKIP_BINARY_DOWNLOAD, "1");
      assert.equal(entry.env?.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, "1");
    }
    assert.equal(existsSync(path.join(root, "electron-downloaded.json")), false);
    assert.equal(existsSync(path.join(root, "playwright-downloaded.json")), false);
    assert.equal(existsSync(path.join(warmRoot, "electron-downloaded.json")), false);
    assert.equal(existsSync(path.join(warmRoot, "playwright-downloaded.json")), false);
    assert.equal(installRuntimeDownloads(root, path.join(root, ".test-runtime")), false);
    assert.equal(existsSync(path.join(root, "electron-downloaded.json")), false);
    assert.equal(existsSync(path.join(root, "playwright-downloaded.json")), false);
  }));

test("prepareDependencies downloads browser runtime only when GUI/E2E or explicit option requests it and isolates caches", () =>
  fixture(({ cache, workspace }) => {
    assert.equal(browserRuntimeEnabled({}), false);
    assert.equal(browserRuntimeEnabled({ targets: ["packages/daemon/test/example.test.ts"] }), false);
    assert.equal(browserRuntimeEnabled({ targets: ["packages/gui/e2e/builtin-first-run.e2e.mjs"] }), true);
    assert.equal(browserRuntimeEnabled({ targets: ["tools/gui-e2e/run-smoke.mjs"] }), true);
    assert.equal(browserRuntimeEnabled({ argv: ["--with-browser-runtime"] }), true);
    assert.equal(browserRuntimeEnabled({ argv: ["--file", "packages/gui/test/window-background.test.ts"] }), true);
    assert.equal(browserRuntimeEnabled({ env: { HARNESS_TEST_WITH_BROWSER_RUNTIME: "1" } }), true);
    assert.equal(browserRuntimeEnabled({ env: { HARNESS_TEST_TARGETS: "packages/kernel/test/a.test.ts" } }), false);
    assert.equal(
      browserRuntimeEnabled({ env: { HARNESS_TEST_TARGETS: "packages/kernel/test/a.test.ts,tools/gui-e2e.mjs" } }),
      true,
    );

    const noBrowserFirst = workspace("no-browser-first");
    const withBrowser = workspace("with-browser");
    const noBrowserAfter = workspace("no-browser-after");
    for (const dir of [noBrowserFirst, withBrowser, noBrowserAfter]) {
      writeFileSync(path.join(dir, "packages/local/source"), "source");
    }

    const runMockInstall = (envLog) => (workspaceRoot, args, env) => {
      envLog.push({ args, env });
      if (args[0] === "ci") {
        installRuntimeProbes(workspaceRoot);
        mkdirSync(path.join(workspaceRoot, "packages/local/node_modules"), { recursive: true });
      }
      writeFileSync(
        path.join(workspaceRoot, "packages/local/output"),
        readFileSync(path.join(workspaceRoot, "packages/local/source")),
      );
    };

    const firstEnvs = [];
    prepareDependencies(noBrowserFirst, cache, runMockInstall(firstEnvs), {
      env: { PATH: process.env.PATH },
    });
    const withoutKey = readFileSync(path.join(cache, "current/key"), "utf8");
    assert.equal(existsSync(path.join(noBrowserFirst, "electron-downloaded.json")), false);

    // Explicit GUI/E2E browser runtime must miss the without-runtime-downloads cache and clear skip env vars.
    const guiEnvs = [];
    prepareDependencies(withBrowser, cache, runMockInstall(guiEnvs), {
      withBrowserRuntime: true,
      env: {
        PATH: process.env.PATH,
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      },
    });
    const withKey = readFileSync(path.join(cache, "current/key"), "utf8");
    assert.notEqual(withKey, withoutKey);
    assert.equal(guiEnvs[0].args[0], "ci");
    assert.equal(guiEnvs[0].env?.ELECTRON_SKIP_BINARY_DOWNLOAD, undefined);
    assert.equal(guiEnvs[0].env?.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, undefined);
    const electronMarker = JSON.parse(readFileSync(path.join(withBrowser, "electron-downloaded.json"), "utf8"));
    assert.equal(electronMarker.electronCache, path.join(withBrowser, ".test-runtime", "electron"));
    assert.equal(electronMarker.electronSkip, null);
    const playwrightMarker = JSON.parse(readFileSync(path.join(withBrowser, "playwright-downloaded.json"), "utf8"));
    assert.deepEqual(playwrightMarker.args, ["install", "chromium"]);
    assert.equal(playwrightMarker.browsersPath, path.join(withBrowser, ".test-runtime", "playwright"));
    assert.equal(playwrightMarker.playwrightSkip, null);

    // Seed fake cached browser artifact into current/runtime, then run a non-GUI preparation against the same cache.
    mkdirSync(path.join(cache, "current/runtime/playwright/chromium-9999"), { recursive: true });
    writeFileSync(path.join(cache, "current/runtime/playwright/chromium-9999/browser"), "192mib-stub");

    const thirdEnvs = [];
    prepareDependencies(noBrowserAfter, cache, runMockInstall(thirdEnvs), {
      env: { PATH: process.env.PATH },
    });
    assert.equal(readFileSync(path.join(cache, "current/key"), "utf8"), withoutKey);
    assert.equal(thirdEnvs[0].args[0], "ci");
    assert.equal(existsSync(path.join(noBrowserAfter, "electron-downloaded.json")), false);
    assert.equal(existsSync(path.join(noBrowserAfter, "playwright-downloaded.json")), false);
    assert.equal(existsSync(path.join(noBrowserAfter, ".test-runtime/playwright/chromium-9999/browser")), false);
    assert.equal(existsSync(path.join(cache, "current/runtime/playwright/chromium-9999/browser")), false);
  }));
