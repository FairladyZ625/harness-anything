// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { simulateVerticalPackage } from "../src/index.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../.."),
  assetsRoot = path.join(repoRoot, "packages/preset/assets/software-coding");

function samplePayloads(presetId: string, gateId: string) {
  const dir = path.join(assetsRoot, "presets", presetId, "samples", gateId);
  return Object.fromEntries(
    (["positive", "negative"] as const).map((caseId) => {
      const sample = JSON.parse(readFileSync(path.join(dir, `${caseId}.json`), "utf8")) as {
        artifacts: Record<string, unknown>;
      };
      return [
        caseId,
        Object.fromEntries(
          Object.entries(sample.artifacts).map(([artifactPath, body]) => [
            artifactPath,
            typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`,
          ]),
        ),
      ];
    }),
  ) as { positive: Record<string, string>; negative: Record<string, string> };
}

for (const sample of [
  { presetId: "gui-development", gateId: "live-acceptance-proof" },
  { presetId: "work-closeout", gateId: "work-closeout-receipt" },
  { presetId: "decision-conformance", gateId: "decision-conformance" },
] as const) {
  test(`${sample.presetId} vertical simulation passes its positive and rejects its negative witness`, async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), `ha-${sample.presetId}-gates-`));
    try {
      const samples = samplePayloads(sample.presetId, sample.gateId),
        report = await simulateVerticalPackage({
          rootDir: repoRoot,
          source: "software/coding",
          presetId: sample.presetId,
          userRoot,
          samplePayloads: { [sample.gateId]: samples },
        });
      assert.equal(report.ok, true, JSON.stringify(report, null, 2));
      assert.equal(report.zeroLedgerWrites, true);
      assert.equal(report.gates.length, 1);
      const gate = report.gates[0]!;
      assert.equal(gate.gateId, sample.gateId);
      assert.equal(gate.positive.result, "pass");
      assert.deepEqual(gate.positive.predicateIssues, []);
      assert.equal(gate.negative.result, "fail");
      assert.equal(gate.negative.blockerCode, "gate_witness_missing");
    } finally {
      removeTempRepository(userRoot);
    }
  });
}

test("work-closeout rejects an ID-only overview even with settled leaves and conformant decisions", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-work-closeout-id-only-"));
  try {
    const samples = samplePayloads("work-closeout", "work-closeout-receipt");
    samples.positive["artifacts/work-acceptance-overview.html"] =
      "<!doctype html><html><body><section>task_leaf_001 task_leaf_002</section></body></html>";
    const report = await simulateVerticalPackage({
      rootDir: repoRoot,
      source: "software/coding",
      presetId: "work-closeout",
      userRoot,
      samplePayloads: { "work-closeout-receipt": samples },
    });
    assert.equal(report.ok, false, JSON.stringify(report, null, 2));
    assert.equal(report.gates[0]!.positive.result, "fail");
    assert.equal(report.gates[0]!.positive.blockerCode, "gate_witness_missing");
  } finally {
    removeTempRepository(userRoot);
  }
});

test("standard-task default baseline remains free of live and work closeout gates", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-standard-task-baseline-"));
  try {
    const report = await simulateVerticalPackage({
      rootDir: repoRoot,
      source: "software/coding",
      presetId: "standard-task",
      profileId: "baseline",
      userRoot,
    });
    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    assert.deepEqual(report.gates, []);
  } finally {
    removeTempRepository(userRoot);
  }
});
