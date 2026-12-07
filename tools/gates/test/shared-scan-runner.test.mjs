// harness-test-tier: contract
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { listWorktreeFiles } from "../git.mjs";
import {
  activeSharedScanContext,
  parseSharedSourceFile,
  readTextCached,
  readTextCachedSync,
  withSharedScanContext,
} from "../shared-scan-context.mjs";
import {
  SHARED_SCAN_GATE_IDS,
  SHARED_SCAN_RESULT_PREFIX,
  evaluateSharedScanPlan,
  sharedScanCapable,
} from "../shared-scan-runner.mjs";
import { runManifestGatePlanParallel } from "../../run-manifest-gates.mjs";
import { makeRepo, writeRepoFile } from "./helpers.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const runnerPath = path.join(repoRoot, "tools/gates/shared-scan-runner.mjs");

test("withSharedScanContext caches worktree files, UTF-8 text, TS ASTs, ontology scan, and snapshots", async () => {
  const { rootDir } = makeRepo({
    "packages/cli/src/alpha.ts": "export const alpha = 1;\n",
    "tools/sample.mjs": "export const tool = 2;\n",
  });
  const outsideRepo = makeRepo({
    "outside.txt": "outside content\n",
  });
  const alphaPath = path.join(rootDir, "packages/cli/src/alpha.ts");
  const outsidePath = path.join(outsideRepo.rootDir, "outside.txt");

  assert.equal(activeSharedScanContext(rootDir), null);

  await withSharedScanContext(rootDir, async (ctx) => {
    const firstAll = listWorktreeFiles(rootDir, ["packages"]);
    const secondAll = listWorktreeFiles(rootDir, ["packages"]);
    assert.deepEqual(firstAll, ["packages/cli/src/alpha.ts"]);
    assert.deepEqual(secondAll, firstAll);

    const text1 = readTextCachedSync(alphaPath);
    const text2 = await readTextCached(alphaPath);
    assert.equal(text1, text2);

    // Paths outside rootDir must bypass the repo cache cleanly.
    const outsideText = readTextCachedSync(outsidePath);
    assert.equal(outsideText, "outside content\n");

    const ast1 = parseSharedSourceFile(alphaPath, text1, ts.ScriptKind.TS);
    const ast2 = parseSharedSourceFile(alphaPath, text1, ts.ScriptKind.TS);
    assert.equal(ast1, ast2);

    // Different source text for the same path must never return a stale AST.
    const mutatedText = "export const alpha = 999;\n";
    const astMutated = parseSharedSourceFile(alphaPath, mutatedText, ts.ScriptKind.TS);
    assert.notEqual(astMutated, ast1);
    assert.equal(astMutated.text, mutatedText);

    // Distinct ScriptKind for the same file creates distinct cache entry.
    const astJs = parseSharedSourceFile(alphaPath, text1, ts.ScriptKind.JS);
    assert.notEqual(astJs, ast1);

    let scanBuilds = 0;
    const s1 = ctx.cachedOntologyScan(() => {
      scanBuilds += 1;
      return { filesScanned: 2 };
    });
    const s2 = ctx.cachedOntologyScan(() => {
      scanBuilds += 1;
      return { filesScanned: 99 };
    });
    assert.equal(scanBuilds, 1);
    assert.equal(s1, s2);

    let snapBuilds = 0;
    const k1 = ctx.cachedSnapshot("catalog", () => {
      snapBuilds += 1;
      return { ok: true };
    });
    const k2 = ctx.cachedSnapshot("catalog", () => {
      snapBuilds += 1;
      return { ok: false };
    });
    assert.equal(snapBuilds, 1);
    assert.equal(k1, k2);

    const stats = ctx.stats();
    assert.ok(stats.worktreeHits >= 1);
    assert.ok(stats.textHits >= 1);
    assert.ok(stats.astHits >= 1);
    assert.equal(stats.ontologyScanHits, 1);
    assert.equal(stats.snapshotHits, 1);
  });

  assert.equal(activeSharedScanContext(rootDir), null);
});

test("sharedScanCapable requires exact canonical command equivalence and excludes stdin/custom/compound commands", async () => {
  assert.ok(SHARED_SCAN_GATE_IDS.has("ontology-closure"));
  assert.ok(SHARED_SCAN_GATE_IDS.has("check-import-boundaries"));

  // Canonical commands (with normalized whitespace) qualify.
  assert.equal(
    sharedScanCapable({ id: "ontology-closure", command: "node tools/gates/ontology-closure.mjs --mode ratchet" }),
    true,
  );
  assert.equal(
    sharedScanCapable({
      id: "ontology-closure",
      command: "  node   tools/gates/ontology-closure.mjs --mode   ratchet ",
    }),
    true,
  );
  assert.equal(
    sharedScanCapable({ id: "check-file-complexity", command: "npm run harness:check-file-complexity" }),
    true,
  );
  assert.equal(
    sharedScanCapable({ id: "check-file-complexity", command: "node tools/check-file-complexity.mjs" }),
    true,
  );

  // Missing commands, stdin payloads, custom flags, or compound shell commands must fall back.
  assert.equal(sharedScanCapable({ id: "ontology-closure" }), false);
  assert.equal(
    sharedScanCapable({
      id: "ontology-closure",
      command: "node tools/gates/ontology-closure.mjs --mode ratchet",
      input: "[]",
    }),
    false,
  );
  assert.equal(
    sharedScanCapable({ id: "ontology-closure", command: "node tools/gates/ontology-closure.mjs --mode advisory" }),
    false,
  );
  assert.equal(
    sharedScanCapable({
      id: "ontology-closure",
      command: "node tools/gates/ontology-closure.mjs --mode ratchet --base origin/main",
    }),
    false,
  );
  assert.equal(
    sharedScanCapable({
      id: "check-file-complexity",
      command: "npm run harness:check-file-complexity && npm run typecheck",
    }),
    false,
  );
  assert.equal(
    sharedScanCapable({
      id: "check-file-complexity",
      command: "npm run harness:check-file-complexity || true",
    }),
    false,
  );
  assert.equal(
    sharedScanCapable({
      id: "check-file-complexity",
      command: "npm run harness:check-file-complexity; echo done",
    }),
    false,
  );
  assert.equal(
    sharedScanCapable({
      id: "check-file-complexity",
      command: "npm run harness:check-file-complexity | cat",
    }),
    false,
  );
  assert.equal(sharedScanCapable({ id: "unknown-gate", command: "node tools/unknown.mjs" }), false);

  // Non-canonical commands in a parallel plan must execute via the fallback shell command, not the shared registry.
  const outcome = await runManifestGatePlanParallel(
    [
      { id: "check-file-complexity", command: "npm run harness:check-file-complexity" },
      { id: "check-error-classification", command: "npm run harness:check-error-classification" },
      { id: "ontology-closure", command: `${process.execPath} -e "process.exit(7)"` },
    ],
    { concurrency: 2 },
  );
  assert.deepEqual(outcome.failedGateIds, ["ontology-closure"]);
  assert.deepEqual(
    outcome.results.map((item) => ({ id: item.id, ok: item.ok })),
    [
      { id: "check-file-complexity", ok: true },
      { id: "check-error-classification", ok: true },
      { id: "ontology-closure", ok: false },
    ],
  );
});

test("positive control: check-file-complexity, check-test-temp-cleanup, and scan-forbidden-symbols fail identically standalone and via shared-scan-runner", async () => {
  const { rootDir } = makeRepo({
    "packages/cli/src/too-big.ts": `${Array.from({ length: 2005 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
    "packages/cli/src/violating.ts": "export function badCall() { return requestTransition(); }\n",
    "packages/cli/test/bad-cleanup.test.ts":
      'import { rmSync } from "node:fs";\nexport function cleanup(d: string) { rmSync(d, { recursive: true, force: true }); }\n',
  });
  writeRepoFile(
    rootDir,
    "packages/cli/package.json",
    JSON.stringify({ name: "@harness-anything/cli", version: "0.0.0" }),
  );

  const controls = [
    {
      id: "check-file-complexity",
      script: "tools/check-file-complexity.mjs",
      needle: /packages\/cli\/src\/too-big\.ts/u,
    },
    {
      id: "check-test-temp-cleanup",
      script: "tools/check-test-temp-cleanup.mjs",
      needle: /packages\/cli\/test\/bad-cleanup\.test\.ts/u,
    },
    {
      id: "scan-forbidden-symbols",
      script: "tools/scan-forbidden-symbols.mjs",
      needle: /requestTransition/u,
    },
  ];

  // Standalone CLI execution in fixture root.
  for (const control of controls) {
    const standalone = spawnSync(process.execPath, [path.join(repoRoot, control.script)], {
      cwd: rootDir,
      encoding: "utf8",
    });
    assert.equal(standalone.status, 1, `${control.id} standalone must fail on intentional violation`);
    assert.match(`${standalone.stdout}\n${standalone.stderr}`, control.needle);
  }

  // Aggregated shared-scan runner CLI execution on the exact same fixture root.
  const sharedRun = spawnSync(
    process.execPath,
    [runnerPath, "--gates", controls.map((c) => c.id).join(","), "--emit-result-line"],
    { cwd: rootDir, encoding: "utf8" },
  );
  assert.equal(sharedRun.status, 1, "shared-scan-runner must fail when positive-control gates fail");
  const combinedOutput = `${sharedRun.stdout}\n${sharedRun.stderr}`;
  for (const control of controls) {
    assert.match(combinedOutput, control.needle);
  }

  const resultLine = sharedRun.stdout.split(/\r?\n/u).find((line) => line.startsWith(SHARED_SCAN_RESULT_PREFIX));
  assert.ok(resultLine, "expected structured result line from shared-scan-runner");
  const parsed = JSON.parse(resultLine.slice(SHARED_SCAN_RESULT_PREFIX.length));
  assert.deepEqual(
    parsed.map((item) => ({ id: item.id, ok: item.ok })),
    controls.map((c) => ({ id: c.id, ok: false })),
  );
});

test("evaluateSharedScanPlan honors stopOnFailure and restores process.cwd", async () => {
  const { rootDir } = makeRepo({
    "packages/cli/src/too-big.ts": `${Array.from({ length: 2005 }, (_, i) => `export const x${i} = ${i};`).join("\n")}\n`,
  });
  const beforeCwd = process.cwd();
  const outcome = await evaluateSharedScanPlan([{ id: "check-file-complexity" }, { id: "check-test-temp-cleanup" }], {
    rootDir,
    stopOnFailure: true,
  });
  assert.equal(process.cwd(), beforeCwd);
  assert.deepEqual(outcome.failedGateIds, ["check-file-complexity"]);
  assert.equal(outcome.results.length, 1);
  assert.ok(outcome.stats.textMisses >= 1);
});

test("shared-scan-runner CLI reproduces green standalone results on real repository", () => {
  const gates = [
    "check-file-complexity",
    "scan-forbidden-symbols",
    "check-cli-error-codes",
    "check-error-classification",
    "ontology-event-read-truth",
  ];
  const result = spawnSync(process.execPath, [runnerPath, "--gates", gates.join(","), "--emit-result-line"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const resultLine = result.stdout.split(/\r?\n/u).find((line) => line.startsWith(SHARED_SCAN_RESULT_PREFIX));
  assert.ok(resultLine);
  const parsed = JSON.parse(resultLine.slice(SHARED_SCAN_RESULT_PREFIX.length));
  assert.deepEqual(
    parsed.map((item) => ({ id: item.id, ok: item.ok })),
    gates.map((id) => ({ id, ok: true })),
  );
});

test("runManifestGatePlanParallel batches shared-scan gates and preserves plan result order", async () => {
  const plan = [
    { id: "check-file-complexity", command: "npm run harness:check-file-complexity" },
    { id: "check-error-classification", command: "npm run harness:check-error-classification" },
    { id: "scan-forbidden-symbols", command: "npm run harness:scan-forbidden-symbols" },
  ];
  const outcome = await runManifestGatePlanParallel(plan, { concurrency: 2 });
  assert.deepEqual(outcome.failedGateIds, []);
  assert.deepEqual(
    outcome.results.map((item) => ({ id: item.id, ok: item.ok })),
    plan.map((item) => ({ id: item.id, ok: true })),
  );
});

test("shared-scan-context imports without node_modules installed (pr-body-advisory)", (t) => {
  const isolatedDir = mkdtempSync(path.join(tmpdir(), "shared-scan-no-nm-"));
  t.after(() => rmSync(isolatedDir, { recursive: true, force: true }));
  const copiedContext = path.join(isolatedDir, "shared-scan-context.mjs");
  copyFileSync(path.join(repoRoot, "tools/gates/shared-scan-context.mjs"), copiedContext);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import(${JSON.stringify(pathToFileURL(copiedContext).href)}).then((m) => console.log(typeof m.withSharedScanContext))`,
    ],
    { cwd: isolatedDir, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), "function");
});

test("tools/gates/git.mjs imports cleanly when copied standalone without shared-scan-context.mjs", (t) => {
  const isolatedDir = mkdtempSync(path.join(tmpdir(), "shared-scan-standalone-git-"));
  t.after(() => rmSync(isolatedDir, { recursive: true, force: true }));
  const copiedGit = path.join(isolatedDir, "git.mjs");
  copyFileSync(path.join(repoRoot, "tools/gates/git.mjs"), copiedGit);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import(${JSON.stringify(pathToFileURL(copiedGit).href)}).then((m) => console.log(typeof m.listWorktreeFiles))`,
    ],
    { cwd: isolatedDir, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), "function");
});
