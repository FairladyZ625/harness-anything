/**
 * check-poll-spin-boundary — the one ratchet gate for polling and wall-clock waits.
 *
 * Lanes. One ESLint rule (tools/gates/eslint-rules/no-poll-spin.js), one baseline file and one
 * exact-sync check cover production and test lanes:
 *   - production: packages/*\/src and tools/gates (dec_EF5F3820E81FB8A5266F1F3342 CH3);
 *   - integration tests: files declaring `// harness-test-tier: integration` on their first line
 *     (dec_25B3C380F6FB9D4D4A1E27921E CH1). The rule shares the test-tier manifest's header parser;
 *     helpers are covered through the `poll-helper` kind at the call site.
 *   - all tests: .test and .spec files under packages/ and tools/
 *     reject elapsed-wall-clock upper bounds (clock-speed), including fast/contract tests.
 *
 * Integration kinds (AST, reported as file#enclosing-symbol#kind):
 *   clock-deadline   a comparison against Date.now()/performance.now(), or `deadline - now()`;
 *   clock-loop       a while/do-while whose test reads the clock;
 *   scheduled-timer  setTimeout/setInterval whose callback schedules product state (send, destroy,
 *                    assign, abort, resolve with a value) instead of only completing a delay;
 *   short-watchdog   a fail-only timer whose delay resolves below 20 s: a speed assertion;
 *   poll-helper      a call to tools/fixtures/wait-for-condition.ts or an imported eventually*.
 *   clock-speed      an elapsed clock difference or durationMs/elapsedMs/latencyMs upper bound.
 *
 * Correctness wait vs hang guard. A correctness wait decides when the test may look again by the
 * wall clock: a deadline, a timer that schedules what the product should do, or a bounded poller.
 * An unbounded predicate read has no wall-clock judgment in it; its hang guard is the node:test
 * `timeout` option (owner ruling 2026-11-09). Event waits go through waitForArrival/read helpers in
 * tools/fixtures/event-arrival.ts. A hang guard only ends a stuck test as failed and never asserts
 * speed: the node:test `timeout` option, or a fail-only timer at least 20 s. Hang guards are not
 * reported.
 *
 * Baseline. tools/gate-allowlists/check-poll-spin-boundary.json lists every reported key with
 * event, ref and reason. The check is exact: a new key fails as `unlisted`, a key whose site was
 * converted fails as `stale` until its entry is deleted, so the list only shrinks. `--update`
 * rewrites it and is for intentional removals only.
 *
 * Fixtures. tools/gates/test/syntax-boundaries.test.mjs holds the positive fixtures (each kind is
 * reported, a new now()+N deadline loop fails the gate) and the negative ones (waitForArrival,
 * node:test timeout, fail-only watchdogs pass). An explicit fixture root also accepts legacy,
 * unmarked integration fixture names.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import noPollSpin from "./gates/eslint-rules/no-poll-spin.js";

const gateId = "check-poll-spin-boundary";
const allowlistPath = `tools/gate-allowlists/${gateId}.json`;
const args = process.argv.slice(2);
const update = args.includes("--update");
const changed = args.includes("--changed");
const allowlistOnly = args.includes("--allowlist-only");
const rootArg = args.find(
  (argument) => argument !== "--update" && argument !== "--changed" && argument !== "--allowlist-only",
);
if (changed && (update || allowlistOnly || rootArg !== undefined))
  throw new Error("--changed cannot be combined with --update, --allowlist-only, or a fixture root");
if (allowlistOnly && (update || rootArg !== undefined))
  throw new Error("--allowlist-only cannot be combined with --update or a fixture root");
const root = path.resolve(rootArg ?? process.cwd());
// Shrink-only ratchet. Keep this equal to the current exception count: a batch that converts waits
// and deletes entries lowers it in the same commit, so "the exemptions stopped shrinking" is visible
// as a number that did not move. Growth past the ceiling fails, which is the point: a new wait site
// must be converted or carry an explicit decision, not a quiet append. Fixture runs pass an explicit
// root and test exact-sync against their own allowlist, so they are not ratcheted.
const allowlistCeiling = 0;
const enforceCeiling = rootArg === undefined && !update;
// Production sources (dec_EF5F3820E81FB8A5266F1F3342 CH3) and all test tiers
// (dec_25B3C380F6FB9D4D4A1E27921E CH1) share one rule, one baseline and one exact-sync ratchet; the
// test lane adds speed assertions to every tier and integration-only wait kinds by tier header.
const testPatterns = ["packages/**/*.{test,spec}.{ts,tsx,mjs,js}", "tools/**/*.{test,spec}.{ts,mjs,js}"];
const lanes = [
  { patterns: ["packages/*/src/**/*.{ts,tsx,js,mjs}", "tools/gates/**/*.{js,mjs}"], tests: false },
  { patterns: testPatterns, tests: true },
];
function matchesLane(file, tests) {
  // ESLint scans dotfiles, while path.matchesGlob excludes hidden path segments.
  if (tests) {
    return /^(?:packages\/.*\.(?:test|spec)\.(?:ts|tsx|mjs|js)|tools\/.*\.(?:test|spec)\.(?:ts|mjs|js))$/su.test(file);
  }
  return /^(?:packages\/[^/]+\/src\/.*\.(?:ts|tsx|js|mjs)|tools\/gates\/.*\.(?:js|mjs))$/su.test(file);
}
// Rule and tier-parser changes can affect unchanged files. The full CI entry
// also uses the original scan, while quick-static supplies NUL-delimited paths.
const sharedInputs = [
  "tools/gates/eslint-rules/no-poll-spin.js",
  "tools/test-tier-manifest.mjs",
  "package-lock.json",
  allowlistPath,
];
const changedPaths = changed ? readFileSync(0, "utf8").split("\0").filter(Boolean) : [];
const scoped = changed && allowlistCeiling === 0 && !changedPaths.some((file) => sharedInputs.includes(file));
const keys = new Set();
const oxlintBin = path.join(root, "node_modules/oxlint/bin/oxlint");
const oxlintConfig = path.join(root, ".oxlintrc.json");
let usedOxlintFastPass = false;
if (allowlistOnly && allowlistCeiling === 0) {
  usedOxlintFastPass = true;
} else if (
  !update &&
  !scoped &&
  rootArg === undefined &&
  allowlistCeiling === 0 &&
  existsSync(oxlintBin) &&
  existsSync(oxlintConfig)
) {
  const oxRes = spawnSync(
    process.execPath,
    [oxlintBin, "--quiet", "--threads", "4", "--format", "json", "--config", oxlintConfig, "packages", "tools"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  if (!oxRes.error && oxRes.stdout) {
    try {
      const parsed = JSON.parse(oxRes.stdout);
      for (const diag of parsed.diagnostics ?? []) {
        if (diag.code === "ha(no-poll-spin)") {
          const key = /Baseline key: (.+)$/su.exec(diag.message ?? "")?.[1];
          if (key) keys.add(key);
        }
      }
      usedOxlintFastPass = true;
    } catch {
      // fall back to ESLint
    }
  }
}
if (!usedOxlintFastPass) {
  const [{ ESLint }, { default: tsParser }] = await Promise.all([
    import("eslint"),
    import("@typescript-eslint/parser"),
  ]);
  for (const lane of lanes) {
    const files = scoped
      ? changedPaths.filter(
          (file) =>
            matchesLane(file, lane.tests) && statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile(),
        )
      : lane.patterns;
    if (files.length === 0) continue;
    const eslint = new ESLint({
      cwd: root,
      globInputPaths: !scoped,
      overrideConfigFile: true,
      errorOnUnmatchedPattern: false,
      overrideConfig: [
        ...(!lane.tests ? [{ ignores: testPatterns }] : []),
        {
          files: ["**/*.{js,mjs,ts,tsx}"],
          languageOptions: { parser: tsParser, parserOptions: { ecmaVersion: 2024, sourceType: "module" } },
          plugins: { ha: { rules: { "no-poll-spin": noPollSpin } } },
          rules: {
            "ha/no-poll-spin": [
              "error",
              { baseline: [], root, tests: lane.tests, legacyFixtureNames: rootArg !== undefined },
            ],
          },
        },
      ],
    });
    for (const result of await eslint.lintFiles(files)) {
      if (result.filePath.endsWith("no-poll-spin.js")) continue;
      for (const message of result.messages) {
        const key = /Baseline key: (.+)$/su.exec(message.message)?.[1];
        if (key) keys.add(key);
      }
    }
  }
}
if (update) {
  const exceptions = [...keys].sort().map((key) =>
    /\.(?:test|spec)\./u.test(key)
      ? {
          key,
          event: "baseline-2026-11-08: test judges correctness by the wall clock",
          ref: "dec_25B3C380F6FB9D4D4A1E27921E",
          reason:
            "Existing wall-clock judgment at the CH1 baseline; use events or structural assertions and delete this entry.",
        }
      : {
          key,
          event: "baseline-2026-09-10: no awaitable completion event is exposed by the current API",
          ref: "dec_EF5F3820E81FB8A5266F1F3342",
          reason: "Existing polling or synchronous bridge at the CH3 baseline.",
        },
  );
  const document = { schema: "harness-anything/gate-allowlist/v1", gateId, entries: { exceptions } };
  await writeFile(path.join(root, allowlistPath), `${JSON.stringify(document, null, 2)}\n`);
}
const document = JSON.parse(await readFile(path.join(root, allowlistPath), "utf8"));
const entries = document.entries.exceptions;
if (enforceCeiling && entries.length !== allowlistCeiling)
  throw new Error(
    `poll-spin allowlist has ${entries.length} exceptions but the ceiling is ${allowlistCeiling}: ` +
      (entries.length > allowlistCeiling
        ? "the ceiling may only shrink; convert the wait instead of appending an entry"
        : `lower allowlistCeiling in tools/check-poll-spin-boundary.mjs to ${entries.length} in the same commit`),
  );
for (const field of ["key", "event", "ref", "reason"]) {
  if (entries.some((entry) => typeof entry[field] !== "string" || !entry[field]))
    throw new Error(`poll-spin allowlist entry missing ${field}`);
}
const expected = new Set(entries.map((entry) => entry.key));
const missing = [...keys].filter((key) => !expected.has(key));
const stale = [...expected].filter((key) => !keys.has(key));
if (missing.length || stale.length)
  throw new Error(
    [
      ...missing.map((key) => `unlisted: ${key}`),
      ...stale.map((key) => `stale: ${key}`),
      `update ${allowlistPath} with event, ref, and reason`,
    ].join("\n"),
  );
console.log(`${gateId}: ${keys.size} allowed sites`);
