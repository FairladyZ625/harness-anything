// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { createWallClockReceipt, readWallClockReceipt, renderWallClockReceipt } from "./wall-clock-receipt.mjs";

// A bounded wait whose timer never keeps the test process alive on its own.
function boundedWait(ms) {
  return new Promise((resolveWait) => {
    const timer = setTimeout(resolveWait, ms);
    timer.unref();
  });
}
import {
  collectSlowTests,
  coverageReporterArgs,
  excludeTestFilesByNames,
  ensureFreshBuild,
  filterTestFilesByNames,
  filterTestFilesByPrefixes,
  formatIntegrationBudgetMessage,
  formatSlowTestSummary,
  parseChangedFilesList,
  parseCompletedTestLine,
  parseRunnerArgs,
  partitionIntegrationWeightOverruns,
  partitionTestFiles,
  planTestFileTimeouts,
  testOrdinalInPartition,
  testChildEnvironment,
  resolveTestConcurrency,
  runsCliEntry,
  selectTestFiles,
  validateManifest,
  WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS,
} from "./node-test-runner-lib.mjs";
import {
  deriveTestTierManifest,
  discoverTestFileTimeouts,
  discoverTestFiles,
  discoverTestTierManifest,
  parseTestFileTimeoutMarker,
  parseTestTierMarker,
  testTierNames,
} from "./test-tier-manifest.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

test("parseRunnerArgs accepts tier and slow summary options", () => {
  assert.deepEqual(parseRunnerArgs(["--tier", "fast", "--slow-threshold-ms", "250", "--slow-limit=3"], testTierNames), {
    tier: "fast",
    list: false,
    slowThresholdMs: 250,
    slowLimit: 3,
    concurrency: undefined,
    shard: undefined,
    coverage: undefined,
    prefixes: [],
    files: [],
  });
});

test("parseRunnerArgs accepts an lcov destination", () => {
  assert.equal(
    parseRunnerArgs(["--coverage", "/tmp/integration.lcov"], testTierNames).coverage,
    "/tmp/integration.lcov",
  );
  assert.deepEqual(coverageReporterArgs("/tmp/integration.lcov"), [
    "--experimental-test-coverage",
    "--test-reporter=lcov",
    "--test-reporter-destination=/tmp/integration.lcov",
  ]);
  assert.deepEqual(coverageReporterArgs(undefined), []);
});

test("parseRunnerArgs accepts a concurrency cap", () => {
  assert.equal(parseRunnerArgs(["--concurrency", "4"], testTierNames).concurrency, 4);
  assert.equal(parseRunnerArgs(["--concurrency=2"], testTierNames).concurrency, 2);
  assert.throws(() => parseRunnerArgs(["--concurrency", "x"], testTierNames), /--concurrency/u);
});

test("parseRunnerArgs accepts integration shards only for the integration tier", () => {
  assert.equal(parseRunnerArgs(["--tier", "integration", "--shard", "3"], testTierNames).shard, "3");
  assert.equal(parseRunnerArgs(["--tier=integration", "--shard=2"], testTierNames).shard, "2");
  assert.throws(() => parseRunnerArgs(["--tier", "fast", "--shard", "1"], testTierNames), /--shard is only supported/u);
});

test("parseRunnerArgs rejects unknown tiers and options", () => {
  assert.throws(() => parseRunnerArgs(["--tier", "unit"], testTierNames), /unknown test tier/u);
  assert.throws(() => parseRunnerArgs(["--bogus"], testTierNames), /unknown run-node-tests option/u);
});

test("runner can exclude only the explicitly named test files", () => {
  const files = ["business.test.mjs", "tools/gates/test/ontology-durable-action-authorization.test.mjs"];
  assert.deepEqual(excludeTestFilesByNames(files, [files[1]]), [files[0]]);
  assert.deepEqual(excludeTestFilesByNames(files, []), files);
  assert.deepEqual(excludeTestFilesByNames(files, ["unrelated.test.mjs"]), files);
});

test("parseRunnerArgs accepts safe repository-relative test prefixes", () => {
  assert.deepEqual(parseRunnerArgs(["--prefix", "tools", "--prefix=packages/kernel/"], testTierNames).prefixes, [
    "tools/",
    "packages/kernel/",
  ]);
  assert.throws(() => parseRunnerArgs(["--prefix", "../outside"], testTierNames), /repository-relative/u);
});

test("parseRunnerArgs accepts safe repository-relative test files", () => {
  assert.deepEqual(
    parseRunnerArgs(
      ["--file", "tools/run-node-tests.test.mjs", "--file=packages/kernel/test/domain/domain-status.test.ts"],
      testTierNames,
    ).files,
    ["tools/run-node-tests.test.mjs", "packages/kernel/test/domain/domain-status.test.ts"],
  );
  assert.throws(
    () => parseRunnerArgs(["--file", "../outside.test.mjs"], testTierNames),
    /repository-relative test file/u,
  );
  assert.throws(
    () => parseRunnerArgs(["--file", "tools/not-a-test.mjs"], testTierNames),
    /repository-relative test file/u,
  );
  assert.throws(
    () => parseRunnerArgs(["--tier", "integration", "--shard", "1", "--file", "tools/a.test.mjs"], testTierNames),
    /cannot be combined/u,
  );
});

test("filterTestFilesByPrefixes keeps only selected repository paths", () => {
  assert.deepEqual(
    filterTestFilesByPrefixes(
      ["tools/a.test.mjs", "packages/kernel/b.test.ts", "packages/gui/c.test.ts"],
      ["tools/", "packages/kernel/"],
    ),
    ["tools/a.test.mjs", "packages/kernel/b.test.ts"],
  );
});

test("filterTestFilesByNames keeps only exact selected repository paths", () => {
  assert.deepEqual(
    filterTestFilesByNames(
      ["tools/a.test.mjs", "packages/kernel/b.test.ts", "packages/gui/c.test.ts"],
      ["packages/kernel/b.test.ts", "tools/a.test.mjs"],
    ),
    ["tools/a.test.mjs", "packages/kernel/b.test.ts"],
  );
});

test("partitionTestFiles covers a tier exactly and repeats only declared shared files", () => {
  const files = ["a.test.mjs", "b.test.mjs", "shared.test.mjs", "c.test.mjs", "d.test.mjs"];
  const first = partitionTestFiles(files, "1/2", ["shared.test.mjs"]);
  const second = partitionTestFiles(files, "2/2", ["shared.test.mjs"]);
  assert.deepEqual(first, ["a.test.mjs", "shared.test.mjs", "d.test.mjs"]);
  assert.deepEqual(second, ["b.test.mjs", "shared.test.mjs", "c.test.mjs"]);
  assert.deepEqual([...new Set([...first, ...second])].sort(), files.sort());
  assert.throws(() => partitionTestFiles(files, "0/2"), /index from 1 to count/u);
});

test("measured file partitions balance durations and preserve the exact discovered set", () => {
  const files = [
    "heavy-a.test.mjs",
    "heavy-b.test.mjs",
    "heavy-c.test.mjs",
    "light-a.test.mjs",
    "light-b.test.mjs",
    "light-c.test.mjs",
  ];
  const weights = {
    "heavy-a.test.mjs": 100_000,
    "heavy-b.test.mjs": 90_000,
    "heavy-c.test.mjs": 80_000,
    "light-a.test.mjs": 1_000,
    "light-b.test.mjs": 1_000,
    "light-c.test.mjs": 1_000,
  };
  const measured = Array.from({ length: 2 }, (_, index) =>
    partitionTestFiles(files, `${index + 1}/2`, [], { strategy: "measured", weightOverrides: weights }),
  );
  const ordinal = Array.from({ length: 2 }, (_, index) => partitionTestFiles(files, `${index + 1}/2`));
  const load = (partition) => partition.reduce((sum, file) => sum + (weights[file] ?? 0), 0);
  assert.ok(Math.max(...measured.map(load)) < Math.max(...ordinal.map(load)));
  assert.deepEqual(measured.flat().sort(), files.sort());
  assert.deepEqual(
    measured[0].filter((file) => measured[1].includes(file)),
    [],
  );
});

test("CI file partitions cover every fast and contract file and share the durable mutation suite only when selected", () => {
  const workflow = parse(readFileSync(path.join(repoRoot, ".github/workflows/rewrite-ci.yml"), "utf8"));
  const job = workflow.jobs["fast-contract"];
  assert.equal(job.env.HARNESS_TEST_PARTITION_STRATEGY, "measured");
  assert.equal(job.env.HARNESS_TEST_CONCURRENCY, 4);
  const sharedFile = "tools/gates/test/ontology-durable-action-authorization.test.mjs";
  assert.equal(
    job.env.HARNESS_TEST_PARTITION_SHARED_FILES,
    `\${{ needs.install.outputs.authorizationGateMeta == 'true' && '${sharedFile}' || '' }}`,
  );
  assert.equal(
    job.env.HARNESS_TEST_EXCLUDED_FILES,
    `\${{ needs.install.outputs.authorizationGateMeta != 'true' && '${sharedFile}' || '' }}`,
  );
  const allFiles = discoverTestTierManifest(repoRoot);
  const shared = [sharedFile];
  const tiers = allFiles;
  assert.deepEqual(Object.values(tiers).flat().sort(), discoverTestFiles(repoRoot).sort());
  const weights = JSON.parse(readFileSync(path.join(repoRoot, "tools/fast-contract-test-weights.json"), "utf8"));
  const indices = job.strategy.matrix.partition;
  assert.deepEqual(indices, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(job.env.HARNESS_TEST_PARTITION, `\${{ matrix.partition }}/${indices.length}`);
  for (const tier of ["fast", "contract"]) {
    const files = tiers[tier];
    const sharedInTier = shared.filter((file) => files.includes(file));
    const partitions = indices.map((index) =>
      partitionTestFiles(files, `${index}/${indices.length}`, shared, {
        strategy: "measured",
        weightOverrides: weights,
      }),
    );
    for (const partition of partitions) {
      assert.deepEqual(
        partition.filter((file) => shared.includes(file)),
        sharedInTier,
      );
      assert.deepEqual(partition.slice(0, sharedInTier.length), sharedInTier);
    }
    assert.deepEqual([...new Set(partitions.flat())].sort(), [...files].sort());
    assert.deepEqual(
      partitions
        .flat()
        .filter((file) => !shared.includes(file))
        .sort(),
      files.filter((file) => !shared.includes(file)).sort(),
      `${tier} non-shared files must each run on exactly one partition`,
    );
    for (const file of files.filter((file) => !shared.includes(file) && file !== "tools/run-node-tests.test.mjs")) {
      assert.doesNotMatch(
        readFileSync(path.join(repoRoot, file), "utf8"),
        /process\.env\.HARNESS_TEST_PARTITION\b/u,
        file,
      );
    }
  }
});

test("testOrdinalInPartition splits the slow shared suite exactly by registration order", () => {
  const ordinals = Array.from({ length: 22 }, (_, ordinal) => ordinal);
  const first = ordinals.filter((ordinal) => testOrdinalInPartition(ordinal, "1/2"));
  const second = ordinals.filter((ordinal) => testOrdinalInPartition(ordinal, "2/2"));
  assert.deepEqual(first, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.deepEqual(second, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21]);
  assert.deepEqual(
    [...first, ...second].sort((left, right) => left - right),
    ordinals,
  );
  assert.equal(testOrdinalInPartition(0, undefined), true);
  assert.throws(() => testOrdinalInPartition(0, "1/1"), /index from 1 to count/u);
});

test("testOrdinalInPartition honors a complete weighted assignment", () => {
  const assignments = [2, 1, 1, 2, 3, 3];
  const selected = Array.from({ length: assignments.length }, (_, ordinal) =>
    [1, 2, 3].filter((partition) => testOrdinalInPartition(ordinal, `${partition}/3`, assignments)),
  );
  assert.deepEqual(
    selected,
    assignments.map((partition) => [partition]),
  );
  assert.throws(() => testOrdinalInPartition(6, "1/3", assignments), /cover this test ordinal/u);
  assert.throws(() => testOrdinalInPartition(0, "1/2", [1, 3]), /within the partition count/u);
});

test("runner partition reaches its selected suite and stops at the nested runner boundary", () => {
  const selectedSuiteEnvironment = testChildEnvironment({
    parent: {
      HARNESS_TEST_PARTITION: "2/2",
      HARNESS_TEST_PARTITION_SHARED_FILES: "shared.test.mjs",
      KEEP_FOR_CHILD: "present",
    },
    temporaryRoot: "/tmp/test-child-home",
    variableNames: [],
    forwardPartition: true,
  });
  assert.equal(selectedSuiteEnvironment.HARNESS_TEST_PARTITION, "2/2");
  assert.equal(selectedSuiteEnvironment.HARNESS_TEST_PARTITION_SHARED_FILES, "shared.test.mjs");
  assert.equal(selectedSuiteEnvironment.HARNESS_TEST_PARTITION_TEST_CHILD, "1");
  assert.equal(selectedSuiteEnvironment.KEEP_FOR_CHILD, "present");

  const nestedRunnerEnvironment = testChildEnvironment({
    parent: selectedSuiteEnvironment,
    temporaryRoot: "/tmp/nested-runner-home",
    variableNames: [],
    forwardPartition: true,
  });
  assert.equal(nestedRunnerEnvironment.HARNESS_TEST_PARTITION, undefined);
  assert.equal(nestedRunnerEnvironment.HARNESS_TEST_PARTITION_SHARED_FILES, undefined);
  assert.equal(nestedRunnerEnvironment.HARNESS_TEST_PARTITION_TEST_CHILD, undefined);
});

test("runner watchdog fails and names a file whose process keeps an open handle", () => {
  const childEnv = {
    ...process.env,
    HARNESS_RUNNER_OPEN_HANDLE_FIXTURE: "1",
    HARNESS_TEST_FILE_TIMEOUT_MS: "250",
  };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-watchdog"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: childEnv,
      timeout: 10_000,
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.error, undefined, output);
  assert.equal(result.status, 1, output);
  assert.match(
    output,
    /\[node-test-watchdog\] test file exceeded timeout: tools\/test-fixtures\/runner-watchdog\/open-handle\.test\.mjs/u,
  );
});

// A daemon started by a test is detached, so only the daemon itself can end with its test: it
// stops once the process named in HARNESS_DAEMON_OWNER_PID is gone. The runner has to name each
// test file's own process, replacing whatever owner the invoking shell happened to carry.
test("runner names each test file process as the owner of the daemons it starts", () => {
  const childEnv = {
    ...process.env,
    HARNESS_RUNNER_DAEMON_OWNER_FIXTURE: "1",
    HARNESS_DAEMON_OWNER_PID: "1",
    CLAUDE_CODE_SESSION_ID: "invoking-worker",
    CODEX_THREAD_ID: "invoking-worker",
    CODEX_SESSION_ID: "invoking-worker",
  };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-daemon-owner"],
    { cwd: repoRoot, encoding: "utf8", env: childEnv, timeout: 20_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.error, undefined, output);
  assert.equal(result.status, 0, output);
});

// Dropping the worker's HARNESS_DAEMON_USER_ROOT is not isolation on its own: every resolver that
// reads it falls back to `<home>/.harness`, so a fixture that names no user root of its own reaches
// the operator's real one. That is the leak that left a test daemon serving the real user root from
// a temporary build entry, so its successor respawned an entry whose checkout had already been deleted.
test("runner keeps an unconfigured test file out of the operator's daemon user root", () => {
  const operatorHome = mkdtempSync(path.join(os.tmpdir(), "ha-operator-home-")),
    childEnv = {
      ...process.env,
      HARNESS_RUNNER_HOME_ISOLATION_FIXTURE: "1",
      HARNESS_RUNNER_OPERATOR_HOME: operatorHome,
      HARNESS_DAEMON_USER_ROOT: path.join(operatorHome, ".harness"),
      HARNESS_DAEMON_ID: "invoking-worker",
    };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const result = spawnSync(
      process.execPath,
      ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-home-isolation"],
      { cwd: repoRoot, encoding: "utf8", env: childEnv, timeout: 20_000 },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.error, undefined, output);
    assert.equal(result.status, 0, output);
    assert.deepEqual(
      readdirSync(operatorHome),
      [],
      "an unconfigured test file must not write into the operator's home",
    );
  } finally {
    rmSync(operatorHome, { recursive: true, force: true });
  }
});

function runUnboundedFixture(extraEnv) {
  const childEnv = {
    ...process.env,
    HARNESS_RUNNER_UNBOUNDED_FIXTURE: "1",
    HARNESS_TEST_FILE_TIMEOUT_MS: "250",
  };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.CI;
  Object.assign(childEnv, extraEnv);
  const result = spawnSync(
    process.execPath,
    ["tools/run-node-tests.mjs", "--tier", "fast", "--file", "tools/stress/runner-unbounded-fixture.test.mjs"],
    { cwd: repoRoot, encoding: "utf8", env: childEnv, timeout: 20_000 },
  );
  return { result, output: `${result.stdout}\n${result.stderr}` };
}

test("an unbounded stress marker is honoured outside CI and ignored under CI", () => {
  const local = runUnboundedFixture({});
  assert.equal(local.result.status, 0, local.output);
  assert.doesNotMatch(local.output, /test file exceeded timeout/u);
  const ci = runUnboundedFixture({ CI: "true" });
  assert.equal(ci.result.status, 1, ci.output);
  assert.match(
    ci.output,
    /\[node-test-watchdog\] test file exceeded timeout: tools\/stress\/runner-unbounded-fixture\.test\.mjs/u,
  );
});

test("test file timeout markers allow stress opt-in and numeric values", () => {
  assert.equal(
    parseTestFileTimeoutMarker(
      "// harness-test-tier: integration\n// harness-test-file-timeout: none\n",
      "tools/stress/example.test.mjs",
    ),
    "none",
  );
  assert.equal(
    parseTestFileTimeoutMarker(
      "// harness-test-tier: fast\n// harness-test-file-timeout: 1234\n",
      "tools/example.test.mjs",
    ),
    1234,
  );
  assert.throws(
    () =>
      parseTestFileTimeoutMarker(
        "// harness-test-tier: fast\n// harness-test-file-timeout: none\n",
        "tools/example.test.mjs",
      ),
    /only allowed under tools\/stress/u,
  );
});

test("discoverTestFileTimeouts returns only explicit file overrides", () => {
  assert.deepEqual(
    discoverTestFileTimeouts(repoRoot, {
      roots: ["tools/test-fixtures/runner-watchdog"],
    }),
    {
      "tools/test-fixtures/runner-watchdog/a-completed.test.mjs": undefined,
      "tools/test-fixtures/runner-watchdog/companion.test.mjs": 10000,
      "tools/test-fixtures/runner-watchdog/open-handle.test.mjs": undefined,
    },
  );
});

test("a --prefix that selects nothing fails instead of reporting a clean run", () => {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const prefix of ["packages/does-not-exist", "tools/run-node-tests.test.mjs"]) {
    const result = spawnSync(process.execPath, ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", prefix], {
      cwd: repoRoot,
      encoding: "utf8",
      env: childEnv,
      timeout: 30_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /No test file in tier fast starts with any of/u);
  }
});

test("resolveTestConcurrency prefers the explicit flag over env and defaults", () => {
  assert.equal(
    resolveTestConcurrency({ flagConcurrency: 3, envConcurrency: "8", isCi: false, availableParallelism: 16 }),
    3,
  );
  assert.equal(
    resolveTestConcurrency({ flagConcurrency: 12, envConcurrency: undefined, isCi: true, availableParallelism: 16 }),
    12,
  );
});

test("resolveTestConcurrency honors HARNESS_TEST_CONCURRENCY when no flag is given", () => {
  assert.equal(
    resolveTestConcurrency({ flagConcurrency: undefined, envConcurrency: "8", isCi: false, availableParallelism: 16 }),
    8,
  );
  // A blank or invalid env value falls through to the default path.
  assert.equal(
    resolveTestConcurrency({ flagConcurrency: undefined, envConcurrency: "", isCi: true, availableParallelism: 16 }),
    undefined,
  );
  assert.equal(
    resolveTestConcurrency({ flagConcurrency: undefined, envConcurrency: "0", isCi: true, availableParallelism: 16 }),
    undefined,
  );
});

test("resolveTestConcurrency keeps node's default in CI with no explicit signal", () => {
  assert.equal(
    resolveTestConcurrency({
      flagConcurrency: undefined,
      envConcurrency: undefined,
      isCi: true,
      availableParallelism: 16,
    }),
    undefined,
  );
});

test("resolveTestConcurrency uses a fixed local per-session budget of two", () => {
  assert.equal(resolveTestConcurrency({ flagConcurrency: undefined, envConcurrency: undefined, isCi: false }), 2);
});

test("selectTestFiles fails closed when a test file is unclassified", () => {
  const result = selectTestFiles(["known.test.ts", "missing.test.ts"], { fast: ["known.test.ts"] }, "all");
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.errors, ["test file missing from tier manifest: missing.test.ts"]);
});

test("validateManifest rejects duplicates and missing manifest entries", () => {
  const validation = validateManifest(["a.test.ts"], {
    fast: ["a.test.ts"],
    contract: ["a.test.ts", "gone.test.ts"],
  });
  assert.deepEqual(validation.errors, [
    "test file appears in multiple tiers: a.test.ts (fast, contract)",
    "test tier manifest references missing file: contract: gone.test.ts",
  ]);
});

test("inline test tier markers derive the manifest", () => {
  const manifest = deriveTestTierManifest(
    ["fast.test.ts", "contract.test.ts", "new.test.ts"],
    (file) => `// harness-test-tier: ${file === "new.test.ts" ? "integration" : file.split(".")[0]}\n`,
  );
  assert.deepEqual(manifest, {
    fast: ["fast.test.ts"],
    contract: ["contract.test.ts"],
    integration: ["new.test.ts"],
  });
});

test("inline test tier markers fail closed when missing, repeated, or invalid", () => {
  assert.throws(
    () => parseTestTierMarker('import test from "node:test";\n', "missing.test.ts"),
    /test tier marker missing: missing\.test\.ts/u,
  );
  assert.throws(
    () => parseTestTierMarker("// harness-test-tier: fast\n// harness-test-tier: contract\n", "duplicate.test.ts"),
    /multiple test tier markers: duplicate\.test\.ts/u,
  );
  assert.throws(
    () => parseTestTierMarker("// harness-test-tier: slow\n", "invalid.test.ts"),
    /invalid test tier marker: invalid\.test\.ts/u,
  );
  assert.throws(
    () => parseTestTierMarker('import test from "node:test";\n// harness-test-tier: fast\n', "late.test.ts"),
    /test tier marker must be the first line: late\.test\.ts/u,
  );
  assert.throws(
    () =>
      parseTestTierMarker(
        `// harness-test-tier: fast\n${"\n".repeat(20)}// harness-test-tier: contract\n`,
        "distant-duplicate.test.ts",
      ),
    /multiple test tier markers: distant-duplicate\.test\.ts/u,
  );
});

function withTempRepoTree(files, fn) {
  const root = mkdtempSync(path.join(os.tmpdir(), "test-name-fail-closed-"));
  try {
    for (const [relativePath, source] of Object.entries(files)) {
      const absolutePath = path.join(root, relativePath);
      mkdirSync(path.dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, source);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("discoverTestFiles fails closed on a file that registers tests under a non-matching name", () => {
  const testSource = '// harness-test-tier: fast\nimport test from "node:test";\ntest("x", () => {});\n';
  for (const name of ["foo.tests.ts", "foo-test.ts", "foo.test.helper.ts"]) {
    withTempRepoTree({ [`packages/pkg/test/${name}`]: testSource }, (root) => {
      assert.throws(
        () => discoverTestFiles(root),
        (error) =>
          /does not match the \.test\/\.spec pattern/u.test(error.message) &&
          error.message.includes(`packages/pkg/test/${name}`),
      );
    });
  }
});

test("discoverTestFiles ignores helpers that import node:test without registering cases", () => {
  withTempRepoTree(
    {
      "packages/pkg/test/cleanup.fixture.ts":
        'import { after } from "node:test";\nexport function cleanup(fn) { after(fn); }\n',
      "packages/pkg/test/data-helpers.ts": "export const cases = [1, 2, 3];\n",
      "packages/pkg/test/real.test.ts":
        '// harness-test-tier: fast\nimport test from "node:test";\ntest("x", () => {});\n',
    },
    (root) => {
      assert.deepEqual(discoverTestFiles(root), ["packages/pkg/test/real.test.ts"]);
    },
  );
});

test("discoverTestFiles skips gitignored GUI build outputs full of test-shaped files", () => {
  // electron-main.js is the bundled Electron entry: on a machine that built the GUI it carries
  // statement-level test( calls from vendored code, and discovery used to fail closed on it.
  const electronMain = 'import { app } from "electron";\ntest("app ready", () => {});\n';
  const vendoredTest = '// harness-test-tier: fast\nimport test from "node:test";\ntest("x", () => {});\n';
  withTempRepoTree(
    {
      "packages/gui/dist-electron/electron-main.js": electronMain,
      "packages/gui/dist-electron/main.test.js": vendoredTest,
      "packages/gui/build-resources/app-node_modules/vendor.test.js": vendoredTest,
    },
    (root) => {
      assert.deepEqual(discoverTestFiles(root), []);
    },
  );
});

test("discoverTestFiles defers to the vitest and e2e runners only inside their own roots", () => {
  const vitestSource = 'import { describe, it } from "vitest";\ndescribe("x", () => { it("y", () => {}); });\n';
  const e2eSource = 'import test from "node:test";\ntest("x", () => {});\n';
  withTempRepoTree(
    {
      "packages/gui/test/deep/nested.vitest.tsx": vitestSource,
      "packages/gui/e2e/smoke.e2e.mjs": e2eSource,
    },
    (root) => {
      assert.deepEqual(discoverTestFiles(root), []);
    },
  );
  // The same names outside those runners' roots are silently skipped by every runner.
  for (const file of ["packages/kernel/test/lonely.vitest.ts", "packages/gui/e2e/nested/smoke.e2e.mjs"]) {
    withTempRepoTree({ [file]: vitestSource }, (root) => {
      assert.throws(() => discoverTestFiles(root), new RegExp(file.replaceAll(".", "\\."), "u"));
    });
  }
});

test("integration discovery equals the files executed by the CI runner", () => {
  const manifest = discoverTestTierManifest(repoRoot);
  const result = spawnSync(process.execPath, ["tools/run-node-tests.mjs", "--tier", "integration", "--list"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), manifest.integration);
});

test("selectTestFiles returns sorted tier files from the derived repository manifest", () => {
  const testTierManifest = discoverTestTierManifest(repoRoot);
  const allFiles = Object.values(testTierManifest).flat().sort();
  const result = selectTestFiles(allFiles, testTierManifest, "fast");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.files, [...testTierManifest.fast].sort());
});

test("slow test summary parses node test output and formats top entries", () => {
  assert.deepEqual(parseCompletedTestLine("✔ CLI task delete (4765.862208ms)"), {
    name: "CLI task delete",
    durationMs: 4765.862208,
  });

  const slow = collectSlowTests(
    ["✔ fast thing (3.2ms)", "✔ slow thing (1200.5ms)", "✔ slower thing (2200ms)"].join("\n"),
    1000,
  );

  assert.deepEqual(
    slow.map((entry) => entry.name),
    ["slower thing", "slow thing"],
  );
  assert.equal(
    formatSlowTestSummary(slow, 1000, 1),
    ["Slow test summary: top 1 tests at or above 1000ms", "1. 2200.000ms slower thing"].join("\n"),
  );
});

test("forwarded failing-test details survive a stdout consumer that lags behind the pipe", async () => {
  const childEnv = { ...process.env, HARNESS_RUNNER_OUTPUT_DRAIN_FIXTURE: "1" };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawn(
    process.execPath,
    ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-output-drain"],
    { cwd: repoRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  // Read stdout the way a slow CI log consumer does: a throttled pump that stays well behind the
  // fixture's burst, so the OS pipe stays full and the runner's remaining writes sit queued in
  // its userspace buffer. A runner that force-exits drops that queue — the failing-tests recap
  // lives at the very end of it — while a runner that exits naturally cannot exit at all until
  // the pipe drains, so a bounded wait for its exit is what tells the two apart.
  let stdout = "";
  const pump = setInterval(() => {
    const chunk = child.stdout.read(4 * 1024);
    if (chunk !== null) stdout += chunk;
  }, 100);
  await Promise.race([once(child, "exit"), boundedWait(1_500)]);
  clearInterval(pump);
  child.stdout.on("data", (text) => {
    stdout += text;
  });
  child.stdout.resume();
  let guardFired = false;
  const guard = setTimeout(() => {
    guardFired = true;
    child.kill("SIGKILL");
  }, 30_000);
  guard.unref();
  const [status] = await once(child, "close");
  clearTimeout(guard);
  assert.equal(guardFired, false, "runner never exited after stdout drained");
  assert.equal(status, 1, stdout);
  assert.match(stdout, /✖ failing tests:/u, "failing-tests recap was lost to a backpressured pipe");
  assert.match(stdout, /runner output drain fixture assertion/u, "assertion details were lost to a backpressured pipe");
});

test("runner reports a machine-readable outcome line for every started test file", () => {
  const childEnv = { ...process.env, HARNESS_RUNNER_FILE_OUTCOMES_FIXTURE: "1" };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-file-outcomes"],
    { cwd: repoRoot, encoding: "utf8", env: childEnv, timeout: 30_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.error, undefined, output);
  assert.equal(result.status, 1, output);
  assert.match(output, /^\[node-test-file\] pass tools\/test-fixtures\/runner-file-outcomes\/passing\.test\.mjs$/mu);
  assert.match(output, /^\[node-test-file\] fail tools\/test-fixtures\/runner-file-outcomes\/failing\.test\.mjs$/mu);
  // The weights refresh reads one measured duration per finished file from the same stdout.
  assert.match(output, /^\[node-test-duration\] \d+ tools\/test-fixtures\/runner-file-outcomes\/passing\.test\.mjs$/mu);
  // The outcome lines must close the run: a caller forwarding only stdout builds its per-file
  // summary from exactly these lines.
  const outcomeLines = output.split(/\r?\n/u).filter((line) => line.startsWith("[node-test-file] "));
  assert.equal(outcomeLines.length, 2, output);
  assert.match(result.stdout, /^\[wall_clock: step=\d+s \| task_elapsed=\d+s\]$/mu);
});

test("runsCliEntry finds the CLI entry in a test or in the test-support files it imports", () => {
  const sources = {
    "packages/cli/test/direct.test.ts": 'const cli = path.resolve("packages/cli/src/index.ts");',
    "packages/cli/test/built.test.ts": 'const cli = path.resolve("packages/cli/dist/cli/src/index.js");',
    "packages/cli/test/through-fixture.test.ts": 'import { cli } from "./shared.fixtures.ts";',
    "packages/cli/test/shared.fixtures.ts":
      'import "./loop.fixtures.ts";\nexport const cli = "packages/cli/src/index.ts";',
    "packages/cli/test/loop.fixtures.ts": 'import "./shared.fixtures.ts";',
    "packages/daemon/test/cross-package.test.ts": 'const { cli } = await import("../../cli/test/shared.fixtures.ts");',
    "packages/cli/test/unit.test.ts": 'import { parse } from "../src/parse.ts";\nimport "./loop-only.fixtures.ts";',
    "packages/cli/test/loop-only.fixtures.ts": 'import "./unit.test.ts";',
    "packages/cli/src/parse.ts": 'export const entry = "packages/cli/src/index.ts";',
  };
  const read = (file) => sources[file];
  for (const file of ["direct", "built", "through-fixture"])
    assert.equal(runsCliEntry([`packages/cli/test/${file}.test.ts`], read), true, file);
  assert.equal(runsCliEntry(["packages/daemon/test/cross-package.test.ts"], read), true);
  // Production sources are not followed, and an import that names no readable file is no entry.
  assert.equal(runsCliEntry(["packages/cli/test/unit.test.ts", "packages/cli/test/missing.test.ts"], read), false);
  assert.equal(runsCliEntry(["packages/cli/test/unit.test.ts", "packages/cli/test/direct.test.ts"], read), true);
});

function buildFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-fresh-build-"));
  const fixture = {
    root,
    markerPath: path.join(root, "dist/build-id.txt"),
    lockPath: path.join(root, "cache/build.lock"),
    input: path.join(root, "input.ts"),
    builds: 0,
  };
  writeFileSync(fixture.input, "source\n");
  // A linked worktree: the only kind of checkout the build is run in.
  writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/fixture\n");
  fixture.options = {
    checkoutRoot: root,
    markerPath: fixture.markerPath,
    lockPath: fixture.lockPath,
    listInputs: () => [fixture.input, path.join(root, "deleted-input.ts")],
    build: () => {
      fixture.builds += 1;
      mkdirSync(path.dirname(fixture.markerPath), { recursive: true });
      writeFileSync(fixture.markerPath, "built\n");
    },
  };
  return fixture;
}

test("ensureFreshBuild builds when the marker is missing or older than an input, and not otherwise", () => {
  const fixture = buildFixture();
  try {
    assert.equal(ensureFreshBuild(fixture.options), "built");
    assert.equal(ensureFreshBuild(fixture.options), "fresh");
    const later = new Date(Date.now() + 60_000);
    utimesSync(fixture.input, later, later);
    assert.equal(ensureFreshBuild(fixture.options), "built");
    utimesSync(fixture.markerPath, later, later);
    assert.equal(ensureFreshBuild(fixture.options), "fresh");
    // A lister that could not produce the inputs leaves the verdict to the build.
    assert.equal(ensureFreshBuild({ ...fixture.options, listInputs: () => undefined }), "built");
    assert.equal(fixture.builds, 3);
    assert.equal(existsSync(fixture.lockPath), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("ensureFreshBuild reports a stale build in the main checkout without building or locking", () => {
  const fixture = buildFixture();
  try {
    rmSync(path.join(fixture.root, ".git"));
    mkdirSync(path.join(fixture.root, ".git"));
    assert.equal(ensureFreshBuild(fixture.options), "stale");
    fixture.options.build();
    const later = new Date(Date.now() + 60_000);
    utimesSync(fixture.input, later, later);
    assert.equal(ensureFreshBuild(fixture.options), "stale");
    assert.equal(fixture.builds, 1);
    assert.equal(existsSync(fixture.lockPath), false);
    // The operator's own build is accepted as it is.
    utimesSync(fixture.markerPath, later, later);
    assert.equal(ensureFreshBuild(fixture.options), "fresh");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("ensureFreshBuild releases the lock when the build throws and takes over a dead owner's lock", () => {
  const fixture = buildFixture();
  try {
    assert.throws(
      () =>
        ensureFreshBuild({
          ...fixture.options,
          build: () => {
            throw new Error("compiler failed");
          },
        }),
      /compiler failed/u,
    );
    assert.equal(existsSync(fixture.lockPath), false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(fixture.lockPath, `${exited.pid}\n`);
    assert.equal(ensureFreshBuild(fixture.options), "built");
    assert.equal(existsSync(fixture.lockPath), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("ensureFreshBuild waits for a live lock owner and reuses the build it produced", async () => {
  const fixture = buildFixture();
  mkdirSync(path.dirname(fixture.lockPath), { recursive: true });
  // The owner holds the lock, builds, and only then releases, as a concurrent runner would.
  const owner = spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs"), path = require("node:path");
       const [lock, marker] = process.argv.slice(1);
       fs.writeFileSync(lock, String(process.pid));
       console.log("locked");
       setTimeout(() => {
         fs.mkdirSync(path.dirname(marker), { recursive: true });
         fs.writeFileSync(marker, "built by owner");
         fs.rmSync(lock);
       }, 500);`,
      fixture.lockPath,
      fixture.markerPath,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await once(owner.stdout, "data");
    assert.equal(ensureFreshBuild(fixture.options), "fresh");
    assert.equal(fixture.builds, 0);
  } finally {
    owner.kill();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("partitionIntegrationWeightOverruns keeps inherited drift non-blocking when no changed files are given", () => {
  const overruns = [
    { file: "packages/daemon/test/task-dispatch-recovery.integration.test.ts", durationMs: 86_282, declaredMs: 8_200 },
  ];
  assert.equal(parseChangedFilesList(undefined), null);
  assert.equal(parseChangedFilesList("   \n "), null);
  assert.deepEqual(partitionIntegrationWeightOverruns(overruns, undefined), {
    blocking: [],
    warnings: overruns,
  });
  assert.match(
    formatIntegrationBudgetMessage(overruns[0]),
    /^\[integration-budget\] packages\/daemon\/test\/task-dispatch-recovery\.integration\.test\.ts took 86282ms against a declared weight of 8200ms\./u,
  );
});

test("partitionIntegrationWeightOverruns blocks only overrun files touched in HARNESS_PR_CHANGED_FILES", () => {
  const touched = { file: "packages/daemon/test/edited.integration.test.ts", durationMs: 90_000, declaredMs: 10_000 };
  const inherited = {
    file: "packages/daemon/test/task-dispatch-recovery.integration.test.ts",
    durationMs: 86_282,
    declaredMs: 8_200,
  };
  const changedRaw = "docs/README.md\npackages\\daemon\\test\\edited.integration.test.ts,tools/other.mjs";
  const parsed = parseChangedFilesList(changedRaw);
  assert.ok(parsed?.has("packages/daemon/test/edited.integration.test.ts"));
  assert.deepEqual(partitionIntegrationWeightOverruns([touched, inherited], changedRaw), {
    blocking: [touched],
    warnings: [inherited],
  });
});

test("wall clock receipt separates step duration from cumulative task elapsed time", () => {
  let timestamp = 0n,
    epoch = 0;
  const receipt = createWallClockReceipt(
    () => timestamp,
    0n,
    0,
    () => epoch,
  );
  timestamp = 42_000_000_000n;
  epoch = 342_000;
  assert.equal(renderWallClockReceipt(receipt), "[wall_clock: step=42s | task_elapsed=342s]");
  assert.deepEqual(JSON.parse(JSON.stringify({ wallClock: readWallClockReceipt(receipt) })), {
    wallClock: { stepSeconds: 42, taskElapsedSeconds: 342 },
  });
});
test("run-node-tests writes [node-test-duration] lines when HARNESS_INTEGRATION_DURATION_LOG is set", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "ha-duration-log-"));
  const durationLog = path.join(tempRoot, "nested", "durations.log");
  const childEnv = { ...process.env, HARNESS_INTEGRATION_DURATION_LOG: durationLog };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const result = spawnSync(
      process.execPath,
      ["tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "tools/test-fixtures/runner-output-drain"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: childEnv,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[wall_clock: step=\d+s \| task_elapsed=\d+s\]/u);
    const written = readFileSync(durationLog, "utf8");
    assert.match(written, /\[node-test-duration\] \d+ tools\/test-fixtures\/runner-output-drain\//u);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("planTestFileTimeouts isolates per-file stall delays and applies the Windows floor only when env is unset", () => {
  const files = [
    "packages/daemon/test/fleet-center-lifecycle.integration.test.ts",
    "packages/daemon/test/replication-large-commit.integration.test.ts",
  ];
  const markers = {
    "packages/daemon/test/replication-large-commit.integration.test.ts": 180_000,
  };
  const linuxPlan = planTestFileTimeouts({
    files,
    testFileTimeouts: markers,
    defaultTestTimeoutMs: 900_000,
    explicitTestTimeoutEnv: false,
    unboundedAllowed: false,
    platform: "linux",
  });
  assert.equal(linuxPlan.selectedFileTimeouts.get(files[0]), 900_000);
  assert.equal(linuxPlan.selectedFileTimeouts.get(files[1]), 180_000);
  assert.equal(linuxPlan.stallReportMs, 810_000);
  assert.deepEqual(linuxPlan.stallReportFileMs, { [files[1]]: 162_000 });

  const winPlan = planTestFileTimeouts({
    files,
    testFileTimeouts: markers,
    defaultTestTimeoutMs: 900_000,
    explicitTestTimeoutEnv: false,
    unboundedAllowed: false,
    platform: "win32",
  });
  assert.equal(winPlan.selectedFileTimeouts.get(files[0]), 900_000);
  assert.equal(winPlan.selectedFileTimeouts.get(files[1]), WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS);
  assert.equal(winPlan.stallReportMs, 810_000);
  assert.deepEqual(winPlan.stallReportFileMs, {
    [files[1]]: Math.floor(WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS * 0.9),
  });

  const explicitWinPlan = planTestFileTimeouts({
    files,
    testFileTimeouts: {},
    defaultTestTimeoutMs: 250,
    explicitTestTimeoutEnv: true,
    unboundedAllowed: false,
    platform: "win32",
  });
  assert.equal(explicitWinPlan.selectedFileTimeouts.get(files[0]), 250);
  assert.equal(explicitWinPlan.fileTimeoutMs, 250);
  assert.equal(explicitWinPlan.stallReportMs, 1_000);
});

test("node-test-stall-report emits diagnostics without calling process.report.getReport on win32", () => {
  const stallReportUrl = new URL("./node-test-stall-report.mjs", import.meta.url).href;
  const script = [
    'if (process.platform === "win32") {',
    '  process.report.getReport = () => { throw new Error("must not call process.report.getReport on win32"); };',
    "}",
    "setTimeout(() => {}, 250);",
  ].join("\n");
  const result = spawnSync(process.execPath, [`--import=${stallReportUrl}`, "-e", script], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, HARNESS_TEST_STALL_REPORT_MS: "100" },
    timeout: 10_000,
  });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[stall-report\] .* still running after 100ms;/u);
  if (process.platform === "win32") {
    assert.match(result.stderr, /\(win32 safe summary\)/u);
    assert.match(result.stderr, /\[stall-report\]\s+Timeout count=/u);
    assert.doesNotMatch(result.stderr, /must not call process\.report\.getReport/u);
  }
});

test("node-test-stall-report honors per-file HARNESS_TEST_STALL_REPORT_FILE_MS overrides", () => {
  const stallReportUrl = new URL("./node-test-stall-report.mjs", import.meta.url).href;
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "ha-stall-override-"));
  const targetScript = path.join(tempRoot, "short-file.mjs");
  writeFileSync(targetScript, "setTimeout(() => {}, 250);\n", "utf8");
  try {
    const result = spawnSync(process.execPath, [`--import=${stallReportUrl}`, targetScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        HARNESS_TEST_STALL_REPORT_MS: "60000",
        HARNESS_TEST_STALL_REPORT_FILE_MS: JSON.stringify({ "short-file.mjs": 80 }),
      },
      timeout: 10_000,
    });
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /\[stall-report\] .* still running after 80ms;/u);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
