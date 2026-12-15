// harness-test-tier: integration
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateReadMeasurements, measureReadCosts } from "../../../tools/gates/cost-budget-reads.mjs";
import { measureReadScale, READ_PROBES } from "./fixtures/g38-read-cost.mjs";
import { sqliteWorkProbeUnavailableReason } from "./fixtures/g38-sqlite-work.mjs";

// --- Original host: dispatch-lifecycle-read-cost.integration.test.mjs ---
describe("dispatch-lifecycle-read-cost", () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url)),
    probeIds = [
      "protocol-lifecycle-enable",
      "cli-schedule-reckon",
      "dispatch-point",
      "runtime-overview-default",
      "task-dispatches-page",
      "projection:runtime-session-groups",
      "repo.reckoning.signals.read",
      "in-flight-work",
    ],
    probes = Object.fromEntries(probeIds.map((id) => [id, READ_PROBES[id]])),
    reads = [...new Set(probeIds.flatMap((id) => probes[id].reads))],
    section = {
      ...JSON.parse(readFileSync(new URL("../../../tools/gates/cost-budget.json", import.meta.url))).readCostScaling,
      readCoverage: {
        measured: Object.fromEntries(
          reads.map((id) => [id, { measurements: probeIds.filter((probe) => probes[probe].reads.includes(id)) }]),
        ),
        notApplicable: [],
      },
    };
  section.knownScaling = section.knownScaling.filter((entry) => probeIds.includes(entry.probe));

  for (const backend of ["postgres", "sqlite"])
    test(`G38 ${backend} lifecycle consumers exclude settled dispatch and session history`, async (t) => {
      const options = { dimensions: ["runtime-sessions", "dispatches"], backends: [backend] },
        { measured } = await measureReadCosts(rootDir, { ...options, probeIds, section }),
        result = evaluateReadMeasurements({
          section,
          inventory: reads.map((id) => ({ id })),
          probes,
          measured,
          ...options,
        });
      for (const dimension of options.dimensions)
        for (const pair of Object.values(measured[backend][dimension]["task-dispatches-page"])) {
          assert.equal(pair.resultSize, 1, "the selected history task must actually populate the page");
          assert.equal(pair.firstResultSize, 1);
        }
      t.diagnostic(JSON.stringify({ backend, errors: result.errors }));
      assert.equal(result.ok, true, result.errors.join("\n"));
    });
});
// --- Consolidated from doctor-relation-cycle-read-cost.integration.test.mjs ---
describe("doctor-relation-cycle-read-cost", () => {
  if (process.env.FLEET_STRESS_G38_READ_SCALES === "1")
    test("doctor's completed cycle audit stays flat at the original 200 and 2000 scales", async () => {
      const id = "cli-doctor-health",
        probe = READ_PROBES[id],
        dimensions = ["relations", "runtime-sessions", "dispatches"],
        section = {
          schema: "read-cost-scaling-budget/v1",
          knownScaling: [],
          readCoverage: {
            measured: Object.fromEntries(probe.reads.map((read) => [read, { measurements: [id] }])),
            notApplicable: [],
          },
        },
        { measured } = await measureReadCosts(process.cwd(), { probeIds: [id], backends: ["postgres"], dimensions }),
        result = evaluateReadMeasurements({
          section,
          inventory: probe.reads.map((read) => ({ id: read })),
          probes: { [id]: probe },
          measured,
          backends: ["postgres"],
          dimensions,
        });
      assert.deepEqual(result.errors, []);
    });
  else
    test(
      "original-scale doctor measurement is opt-in",
      { skip: "requires FLEET_STRESS_G38_READ_SCALES=1 (PostgreSQL G38 lane)" },
      () => {},
    );
});
// --- Consolidated from explain-collection-scale.integration.test.mjs ---
describe("explain-collection-scale", () => {
  test(
    "explain point reads stay bounded as unrelated task history grows",
    {
      skip: sqliteWorkProbeUnavailableReason() || false,
    },
    async (t) => {
      const samples = [];
      for (const size of [10, 1000]) {
        const sample = (
          await measureReadScale("sqlite", "task-history", size, {
            probeIds: ["explain-actions"],
          })
        )["explain-actions"];
        samples.push(sample);
        t.diagnostic(JSON.stringify(sample));
        assert.equal(sample.resultSize, 1);
        assert.equal(sample.firstResultSize, 1);
      }
      for (const phase of ["firstCall", "counts"]) {
        assert.equal(samples[1][phase].sqlRowsRead, samples[0][phase].sqlRowsRead);
        assert.equal(samples[1][phase].directoryEntries, samples[0][phase].directoryEntries);
      }
    },
  );
});
