// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { annotateFalsePositive, readTelemetry, summarizeTelemetry } from "../failure-guidance.mjs";
import { collectGuidanceRegistryIssues } from "../check-failure-guidance.mjs";

function makeFixture() {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "gate-guidance-"));
  mkdirSync(path.join(rootDir, "docs"));
  mkdirSync(path.join(rootDir, "tools/gates/test"), { recursive: true });
  writeFileSync(path.join(rootDir, "docs/spec.md"), "# Spec\n\n## Live Anchor\n", "utf8");
  writeFileSync(path.join(rootDir, "tools/gates/test/example.test.mjs"), "", "utf8");
  return rootDir;
}

function fixtureData(spec = "docs/spec.md#live-anchor") {
  return {
    registry: { gates: [{ id: "example", spec, delete_when: "An equivalent guard and its controls pass." }] },
    manifest: {
      gates: [
        {
          id: "example",
          command: "node example.mjs",
          positiveControl: { status: "covered", evidence: ["tools/gates/test/example.test.mjs"] },
        },
      ],
    },
  };
}

test("rejects missing Markdown anchors, missing positive controls, and duplicate ids", (t) => {
  const rootDir = makeFixture();
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const missingAnchor = fixtureData("docs/spec.md#dead-anchor");
  assert.match(
    collectGuidanceRegistryIssues(missingAnchor.registry, missingAnchor.manifest, rootDir).join("\n"),
    /missing Markdown anchor/u,
  );

  const duplicate = fixtureData();
  duplicate.registry.gates.push({ ...duplicate.registry.gates[0] });
  assert.match(
    collectGuidanceRegistryIssues(duplicate.registry, duplicate.manifest, rootDir).join("\n"),
    /duplicate gate id/u,
  );

  const missingPositive = fixtureData();
  missingPositive.manifest.gates[0].positiveControl.evidence = ["tools/gates/test/missing.test.mjs"];
  assert.match(
    collectGuidanceRegistryIssues(missingPositive.registry, missingPositive.manifest, rootDir).join("\n"),
    /positive-control test does not exist/u,
  );
});

test("keeps stdout JSON and exit status while appending four guidance lines to stderr", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "gate-guidance-output-"));
  const telemetryPath = path.join(rootDir, "telemetry.jsonl");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const moduleUrl = pathToFileURL(path.resolve("tools/gates/failure-guidance.mjs")).href;
  const script = `import { runGateWithGuidance } from ${JSON.stringify(moduleUrl)}; process.exitCode = await runGateWithGuidance('ontology-closure', () => { console.log('{"machine":"stdout"}'); console.error('original gate failure'); return 17; });`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, HA_GATE_TELEMETRY_PATH: telemetryPath },
  });

  assert.equal(child.status, 17);
  assert.equal(child.stdout, '{"machine":"stdout"}\n');
  assert.match(child.stderr, /original gate failure/u);
  assert.match(child.stderr, /\[门禁 ontology-closure\] 违反：original gate failure/u);
  assert.match(child.stderr, /依据：dec_7E44897ECDCAEF2B92EC66A260\/CH1/u);
  assert.match(child.stderr, /规范：docs-release\/learn\/zh\/01-three-primitive-kernel\.md#三个原语/u);
  assert.match(child.stderr, /修复：node tools\/gates\/ontology-closure\.mjs --mode ratchet/u);
  assert.equal(readTelemetry(telemetryPath).length, 1);

  const jsonScript = `import { runGateWithGuidance } from ${JSON.stringify(moduleUrl)}; process.exitCode = await runGateWithGuidance('ontology-closure', () => { console.log(JSON.stringify({ findings: [{ reason: 'forbidden ontology edge' }] })); return 19; });`;
  const jsonChild = spawnSync(process.execPath, ["--input-type=module", "-e", jsonScript], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, HA_GATE_TELEMETRY_PATH: telemetryPath },
  });
  assert.equal(jsonChild.status, 19);
  assert.equal(jsonChild.stdout, '{"findings":[{"reason":"forbidden ontology edge"}]}\n');
  assert.match(
    jsonChild.stderr,
    /\[门禁 ontology-closure\] 违反：\{"findings":\[\{"reason":"forbidden ontology edge"\}\]\}/u,
  );
});

test("summarizes hits, zero-hit gates, and explicitly classified false positives", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "gate-guidance-telemetry-"));
  const filePath = path.join(rootDir, "telemetry.jsonl");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const events = [
    { runId: "run-1", gateId: "example", at: new Date().toISOString(), outcome: "hit" },
    { runId: "run-2", gateId: "example", at: new Date().toISOString(), outcome: "pass" },
  ];
  writeFileSync(
    filePath,
    JSON.stringify(
      events.map((event) => ({
        gate: `telemetry:${event.gateId}:${event.runId}`,
        result: event.outcome,
        metrics: event,
      })),
    ),
    "utf8",
  );
  annotateFalsePositive(filePath, "run-1", readTelemetry(filePath));
  const summary = summarizeTelemetry(readTelemetry(filePath), { gates: [{ id: "example" }, { id: "quiet" }] });

  assert.deepEqual(summary, [
    { id: "example", runs: 2, hits: 1, falsePositives: 1, lastHitAt: events[0].at, lastHitRunId: "run-1" },
    { id: "quiet", runs: 0, hits: 0, falsePositives: 0, lastHitAt: null, lastHitRunId: null },
  ]);
});
