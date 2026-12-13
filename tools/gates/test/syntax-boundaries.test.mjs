// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { Linter } from "eslint";
import noPollSpin from "../eslint-rules/no-poll-spin.js";
import noSwallowedFailure from "../eslint-rules/no-swallowed-failure.js";
import { buildManifestGatePlan, parseManifestGateArgs } from "../../run-manifest-gates.mjs";
import { verifyOntology } from "../../verify-ontology.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "syntax-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The gate enumerates through git; the excludesFile pin keeps host-global ignores out.
  for (const args of [
    ["init", "--quiet"],
    ["config", "core.excludesFile", "/dev/null"],
  ])
    spawnSync("git", args, { cwd: root });
  mkdirSync(path.join(root, "packages/example/src"), { recursive: true });
  mkdirSync(path.join(root, "tools/gate-allowlists"), { recursive: true });
  return root;
}

function run(script, root, ...args) {
  return spawnSync(process.execPath, [path.join(repoRoot, script), ...args, root], { cwd: repoRoot, encoding: "utf8" });
}

async function runFallbackCheck(root) {
  const report = await verifyOntology({ rootDir: root, checks: ["check-fallback-boundaries"] });
  return {
    status: report.ok ? 0 : 1,
    stderr: report.results.flatMap((r) => r.violations).join("\n"),
  };
}

function updateFallbackAllowlist(
  root,
  entries = { consumeKnownError: [], fullHistoryScans: [], catchSubstitutions: [] },
) {
  writeFileSync(
    path.join(root, "tools/gate-allowlists/check-fallback-boundaries.json"),
    JSON.stringify({ schema: "harness-anything/gate-allowlist/v1", gateId: "check-fallback-boundaries", entries }),
  );
}

test("G4 exact-sync rejects new consumeKnownError and online history scan functions", async (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "packages/example/src/clean.ts"), "export const clean = true;\n");
  updateFallbackAllowlist(root);
  assert.equal((await runFallbackCheck(root)).status, 0);
  writeFileSync(
    path.join(root, "packages/example/src/fallback.ts"),
    "export function fallback(e) { consumeKnownError(e); return store.readPendingEvents('x', 0); }\n",
  );
  const result = await runFallbackCheck(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fallback\.ts#fallback/u);
});

test("G4 exact-sync rejects unlisted catch substitutions", async (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "packages/example/src/clean.ts"), "export const clean = true;\n");
  updateFallbackAllowlist(root);
  assert.equal((await runFallbackCheck(root)).status, 0);
  writeFileSync(
    path.join(root, "packages/example/src/fallback.ts"),
    "export async function load() { try { return await primary(); } catch { return fallback(); } }\n",
  );
  const missing = await runFallbackCheck(root);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /unlisted: packages\/example\/src\/fallback\.ts#load/u);

  updateFallbackAllowlist(root, {
    consumeKnownError: [],
    fullHistoryScans: [],
    catchSubstitutions: ["packages/example/src/fallback.ts#load"],
  });
  writeFileSync(
    path.join(root, "packages/example/src/unrelated.ts"),
    "export async function unrelated() { try { return await primary(); } catch { return fallback(); } }\n",
  );
  const unrelated = await runFallbackCheck(root);
  assert.notEqual(unrelated.status, 0);
  assert.match(unrelated.stderr, /unlisted: packages\/example\/src\/unrelated\.ts#unrelated/u);
});

test("G4 history-scan detection ignores key builders and cursor-bounded polls but flags resets", async (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "packages/example/src/clean.ts"), "export const clean = true;\n");
  updateFallbackAllowlist(root);
  assert.equal((await runFallbackCheck(root)).status, 0);
  writeFileSync(
    path.join(root, "packages/example/src/query-keys.ts"),
    "export const runtimeQueryKeys = { events: (repoId, sessionId) => ['runtime-session-events', repoId, sessionId] };\n" +
      "export function timeline(queryClient, repoId, sessionId) {\n" +
      "  return queryClient.getQueryData(runtimeQueryKeys.events(repoId, sessionId));\n" +
      "}\n" +
      "export function pollIncremental(repoId, sessionId, cached) {\n" +
      "  return agentRuntimeClient.events(repoId, sessionId, cached?.cursor ?? 'lifecycle:0');\n" +
      "}\n" +
      "export function handleRead(context, payload) {\n" +
      "  return context.runtimeReads.events(payload);\n" +
      "}\n",
  );
  const accepted = await runFallbackCheck(root);
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const [label, call] of [
    ["omitted-cursor", "agentRuntimeClient.events(repoId, sessionId)"],
    ["literal-start", "agentRuntimeClient.events(repoId, sessionId, 'lifecycle:0')"],
    ["parenthesized-literal", "agentRuntimeClient.events(repoId, sessionId, ('lifecycle:0'))"],
    ["typed-literal", "agentRuntimeClient.events(repoId, sessionId, ('lifecycle:0') as const)"],
    ["explicit-undefined", "agentRuntimeClient.events(repoId, sessionId, undefined)"],
    ["parenthesized-undefined", "agentRuntimeClient.events(repoId, sessionId, (undefined))"],
    ["void-zero", "agentRuntimeClient.events(repoId, sessionId, void 0)"],
  ]) {
    const file = `packages/example/src/reset-${label}.ts`;
    writeFileSync(path.join(root, file), `export function poll(repoId, sessionId) { return ${call}; }\n`);
    const rejected = await runFallbackCheck(root);
    assert.notEqual(rejected.status, 0, `${label} must be rejected`);
    assert.match(rejected.stderr, new RegExp(`unlisted: .*reset-${label}\\.ts#poll`, "u"));
    rmSync(path.join(root, file));
  }
});

function lint(rule, source, options = {}, filename = "packages/example/src/new.js") {
  const linter = new Linter({ configType: "flat" });
  return linter.verify(
    source,
    {
      languageOptions: { ecmaVersion: 2024, sourceType: "module" },
      plugins: { ha: { rules: { rule } } },
      rules: { "ha/rule": ["error", options] },
    },
    { filename },
  );
}

test("G3 rejects wall-clock deadlines while accepting unbounded waits", () => {
  assert.equal(
    lint(noPollSpin, "const deadline = Date.now() + 1000; while (Date.now() < deadline) await tick();").length,
    1,
  );
  assert.equal(lint(noPollSpin, "async function run() { while (ready()) await delay(25); }").length, 0);
  assert.equal(
    lint(
      noPollSpin,
      "import { setImmediate as yieldToEventLoop } from 'node:timers/promises'; async function run() { for (;;) await yieldToEventLoop(); }",
    ).length,
    0,
  );
  assert.equal(lint(noPollSpin, "await completionEvent;").length, 0);
});

// dec_25B3C380F6FB9D4D4A1E27921E CH1: integration tests may not judge correctness by the wall clock.
test("G3 integration lane rejects wall-clock deadlines and scheduled product states", () => {
  const integration = { integration: true },
    filename = "packages/example/test/new.integration.test.mjs",
    kinds = (source, options = integration, name = filename) =>
      lint(noPollSpin, source, options, name).map((message) => /#([a-z-]+)$/u.exec(message.message)?.[1]);
  assert.deepEqual(
    kinds(
      "async function run() { const deadline = performance.now() + 5000; while (!ready() && performance.now() < deadline) await next(); }",
    ),
    ["clock-loop", "clock-deadline"],
  );
  // A product timestamp compared with now() is a content assertion, not a deadline. A loop using
  // the same comparison is still a clock-loop.
  assert.deepEqual(kinds("assert.ok(Date.parse(env.EXPIRES_AT) > Date.now());"), []);
  assert.deepEqual(kinds("while (Date.parse(nextRunAt) < Date.now()) await next();"), ["clock-loop"]);
  assert.deepEqual(kinds("test('x', async () => { setTimeout(() => child.send('stop'), 2000); });"), [
    "scheduled-timer",
  ]);
  assert.deepEqual(kinds("setTimeout(() => child.send('stop'), 2000);", { tests: true }), []);
  // A delay helper only completes the wait; it schedules no product state.
  assert.deepEqual(kinds("const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));"), []);
  // A timer that resolves a sentinel the test compares is a correctness decision, not a watchdog,
  // even when it is raced against the process event the test is waiting for.
  assert.deepEqual(
    kinds(
      "const outcome = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('hung'), 5000))]);",
    ),
    ["scheduled-timer"],
  );
  // Negative fixtures: a watchdog that only fails the test bounds a hang and is not a correctness wait.
  assert.deepEqual(
    kinds(
      "function guard(ms) { return new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('hung')), ms); }); }",
    ),
    [],
  );
  // A process action plus a failure is still a scheduled timer; the failure does not make it a watchdog.
  assert.deepEqual(kinds("setTimeout(() => { child.send('stop'); reject(new Error('hung')); }, 60_000);"), [
    "scheduled-timer",
  ]);
  assert.deepEqual(kinds("setTimeout(() => { child.kill('SIGKILL'); reject(new Error('hung')); }, 60_000);"), [
    "scheduled-timer",
  ]);
  for (const action of [
    "child.stopped = true",
    "child.stops++",
    "delete child.state",
    "new StopChild()",
    "child.reject('hung')",
    "child.fail('hung')",
  ]) {
    assert.deepEqual(
      kinds(`setTimeout(() => { ${action}; reject(new Error('hung')); }, 60_000);`),
      ["scheduled-timer"],
      action,
    );
  }
  assert.deepEqual(kinds("setTimeout(() => { clearTimeout(timer); reject(new Error('hung')); }, 60_000);"), []);
  assert.deepEqual(kinds("setTimeout(() => { throw new Error('hung'); }, 60_000);"), []);
  assert.deepEqual(kinds("setTimeout(() => fail('hung'), 60_000);"), []);
  assert.deepEqual(kinds("setTimeout(() => assert.fail('hung'), 60_000);"), []);
  // A fail-only timer with a short resolved delay asserts speed: it is reported, not exempted.
  assert.deepEqual(kinds("setTimeout(() => reject(new Error('write was blocked')), 5_000);"), ["short-watchdog"]);
  assert.deepEqual(kinds("const guardMs = 3_000; setTimeout(() => reject(new Error('slow')), guardMs);"), [
    "short-watchdog",
  ]);
  assert.deepEqual(kinds("setTimeout(() => controller.abort(), 60_000);"), ["scheduled-timer"]);
  assert.deepEqual(kinds("test('x', { timeout: 30_000 }, async () => { await child.exited; });"), []);
  assert.deepEqual(
    kinds(
      "test('x', { timeout: 30_000 }, async () => { await child.exited; });",
      { ...integration },
      "packages/daemon/test/task-squad-orchestration.integration.test.mjs",
    ),
    ["contention-watchdog"],
  );
  assert.deepEqual(
    kinds(
      "test('x', { timeout: timeoutMs }, async () => { await child.exited; });",
      { ...integration },
      "packages/daemon/test/task-squad-orchestration.integration.test.mjs",
    ),
    ["contention-watchdog"],
  );
  assert.deepEqual(
    kinds(
      "test('x', async () => { await child.exited; });",
      { ...integration },
      "packages/daemon/test/task-squad-orchestration.integration.test.mjs",
    ),
    ["contention-watchdog"],
  );
  assert.deepEqual(
    kinds(
      "test('x', { timeout: 57_629 }, async () => { await child.exited; });",
      { ...integration },
      "packages/daemon/test/task-squad-orchestration.integration.test.mjs",
    ),
    ["contention-watchdog"],
  );
  assert.deepEqual(
    kinds(
      "test('x', { timeout: 57_630 }, async () => { await child.exited; });",
      { ...integration },
      "packages/daemon/test/task-squad-orchestration.integration.test.mjs",
    ),
    [],
  );
  // An unbounded predicate read is hang-guarded by the node:test timeout and has no wall-clock
  // judgment; only a call that carries a deadline is a bounded poller.
  assert.deepEqual(kinds("async function waitForReady() { for (;;) { if (await ready()) return; } }"), []);
  assert.deepEqual(
    kinds(
      "import { waitForCondition } from '../../tools/fixtures/wait-for-condition.ts'; await waitForCondition(ready, 'ready');",
    ),
    [],
  );
  assert.deepEqual(
    kinds(
      "import { waitForCondition } from '../../tools/fixtures/wait-for-condition.ts'; await waitForCondition(ready, 'ready', { timeoutMs: 1 });",
    ),
    ["poll-helper"],
  );
  assert.deepEqual(
    kinds("import { eventuallyValue } from './fixtures/runtime-ingress.ts'; await eventuallyValue(read);"),
    [],
  );
  assert.deepEqual(
    kinds("import { eventuallyValue } from './fixtures/runtime-ingress.ts'; await eventuallyValue(read, 10_000);"),
    ["poll-helper"],
  );
  // A bounded retry loop is backoff, not a wall-clock deadline, and an Atomics.wait blocks on the
  // state another thread publishes (a condition variable), not on elapsed time.
  assert.deepEqual(
    kinds("for (let attempt = 0; attempt < 4; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));"),
    [],
  );
  assert.deepEqual(kinds("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);"), []);
  // Promise.race against a resolving timer decides by the wall clock, not by an event. It is pinned
  // explicitly so a refactor of scheduled-timer cannot quietly stop reporting this shape.
  assert.deepEqual(
    kinds(
      "const outcome = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('hung'), 5_000))]);",
    ),
    ["scheduled-timer"],
  );
  // The same race with a fail-only timer at the hang-guard floor is a watchdog, not a judgment.
  assert.deepEqual(
    kinds(
      "const outcome = await Promise.race([exited, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('hung')), 20_000))]);",
    ),
    [],
  );
  const eventDriven =
    "import { waitForArrival } from '../../tools/fixtures/event-arrival.ts';\n" +
    "test('x', async () => { const value = await waitForArrival(() => store.read(), (arrive) => store.subscribe(arrive)); });";
  assert.deepEqual(kinds(eventDriven), []);
  // The production lane keeps its narrower CH3 kinds: an elapsed-time read or a long timer is not a poll there.
  assert.equal(
    lint(noPollSpin, "const deadline = Date.now() + 5000; if (Date.now() > deadline) stop(); setTimeout(stop, 2000);")
      .length,
    0,
  );
});

// A synchronous bridge is an awaited sub-250 ms promise sleep, not a product timer or a UI debounce.
test("G3 all test tiers reject measured elapsed upper bounds without judging fixture data", () => {
  const kinds = (source, filename = "tools/analysis.test.mjs") =>
    lint(noPollSpin, source, { tests: true }, filename).map((message) => /#([a-z-]+)$/u.exec(message.message)?.[1]);
  for (const source of [
    "assert.ok(result.durationMs < 1500);",
    "const report = { withinBudget: observed.cpuPercent < 2 };",
    "assert.ok(600 > cpuMs);",
    "assert.ok(metrics.statusP99 <= 1000);",
    "assert.ok(report.p95Ms < 500);",
    "assert.ok(p95 < 10);",
    "assert.ok(readMs[Math.ceil(readMs.length * 0.95) - 1] < 2000);",
    "assert.ok(span.endedAtMs - span.startedAtMs < 20);",
    "const budget = windows ? 30000 : 3000; assert.ok(writeMs < budget);",
    "assert.ok(result.analysisDurationMs <= 1500);",
    "const result = { durationMs: measure() }; assert.ok(result.durationMs < 1500);",
    "assert.ok(1500 > result['durationMs']);",
    "const start = Date.now(); const result = { durationMs: 0 }; result.durationMs = Date.now() - start; assert.ok(result.durationMs < 500);",
    "let result = { durationMs: 0 }; result = measure(); assert.ok(result.durationMs < 500);",
    "assert.ok(elapsedMs <= 500);",
    "const budget = 500; assert.ok(result.latencyMs < budget);",
    "const budget = 2 * 1000; assert.ok(result.durationMs < budget);",
    "const t0 = performance.now(); assert.ok(performance.now() - t0 < 500);",
    "const t0 = Date.now(); const elapsed = Date.now() - t0; assert.ok(elapsed < 500);",
    "const start = Date.now(); let elapsedMs = 0; elapsedMs = Date.now() - start; assert.ok(elapsedMs <= 500);",
    "const start = Date.now(); const end = Date.now(); assert.ok(end - start < 500);",
    "let start = 0, end = 0; start = performance.now(); end = performance.now(); assert.ok(end - start <= 500);",
    "const start = Date.now(); let sample = 0; sample = Date.now() - start; const alias = sample; assert.ok(alias < 500);",
    "function fixture() { const elapsedMs = 0; } function check(elapsedMs) { assert.ok(elapsedMs < 500); }",
  ]) {
    assert.deepEqual(kinds(source), ["clock-speed"], source);
    assert.deepEqual(kinds(source, "packages/example/test/analysis.integration.test.mjs"), ["clock-speed"], source);
  }
  for (const source of [
    "assert.ok(result.moduleCount < 1500);",
    "const input = { cpuPercent: 1 }; assert.ok(input.cpuPercent < 2);",
    "assert.ok(p95 >= 0);",
    "assert.ok(result.durationMs >= 0);",
    "const elapsedMs = 1200; assert.ok(elapsedMs < 1500);",
    "let elapsedMs = 0; elapsedMs = 1200; assert.ok(elapsedMs < 1500);",
    "const start = 100; const end = 200; assert.ok(end - start < 500);",
    "function fixture() { let elapsedMs = 0; elapsedMs = Date.now(); } function check() { const elapsedMs = 0; assert.ok(elapsedMs < 500); }",
    "const input = { durationMs: 1200 }; assert.ok(input.durationMs < 1500); validate(input);",
    "const input = { durationMs: 0 }; input.durationMs = 1200; assert.ok(input.durationMs < 1500);",
    "const budget = 1200; const input = { durationMs: budget }; assert.ok(input.durationMs < 1500);",
    "validate(JSON.parse('{\"durationMs\":1200}'));",
    "test('x', { timeout: 20_000 }, async () => { await child.exited; });",
    "await new Promise((_resolve, reject) => setTimeout(() => reject(new Error('hung')), 20_000));",
  ]) {
    assert.deepEqual(kinds(source), [], source);
    assert.deepEqual(kinds(source, "packages/example/test/analysis.integration.test.mjs"), [], source);
  }
  // Pure timing-policy and rule fixture strings are not evaluated code and need no file exemption.
  assert.deepEqual(kinds("const fixture = 'assert.ok(result.durationMs < 1500)';"), []);
  assert.deepEqual(kinds("const start = performance.now(); while (performance.now() - start < 10) { work(); }"), []);
  assert.deepEqual(lint(noPollSpin, "if (result.durationMs < 1500) record();"), []);
});

test("G3 production lane reports awaited short sleeps but not product timers", () => {
  const production = { integration: false },
    kinds = (source) =>
      lint(noPollSpin, source, production, "packages/example/src/bridge.mjs").map(
        (message) => /#([a-z-]+)$/u.exec(message.message)?.[1],
      );
  assert.deepEqual(kinds("await new Promise((resolve) => setTimeout(resolve, 10));"), ["short-timer"]);
  assert.deepEqual(kinds("for (;;) { await new Promise((resolve) => setTimeout(resolve, 10)); }"), ["short-timer"]);
  assert.deepEqual(
    kinds("for (let attempt = 0; attempt < 4; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));"),
    [],
  );
  assert.deepEqual(kinds("const force = setTimeout(() => child.kill('SIGKILL'), 100);"), []);
  assert.deepEqual(kinds("window.setTimeout(() => setDebounced(search), 150);"), []);
});

// The ceiling is a shrink-only ratchet: every batch that deletes entries must lower it in the same
// commit, so "the exemptions stopped shrinking" shows up here even though the gate's fixture runs
// deliberately skip the ceiling. This is the exact-sync half of the ratchet.
test("G3 poll-spin allowlist ceiling equals the current exception count", () => {
  const source = readFileSync(path.join(repoRoot, "tools/check-poll-spin-boundary.mjs"), "utf8"),
    ceiling = /const allowlistCeiling = (\d+);/u.exec(source)?.[1],
    allowlist = JSON.parse(
      readFileSync(path.join(repoRoot, "tools/gate-allowlists/check-poll-spin-boundary.json"), "utf8"),
    );
  assert.ok(ceiling, "check-poll-spin-boundary.mjs must declare allowlistCeiling");
  assert.equal(
    Number(ceiling),
    allowlist.entries.exceptions.length,
    "lower allowlistCeiling to the new exception count in the same commit that deletes entries",
  );
});

test("G3 integration exact-sync: a new now()+N deadline loop fails and its waitForArrival rewrite passes", (t) => {
  const root = fixture(t),
    file = path.join(root, "packages/example/test/flow.test.ts"),
    spec = path.join(root, "tools/flow.spec.mjs"),
    legacy = path.join(root, "tools/legacy.integration.test.mjs"),
    contract = path.join(root, "packages/example/test/contract.integration.test.ts"),
    deadlineLoop =
      "test('flow', async () => {\n" +
      "  const deadline = Date.now() + 10_000;\n" +
      "  while (!(await child.ready()) && Date.now() < deadline) await delay(20);\n" +
      "});\n";
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(path.join(root, "packages/example/src/clean.ts"), "export const clean = true;\n");
  assert.equal(run("tools/check-poll-spin-boundary.mjs", root, "--update").status, 0);
  writeFileSync(contract, "// harness-test-tier: contract\n" + deadlineLoop);
  const contractOnly = run("tools/check-poll-spin-boundary.mjs", root);
  writeFileSync(file, "// harness-test-tier: integration\r\n" + deadlineLoop);
  writeFileSync(spec, "// harness-test-tier: integration\nsetInterval(() => child.send('probe'), 5);\n");
  writeFileSync(legacy, "setInterval(() => child.send('legacy probe'), 5);\n");
  const rejected = run("tools/check-poll-spin-boundary.mjs", root);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /unlisted: packages\/example\/test\/flow\.test\.ts#<module>#clock-deadline/u);
  assert.match(rejected.stderr, /unlisted: packages\/example\/test\/flow\.test\.ts#<module>#clock-loop/u);
  assert.match(rejected.stderr, /unlisted: tools\/flow\.spec\.mjs#<module>#scheduled-timer/u);
  assert.match(rejected.stderr, /unlisted: tools\/legacy\.integration\.test\.mjs#<module>#scheduled-timer/u);
  assert.equal(contractOnly.status, 0, contractOnly.stderr);
  writeFileSync(spec, "// harness-test-tier: integration\nawait child.exited;\n");
  writeFileSync(legacy, "await child.exited;\n");
  writeFileSync(
    file,
    "// harness-test-tier: integration\n" +
      "import { waitForArrival } from '../../../tools/fixtures/event-arrival.ts';\n" +
      "test('flow', async () => {\n" +
      "  await waitForArrival(() => (child.readyNow() ? true : null), (arrive) => child.onMessage(arrive));\n" +
      "});\n",
  );
  const accepted = run("tools/check-poll-spin-boundary.mjs", root);
  assert.equal(accepted.status, 0, accepted.stderr);
});

test("G3 exact-sync scans fast/contract tests in both roots and all supported extensions", (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "packages/example/src/clean.ts"), "export const clean = true;\n");
  assert.equal(run("tools/check-poll-spin-boundary.mjs", root, "--update").status, 0);
  for (const file of [
    ...["ts", "tsx", "mjs", "js"].map((ext) => `packages/example/test/analysis.test.${ext}`),
    ...["ts", "mjs", "js"].map((ext) => `tools/analysis.test.${ext}`),
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "assert.ok(result.durationMs < 1500);\n");
  }
  const rejected = run("tools/check-poll-spin-boundary.mjs", root);
  assert.notEqual(rejected.status, 0);
  assert.equal((rejected.stderr.match(/unlisted: .*#<module>#clock-speed/gu) ?? []).length, 7, rejected.stderr);
  for (const directory of ["packages/example/test", "tools"]) {
    for (const ext of directory === "tools" ? ["ts", "mjs", "js"] : ["ts", "tsx", "mjs", "js"])
      writeFileSync(path.join(root, directory, `analysis.test.${ext}`), "assert.ok(result.moduleCount < 1500);\n");
  }
  const accepted = run("tools/check-poll-spin-boundary.mjs", root);
  assert.equal(accepted.status, 0, accepted.stderr);
});

test("G3 changed-path selection includes fast and contract test consumers", () => {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "tools/gate-manifest.json"), "utf8"));
  for (const file of [
    "tools/analyze-module-closure.test.mjs",
    "packages/example/test/contract.test.tsx",
    "tools/flow.spec.mjs",
    "tools/test-tier-manifest.mjs",
  ]) {
    const options = { ...parseManifestGateArgs(["--changed", "origin/main"]), changedPaths: [file] };
    assert.ok(
      buildManifestGatePlan(manifest, options).some(({ id }) => id === "check-poll-spin-boundary"),
      file,
    );
  }
});

test("G4 catch-and-substitute rejects another producer unless baselined", () => {
  const source =
    "async function load() { try { return await primary(); } catch (error) { consumeKnownError(error); return fallback(); } }";
  assert.match(lint(noSwallowedFailure, source)[0].message, /another producer/u);
  assert.equal(
    lint(noSwallowedFailure, source, { substitutionBaseline: ["packages/example/src/new.js#load"] }).length,
    0,
  );
});

// dec_4190D5EA63D9DD208CE946F133: precise source-process unavailability consumption.
test("G4 command witness registration authorizes only its named consumer and detects removal", async (t) => {
  const root = fixture(t);
  try {
    const source = "packages/daemon/src/daemon-host/task-witness-runner.ts";
    const key = `${source}#runCompletionSources`;
    const production = JSON.parse(
      readFileSync(path.join(repoRoot, "tools/gate-allowlists/check-fallback-boundaries.json"), "utf8"),
    );
    assert.ok(production.entries.consumeKnownError.includes(key));
    assert.equal(production.rationales[key].errors, "witness_unavailable");
    mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
    const body =
      "export function runCompletionSources() { try { collect(); } catch(error) { if(error.code !== 'witness_unavailable') throw error; consumeKnownError(error); } }\n";
    writeFileSync(path.join(root, source), body);
    writeFileSync(
      path.join(root, "tools/gate-allowlists/check-fallback-boundaries.json"),
      JSON.stringify({
        schema: production.schema,
        gateId: production.gateId,
        entries: { consumeKnownError: [key], fullHistoryScans: [], catchSubstitutions: [] },
      }),
    );
    const accepted = await runFallbackCheck(root);
    assert.equal(accepted.status, 0, accepted.stderr);
    writeFileSync(path.join(root, source), body + "export function unrelated(error) { consumeKnownError(error); }\n");
    assert.match((await runFallbackCheck(root)).stderr, /unlisted: .*#unrelated/u);
    writeFileSync(path.join(root, source), "export {};\n");
    assert.match((await runFallbackCheck(root)).stderr, /stale: .*#runCompletionSources/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// dec_5EC2631352B17EE2BF4979E37E: same-generation corruption must surface unchanged.
test("G4 rejects restoring the retired physical worktree error consumer", async (t) => {
  const root = fixture(t);
  const source = "packages/storage/src/store/sqlite-task-event-publication.ts";
  const key = `${source}#physicalWorktreeRevision`;
  const production = JSON.parse(
    readFileSync(path.join(repoRoot, "tools/gate-allowlists/check-fallback-boundaries.json"), "utf8"),
  );
  assert.equal(production.entries.consumeKnownError.includes(key), false);
  mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
  writeFileSync(path.join(root, source), "export function physicalWorktreeRevision() { return readManifest(); }\n");
  writeFileSync(
    path.join(root, "tools/gate-allowlists/check-fallback-boundaries.json"),
    JSON.stringify({
      schema: production.schema,
      gateId: production.gateId,
      entries: { consumeKnownError: [], fullHistoryScans: [], catchSubstitutions: [] },
    }),
  );
  const accepted = await runFallbackCheck(root);
  assert.equal(accepted.status, 0, accepted.stderr);
  writeFileSync(
    path.join(root, source),
    "export function physicalWorktreeRevision() { try { return readManifest(); } catch(error) { consumeKnownError(error); return 0; } }\n",
  );
  const rejected = await runFallbackCheck(root);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /unlisted: .*#physicalWorktreeRevision/u);
});
