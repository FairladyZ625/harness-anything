// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { combineReadShards } from "../cost-budget-read-lane.mjs";
import { planRowsRead } from "../../../packages/daemon/test/fixtures/g38-read-probe.mjs";
import {
  deriveReadInventory,
  evaluateReadCostScaling,
  BACKGROUND_READ_PATHS,
  evaluateReadMeasurements,
  validateReadCoverage,
  READ_BACKENDS,
  READ_DIMENSIONS,
  READ_MARGINS,
  readScalesFor,
  readScalesForProbe,
  measureReadCosts,
  readInventory,
  readProbeAppliesTo,
} from "../cost-budget-reads.mjs";

const inventory = [{ id: "method:repo.fixture.read" }],
  probes = { fixture: { reads: inventory.map(({ id }) => id) } };

test("G38 production read inventory has registered measurements for every protocol reader", async () => {
  const rootDir = path.resolve(import.meta.dirname, "../../.."),
    section = JSON.parse(readFileSync(path.join(rootDir, "tools/gates/cost-budget.json"), "utf8")).readCostScaling,
    { READ_PROBES } = await import("../../../packages/daemon/test/fixtures/g38-read-cost.mjs");
  validateReadCoverage(section, await readInventory(rootDir), READ_PROBES);
  assert.deepEqual(READ_PROBES["cli-human-attention"].reads, ["command:human-attention"]);
  assert.deepEqual(READ_PROBES["cli-work-receipt"].reads, ["command:work-receipt"]);
  assert.deepEqual(READ_PROBES["cli-work-watch"].reads, ["command:work-watch"]);
});

test("G38 dossier and submission-artifact reads use the same bounded cut as accepted history grows", async () => {
  const { measureReadScale } = await import("../../../packages/daemon/test/fixtures/g38-read-cost.mjs");
  const probeIds = ["dossier-status", "dossier-content", "dossier-context", "task-submission-artifacts"];
  const small = await measureReadScale("sqlite", "task-history", 20, { probeIds });
  const large = await measureReadScale("sqlite", "task-history", 200, { probeIds });
  for (const id of probeIds) {
    assert.equal(large[id].resultSize, small[id].resultSize);
    for (const phase of ["firstCall", "counts"])
      for (const [metric, margin] of Object.entries(READ_MARGINS))
        assert.ok(large[id][phase][metric] <= small[id][phase][metric] + margin, `${id}/${phase}/${metric}`);
  }
});

test("G38 human attention SQLite reads stay bounded as unrelated history grows", async () => {
  const { measureReadScale } = await import("../../../packages/daemon/test/fixtures/g38-read-cost.mjs"),
    probeIds = ["cli-human-attention"],
    small = await measureReadScale("sqlite", "task-history", 20, { probeIds }),
    large = await measureReadScale("sqlite", "task-history", 200, { probeIds });
  assert.equal(large[probeIds[0]].resultSize, small[probeIds[0]].resultSize);
  for (const phase of ["firstCall", "counts"])
    for (const [metric, margin] of Object.entries(READ_MARGINS))
      assert.ok(
        large[probeIds[0]][phase][metric] <= small[probeIds[0]][phase][metric] + margin,
        `${probeIds[0]}/${phase}/${metric}: ${small[probeIds[0]][phase][metric]} -> ${large[probeIds[0]][phase][metric]}`,
      );
});

test("G38 work receipt and watch SQLite reads stay bounded as unrelated history and dispatches grow", async () => {
  const { measureReadScale } = await import("../../../packages/daemon/test/fixtures/g38-read-cost.mjs"),
    probeIds = ["cli-work-receipt", "cli-work-watch"];
  for (const dimension of ["task-history", "dispatches"]) {
    const small = await measureReadScale("sqlite", dimension, 20, { probeIds }),
      large = await measureReadScale("sqlite", dimension, 200, { probeIds });
    for (const id of probeIds) {
      assert.equal(small[id].resultSize, 1, `${dimension}/${id} must read the seeded work leaf`);
      assert.equal(large[id].resultSize, small[id].resultSize);
      for (const phase of ["firstCall", "counts"])
        for (const [metric, margin] of Object.entries(READ_MARGINS))
          assert.ok(
            large[id][phase][metric] <= small[id][phase][metric] + margin,
            `${dimension}/${id}/${phase}/${metric}: ${small[id][phase][metric]} -> ${large[id][phase][metric]}`,
          );
    }
  }
});

function fixture() {
  const section = {
    schema: "read-cost-scaling-budget/v1",
    readCoverage: { measured: { [inventory[0].id]: { measurements: ["fixture"] } }, notApplicable: [] },
    knownScaling: [],
  };
  const measured = Object.fromEntries(
    READ_BACKENDS.map((backend) => [
      backend,
      Object.fromEntries(
        READ_DIMENSIONS.map((dimension) => [
          dimension,
          {
            fixture: Object.fromEntries(
              Object.entries(readScalesFor(dimension)).map(([scale, size]) => [
                scale,
                {
                  size,
                  resultSize: 1,
                  counts: Object.fromEntries(Object.keys(READ_MARGINS).map((metric) => [metric, 0])),
                },
              ]),
            ),
          },
        ]),
      ),
    ]),
  );
  for (const backend of Object.values(measured))
    for (const dimension of Object.values(backend))
      for (const pair of Object.values(dimension))
        for (const value of Object.values(pair)) {
          value.firstResultSize = value.resultSize;
          value.firstCall = { ...value.counts };
        }
  return { section, inventory, probes, measured, now: new Date("2026-11-05T00:00:00Z") };
}
const exemption = {
  probe: "fixture",
  backend: "postgres",
  dimension: "runtime-sessions",
  metric: "sqlRowsRead",
  reason: "Pre-existing whole-class read",
  deletionTaskId: "task_fixture",
  expiresAt: "2026-11-12T00:00:00Z",
};

test("G38 derives read methods and multiplexed command reads from the protocol registration", () => {
  const input = {
    daemonProtocolCommands: [{ id: "first", commandClass: "repo-read", method: "repo.task.read" }],
    allDaemonProtocolMethods: [
      { method: "repo.task.read" },
      { method: "repo.gui.read", commandClass: "repo-read" },
      { method: "repo.write", commandClass: "repo-write" },
      { method: "host.registered-read" },
    ],
  };
  input.routes = [{ method: "host.registered-read", topology: { commandClass: "repo-read" } }];
  assert.deepEqual(
    deriveReadInventory(input).map(({ id }) => id),
    ["command:first", "method:host.registered-read", "method:repo.gui.read", "method:repo.task.read"],
  );
  const f = fixture();
  assert.throws(
    () => validateReadCoverage(f.section, [...inventory, { id: "method:repo.new.read" }], probes),
    /missing reads: method:repo.new.read/u,
  );
  assert.throws(
    () => validateReadCoverage(f.section, [...inventory, { id: "command:new-multiplexed-read" }], probes),
    /missing reads: command:new-multiplexed-read/u,
  );
});

test("G38 requires matching production probes and rejects blank or duplicate inapplicability", () => {
  const f = fixture();
  f.section.readCoverage.measured[inventory[0].id].measurements = ["not-a-probe"];
  assert.throws(() => validateReadCoverage(f.section, inventory, probes), /matching production measurement/u);
  f.section.readCoverage.measured = {};
  f.section.readCoverage.notApplicable = [{ reads: [inventory[0].id], reason: " " }];
  assert.throws(() => validateReadCoverage(f.section, inventory, {}), /reason is required/u);
  f.section.readCoverage.notApplicable[0].reason = "Only reads process configuration";
  assert.deepEqual(validateReadCoverage(f.section, inventory, {}), []);
  f.section.readCoverage.notApplicable.push(f.section.readCoverage.notApplicable[0]);
  assert.throws(() => validateReadCoverage(f.section, inventory, {}), /duplicates read/u);
});

test("G38 relation visibility applies only to the permission-aware PostgreSQL projection", async () => {
  const { READ_PROBES } = await import("../../../packages/daemon/test/fixtures/g38-read-cost.mjs"),
    probe = READ_PROBES["relation-page-low-visibility"];
  assert.equal(readProbeAppliesTo(probe, "postgres", "relation-visibility"), true);
  assert.equal(readProbeAppliesTo(probe, "sqlite", "relation-visibility"), false);
  assert.equal(readProbeAppliesTo(probe, "postgres", "relations"), false);
});

test("G38 judges the full backend × dimension × probe matrix without silently dropping a measurement", () => {
  const f = fixture();
  assert.equal(evaluateReadMeasurements(f).ok, true);
  delete f.measured.postgres.relations;
  assert.throws(() => evaluateReadMeasurements(f), /missing read measurement postgres\/relations/u);
});

test("G38 whole-class positive control is red with a fixed result k", (t) => {
  const f = fixture();
  f.measured.postgres["runtime-sessions"].fixture.small.counts.sqlRowsRead = 200;
  f.measured.postgres["runtime-sessions"].fixture.large.counts.sqlRowsRead = 2000;
  const result = evaluateReadMeasurements(f);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /200 at 200 grew to 2000 at 2000.*no knownScaling/u);
  t.diagnostic(result.errors.join("\n"));
});

test("G38 does not accept different result sizes as a history-independent read measurement", () => {
  const f = fixture();
  f.measured.sqlite.dispatches.fixture.large.resultSize = 2;
  assert.throws(() => evaluateReadMeasurements(f), /result size k changed/u);
});

test("G38 catches growing bytes even if SQL returns one row", () => {
  const f = fixture();
  f.measured.sqlite["event-bytes"].fixture.large.counts.sqlResultBytes = 2000;
  assert.equal(evaluateReadMeasurements(f).ok, false);
});

test("G38 exemptions bind an exact backend/dimension/metric and expire or become stale", () => {
  const f = fixture();
  f.measured.postgres["runtime-sessions"].fixture.large.counts.sqlRowsRead = 2000;
  f.section.knownScaling = [{ ...exemption }];
  assert.equal(evaluateReadMeasurements(f).ok, true);
  f.measured.sqlite["runtime-sessions"].fixture.large.counts.sqlRowsRead = 2000;
  assert.equal(evaluateReadMeasurements(f).ok, false);
  f.measured.sqlite["runtime-sessions"].fixture.large.counts.sqlRowsRead = 0;
  f.section.knownScaling[0].expiresAt = "2026-11-04T00:00:00Z";
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /expired/u);
  f.section.knownScaling[0] = { ...exemption };
  f.measured.postgres["runtime-sessions"].fixture.large.counts.sqlRowsRead = 0;
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /stale/u);
});

test("G38 rejects incomplete exemption provenance, duplicate exemptions and invalid counts", () => {
  for (const field of ["probe", "backend", "dimension", "metric", "reason", "deletionTaskId", "expiresAt"]) {
    const f = fixture();
    f.section.knownScaling = [{ ...exemption, [field]: "" }];
    assert.throws(() => evaluateReadMeasurements(f), /knownScaling/u, field);
  }
  const f = fixture();
  f.section.knownScaling = [exemption, exemption];
  assert.throws(() => evaluateReadMeasurements(f), /duplicate knownScaling/u);
  f.section.knownScaling = [];
  f.measured.sqlite.relations.fixture.small.counts.sqlRowsRead = -1;
  assert.throws(() => evaluateReadMeasurements(f), /invalid read measurement/u);
});

test("G38 bounds only the exact exempt probe and restores full scales when its exemption is removed", () => {
  const f = fixture();
  f.section.knownScaling = [{ ...exemption, measurementScales: { small: 5, large: 50 } }];
  const pair = f.measured.postgres["runtime-sessions"].fixture;
  pair.small.size = 5;
  pair.large.size = 50;
  pair.large.counts.sqlRowsRead = 45;
  assert.equal(evaluateReadMeasurements(f).ok, true);
  assert.deepEqual(readScalesForProbe(f.section, "fixture", "sqlite", "runtime-sessions"), { small: 200, large: 2000 });
  pair.large.counts.fileReadBytes = 1000;
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /fileReadBytes.*no knownScaling/u);
  f.section.knownScaling[0].expiresAt = "2026-11-04T00:00:00Z";
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /expired/u);
  f.section.knownScaling = [];
  assert.throws(() => evaluateReadMeasurements(f), /committed 10x scales/u);
});

test("G38 refuses inconsistent, non-10x and source-audit exemption bounds", () => {
  for (const measurementScales of [
    { small: 0, large: 0 },
    { small: 5, large: 25 },
    { small: 2000, large: 20000 },
  ]) {
    const f = fixture();
    f.section.knownScaling = [{ ...exemption, measurementScales }];
    assert.throws(() => evaluateReadMeasurements(f), /invalid knownScaling measurementScales/u);
  }
  const f = fixture();
  f.section.knownScaling = [
    { ...exemption, measurementScales: { small: 5, large: 50 } },
    { ...exemption, metric: "sqlResultBytes" },
  ];
  assert.throws(() => evaluateReadMeasurements(f), /inconsistent or invalid/u);
  f.section.knownScaling = [{ ...exemption, dimension: "source-events", measurementScales: { small: 5, large: 50 } }];
  assert.throws(() => readScalesForProbe(f.section, "fixture", "postgres", "source-events"), /invalid/u);
});

test("G38 measures bounded scans separately while keeping every other probe at full history", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-g38-scale-groups-"));
  t.after(() => {
    rmSync(rootDir, { recursive: true, force: true });
    delete globalThis.__g38FixtureOpens;
  });
  mkdirSync(path.join(rootDir, "packages/daemon/test/fixtures"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "packages/daemon/test/fixtures/g38-read-cost.mjs"),
    `globalThis.__g38FixtureOpens=[];
     export const READ_PROBES={bounded:{},regular:{}};
     export async function measureReadScale(backend,dimension,size,{probeIds}) {
       globalThis.__g38FixtureOpens.push(backend+"/"+dimension+"/"+size);
       return Object.fromEntries(probeIds.map(id=>[id,{size,resultSize:1}]));
     }`,
  );
  // 20/200 shares the 200 middle scale with the full 200/2000 pair, the shape
  // postgres/task-outputs uses (340/3400 vs 3400/34000): one fixture can serve both.
  const section = {
    knownScaling: [{ ...exemption, probe: "bounded", measurementScales: { small: 20, large: 200 } }],
  };
  const { measured } = await measureReadCosts(rootDir, {
    dimensions: ["runtime-sessions"],
    backends: ["sqlite", "postgres"],
    section,
  });
  for (const backend of READ_BACKENDS) {
    const pairs = measured[backend]["runtime-sessions"];
    assert.deepEqual([pairs.regular.small.size, pairs.regular.large.size], [200, 2000]);
    assert.deepEqual(
      [pairs.bounded.small.size, pairs.bounded.large.size],
      backend === "postgres" ? [20, 200] : [200, 2000],
    );
  }
  const opens = globalThis.__g38FixtureOpens;
  assert.equal(new Set(opens).size, opens.length, "each backend/dimension/size fixture is built once");
  assert.equal(opens.length, 5, "sqlite builds 200/2000 once; postgres builds 20/200/2000 once");
});

test("PG scan accounting sees rows hidden by aggregates, filters and repeated loops", () => {
  const plan = {
    "Node Type": "Aggregate",
    "Actual Rows": 1,
    Plans: [
      { "Node Type": "Seq Scan", "Actual Rows": 1, "Rows Removed by Filter": 1999, "Actual Loops": 1 },
      { "Node Type": "Index Scan", "Actual Rows": 2, "Rows Removed by Index Recheck": 1, "Actual Loops": 3 },
    ],
  };
  assert.equal(planRowsRead(plan), 2009);
  assert.equal(planRowsRead({ "Node Type": "Result", "Actual Rows": 1 }), 0);
  assert.equal(
    planRowsRead({ "Node Type": "Index Scan", "Actual Rows": 0.33, "Rows Removed by Filter": 0.66, "Actual Loops": 3 }),
    3,
  );
});

test("G38 rejects a cold scan even when the warm cache is flat", () => {
  const f = fixture();
  f.measured.sqlite["runtime-sessions"].fixture.large.firstCall.sqlRowsRead = 2000;
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /firstCall.*2000/u);
});

test("G38 source audits enforce linear input slope and an absolute per-input ceiling", () => {
  const f = fixture();
  f.probes = {
    fixture: {
      reads: probes.fixture.reads,
      sourceAudit: { maxPerInput: Object.fromEntries(Object.keys(READ_MARGINS).map((key) => [key, 10])) },
    },
  };
  for (const backend of READ_BACKENDS)
    for (const scale of ["small", "large"]) {
      const value = f.measured[backend]["source-events"].fixture[scale];
      value.inputSize = value.size;
      value.counts.sqlRowsRead = value.size * 2;
      value.firstCall.sqlRowsRead = value.size * 2;
    }
  assert.equal(evaluateReadMeasurements(f).ok, true);
  f.measured.postgres["source-events"].fixture.large.counts.sqlRowsRead = 5000;
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /source audit.*linear slope/u);
  f.measured.postgres["source-events"].fixture.small.counts.sqlRowsRead = 3000;
  f.measured.postgres["source-events"].fixture.large.counts.sqlRowsRead = 30000;
  assert.match(evaluateReadMeasurements(f).errors.join("\n"), /per-input ceiling/u);
});

test("G38 shard join rejects missing, duplicate and unknown backend/dimension slices", () => {
  const f = fixture();
  const shards = READ_BACKENDS.flatMap((backend) =>
    READ_DIMENSIONS.map((dimension) => ({
      schema: "g38-read-shard/v1",
      measured: { [backend]: { [dimension]: f.measured[backend][dimension] } },
    })),
  );
  assert.deepEqual(combineReadShards(shards), f.measured);
  assert.throws(() => combineReadShards(shards.slice(1)), /missing G38 shard/u);
  assert.throws(() => combineReadShards([...shards, shards[0]]), /duplicate G38 shard/u);
  assert.throws(
    () => combineReadShards([{ schema: "g38-read-shard/v1", measured: { other: {} } }]),
    /unknown G38 backend/u,
  );
});

test("G38 cannot report a measured verdict with only PostgreSQL shards", () => {
  const f = fixture();
  const shards = READ_DIMENSIONS.map((dimension) => ({
    schema: "g38-read-shard/v1",
    measured: { postgres: { [dimension]: f.measured.postgres[dimension] } },
  }));
  assert.throws(() => combineReadShards(shards), /missing G38 shard sqlite/u);
});

test("G38 CI retains the legacy budget and joins every Node24 backend/collection shard", () => {
  const workflow = parse(readFileSync(new URL("../../../.github/workflows/rewrite-ci.yml", import.meta.url), "utf8"));
  const jobs = workflow.jobs;
  const reads = jobs["cost-budget-reads"],
    sqliteReads = jobs["cost-budget-reads-sqlite"],
    summary = jobs["cost-budget-read-summary"];
  const quick = jobs["quick-gates"];
  assert.ok(quick.steps.some((step) => step.env?.G38_PHASE === "legacy"));
  const pgSets = reads.strategy.matrix.include;
  assert.deepEqual(
    pgSets.map((set) => set.set),
    [1, 2],
  );
  const pgDimensions = pgSets.flatMap((set) => set.dimensions.split(","));
  assert.equal(new Set(pgDimensions).size, pgDimensions.length, "PostgreSQL sets must be pairwise disjoint");
  assert.deepEqual(
    [...pgDimensions].sort(),
    [...READ_DIMENSIONS].sort(),
    "the two PostgreSQL sets cover every dimension exactly once",
  );
  assert.equal(reads.strategy["fail-fast"], false);
  assert.match(reads.name, /set \$\{\{ matrix\.set \}\}/u);
  assert.ok(reads.steps.some((step) => step.with?.["node-version"] === 24));
  assert.ok(
    reads.steps.some((step) => step.uses === "actions/download-artifact@v4"),
    "Node24 read shards reuse the shared dependency artifact",
  );
  assert.ok(
    summary.steps.some((step) => step.with?.["node-version"] === 24),
    "The metadata-only join uses the matching shared dependency artifact",
  );
  assert.ok(
    reads.steps.some(
      (step) =>
        step.run === "node tools/gates/cost-budget.mjs" &&
        step.env?.G38_PHASE === "read" &&
        step.env?.G38_BACKEND === "postgres" &&
        !step["continue-on-error"],
    ),
  );
  assert.equal(sqliteReads.strategy, undefined, "the SQLite set is one job, not a matrix");
  const sqliteRead = sqliteReads.steps.find((step) => step.env?.G38_BACKEND === "sqlite");
  assert.equal(sqliteRead.env.G38_DIMENSION, READ_DIMENSIONS.join(","));
  assert.ok(sqliteReads.steps.some((step) => step.with?.["node-version"] === 24));
  assert.ok(sqliteReads.steps.some((step) => step.uses === "actions/download-artifact@v4"));
  assert.ok(
    sqliteReads.steps.some(
      (step) => step.run === "node tools/gates/cost-budget.mjs" && step.env?.G38_BACKEND === "sqlite",
    ),
  );
  assert.deepEqual(summary.needs, ["install", "cost-budget-reads", "cost-budget-reads-sqlite"]);
  assert.equal(
    summary.env.G38_SKIP_READS,
    "${{ github.event_name == 'pull_request' && needs.install.result == 'success' && needs.install.outputs.costBudgetReads == 'false' }}",
  );
  const [check, ...verification] = summary.steps;
  assert.equal(check.uses, "actions/github-script@v7");
  assert.equal(check.if, undefined);
  assert.equal(check.env.POSTGRES_RESULT, "${{ needs.cost-budget-reads.result }}");
  assert.equal(check.env.SQLITE_RESULT, "${{ needs.cost-budget-reads-sqlite.result }}");
  assert.equal(check["continue-on-error"], undefined);
  for (const step of verification) assert.match(step.if, /env\.G38_SKIP_READS != 'true'/u);
  const checkResults = (skip, postgres, sqlite) => {
    const notices = [],
      failures = [];
    runInNewContext(check.with.script, {
      process: { env: { G38_SKIP_READS: skip, POSTGRES_RESULT: postgres, SQLITE_RESULT: sqlite } },
      core: { notice: (message) => notices.push(message), setFailed: (message) => failures.push(message) },
    });
    return { notices, failures };
  };
  const skipped = checkResults("true", "skipped", "skipped");
  assert.match(skipped.notices.join(), /G38 read-cost skipped/u);
  assert.deepEqual(skipped.failures, []);
  assert.deepEqual(checkResults("false", "success", "success"), { notices: [], failures: [] });
  for (const [postgres, sqlite] of [
    ["failure", "success"],
    ["success", "cancelled"],
    ["skipped", "skipped"],
  ])
    assert.match(checkResults("false", postgres, sqlite).failures.join(), /G38 read jobs must pass/u);
  assert.ok(
    summary.steps.some(
      (step) =>
        step.run === "node tools/gates/cost-budget.mjs" &&
        step.env?.G38_PHASE === "read-summary" &&
        !Object.hasOwn(step.env, "G38_REQUIRED_BACKENDS") &&
        !step["continue-on-error"],
    ),
  );
  const manifest = JSON.parse(readFileSync(new URL("../../gate-manifest.json", import.meta.url), "utf8"));
  const gate = manifest.gates.find((entry) => entry.id === "cost-budget");
  for (const id of ["cost-budget-reads", "cost-budget-reads-sqlite", "cost-budget-read-summary"])
    assert.ok(gate.executionSurfaces.rewriteCi.pullRequestJobs.includes(id));
});

test("G38 entrypoint rejects a protocol registration without a measurement before opening a backend", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-g38-unregistered-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  for (const relative of ["tools/gates", "packages/daemon/src/daemon-host/protocol", "packages/daemon/test/fixtures"])
    mkdirSync(path.join(rootDir, relative), { recursive: true });
  writeFileSync(
    path.join(rootDir, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts"),
    'export const daemonProtocolCommands=[]; export const allDaemonProtocolMethods=[{method:"repo.new.read",commandClass:"repo-read"}];\n',
  );
  writeFileSync(
    path.join(rootDir, "packages/daemon/src/daemon-host/rpc-command-routing.ts"),
    "export const daemonRpcRoutingDeclarations=()=>[];\n",
  );
  writeFileSync(
    path.join(rootDir, "packages/daemon/test/fixtures/g38-read-cost.mjs"),
    'export const READ_PROBES={}; export const measureReadScale=()=>{throw new Error("backend must not open")};\n',
  );
  writeFileSync(
    path.join(rootDir, "tools/gates/cost-budget.json"),
    JSON.stringify({
      readCostScaling: {
        schema: "read-cost-scaling-budget/v1",
        knownScaling: [],
        readCoverage: {
          measured: {},
          notApplicable: [
            {
              reads: BACKGROUND_READ_PATHS.map((name) => `background:${name}`),
              reason: "Fixture declares no background reads",
            },
          ],
        },
      },
    }),
  );
  await assert.rejects(
    () => evaluateReadCostScaling({ rootDir, backends: ["sqlite"] }),
    /readCoverage is missing reads: method:repo.new.read/u,
  );
});

// A served page may cost per row it returns, but never a Git process per row: on the
// 2026-12-03 edge ledger a 500-row repo.tasks.list page spawned 360-730 synchronous Git
// processes for its delivery evidence and held a reader worker for 6-30 s. The page
// asks its Git facts in batches, so its process count stays fixed as merged rows grow.
// Measured 2026-12-03: 12 processes for a 13-row and a 55-row page; a 500-row page used at most 22.
const TASK_PAGE_GIT_PROCESS_BUDGET = 24;
// A relation page reads its edges once: rows read per served edge stay bounded, so a
// per-edge lookup (an N+1 read behind each edge) or a whole-graph pass fails the budget.
const RELATION_PAGE_ROWS_PER_EDGE = 4;

async function taskListPage(t, merged, judgmentsFor, rowCount) {
  const [{ localGitObjectRefStore }, { makeTaskQueryReadModel }, { repoCellTaskQueryJudgmentsFor }, fixtures, repo] =
    await Promise.all([
      import("../../../packages/storage/src/index.ts"),
      import("../../../packages/daemon/src/daemon-host/task-query-read.ts"),
      import("../../../packages/daemon/src/daemon-host/repo-cell.ts"),
      import("../../../packages/daemon/test/task-query-read.fixtures.ts"),
      import("../../../packages/daemon/test/fixtures/task-delivery-repository.ts"),
    ]);
  const delivery = repo.deliveryRepository(t, merged),
    snapshots =
      rowCount === undefined
        ? delivery.snapshots
        : Array.from({ length: rowCount }, (_, index) => delivery.snapshots[index % delivery.snapshots.length]),
    rows = snapshots.map((snapshot, index) => {
      const row = fixtures.protocolTaskRow(`task_merged_${String(index).padStart(4, "0")}`, [], { status: "done" });
      return { ...row, snapshot: { ...row.snapshot, executions: snapshot.executions } };
    }),
    stub = fixtures.projectionStub({ taskRows: rows }),
    projection = {
      ...stub,
      getEntity: (kind, id) =>
        kind === "settings" && id === "repository" ? delivery.projection.getEntity() : stub.getEntity(kind, id),
      readPresetSnapshot: delivery.projection.readPresetSnapshot,
    },
    judgments = (judgmentsFor ?? repoCellTaskQueryJudgmentsFor)(projection),
    model = makeTaskQueryReadModel({ rootDir: delivery.root, projection, readPinnedEntities: () => [], judgments }),
    before = localGitObjectRefStore.processCount(),
    result = model.guiTasks({ limit: rows.length });
  return { rows: result.rows.length, gitProcesses: localGitObjectRefStore.processCount() - before };
}

test("G38 a repo.tasks.list page asks Git a fixed number of times however many merged rows it serves", async (t) => {
  const small = await taskListPage(t, 48),
    large = await taskListPage(t, 48, undefined, 500);
  t.diagnostic(JSON.stringify({ small, large }));
  assert.equal(small.rows, 55);
  assert.equal(large.rows, 500, "the fixture serves a full 500-row page");
  assert.equal(
    large.gitProcesses,
    small.gitProcesses,
    "445 more rows with the same Git facts must not add Git processes",
  );
  assert.ok(large.gitProcesses <= TASK_PAGE_GIT_PROCESS_BUDGET, `${large.gitProcesses} Git processes for one page`);
});

test("G38 task page positive control: per-row delivery probes exceed the page Git budget", async (t) => {
  const { repoCellTaskQueryJudgmentsFor } = await import("../../../packages/daemon/src/daemon-host/repo-cell.ts"),
    perRow = await taskListPage(t, 48, (projection) => {
      const { prepareCloseout: _batched, ...judgments } = repoCellTaskQueryJudgmentsFor(projection);
      return judgments;
    });
  t.diagnostic(JSON.stringify(perRow));
  assert.ok(perRow.gitProcesses > TASK_PAGE_GIT_PROCESS_BUDGET * 4, "the pre-batch read asks Git per row");
});

function relationPageWidthErrors(narrow, wide) {
  const errors = [];
  if (narrow.counts.gitProcesses !== 0 || wide.counts.gitProcesses !== 0) errors.push("relation page spawned Git");
  const extraEdges = wide.edges - narrow.edges,
    extraRows = wide.counts.sqlRowsRead - narrow.counts.sqlRowsRead;
  if (extraEdges <= 0) errors.push("relation page width did not grow");
  else if (extraRows > extraEdges * RELATION_PAGE_ROWS_PER_EDGE)
    errors.push(`relation page read ${extraRows} rows for ${extraEdges} more edges`);
  return errors;
}

test("G38 relation page width budget is red for a per-edge lookup and green for a single page read", () => {
  const narrow = { edges: 50, counts: { gitProcesses: 0, sqlRowsRead: 60 } };
  assert.deepEqual(relationPageWidthErrors(narrow, { edges: 500, counts: { gitProcesses: 0, sqlRowsRead: 520 } }), []);
  assert.match(
    relationPageWidthErrors(narrow, { edges: 500, counts: { gitProcesses: 0, sqlRowsRead: 60 + 450 * 40 } }).join(),
    /read 18000 rows for 450 more edges/u,
  );
  assert.match(
    relationPageWidthErrors(narrow, { edges: 500, counts: { gitProcesses: 3, sqlRowsRead: 520 } }).join(),
    /spawned Git/u,
  );
});

test("G38 a repo.triadic.relationGraph page reads its edges once on the SQLite projection", async (t) => {
  const [{ openReadBackend }, { createReadFixtureRuntime }] = await Promise.all([
      import("../../../packages/daemon/test/fixtures/g38-read-backend.mjs"),
      import("../../../packages/daemon/test/fixtures/g38-read-runtime.mjs"),
    ]),
    fixture = await openReadBackend("sqlite", "relations", 2000),
    runtime = await createReadFixtureRuntime(fixture, () => "2026-12-03T00:00:00Z");
  try {
    const measure = async (limit) => {
      await runtime.read("repo.triadic.relationGraph", { limit });
      fixture.reset();
      const result = await runtime.read("repo.triadic.relationGraph", { limit });
      return { edges: result.edges.length, counts: fixture.snapshot() };
    };
    const narrow = await measure(50),
      wide = await measure(500);
    t.diagnostic(JSON.stringify({ narrow, wide }));
    assert.equal(wide.edges, 500, "the fixture serves a full 500-edge page");
    assert.deepEqual(relationPageWidthErrors(narrow, wide), [], JSON.stringify({ narrow, wide }));
  } finally {
    await runtime.close();
    await fixture.close();
  }
});
