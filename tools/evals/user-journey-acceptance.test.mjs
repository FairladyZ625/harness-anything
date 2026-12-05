// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_JOURNEYS,
  JOURNEY_PRESET_SCHEMA,
  formatPositiveControlReport,
  runJourney,
  runPositiveControl,
  validateJourneyPreset,
} from "./fixtures/user-journey-acceptance.mjs";

const clock = () => "2026-08-28T00:00:00.000Z";
const preset = {
  schema: JOURNEY_PRESET_SCHEMA,
  id: "runner-fixture",
  steps: [
    { id: "prepare", action: "prepare", assertions: [{ id: "ready", path: ["ready"], equals: true }] },
    { id: "observe", action: "observe", assertions: [{ id: "value", path: ["value"], equals: 42 }] },
  ],
  positiveControl: { fault: "missing-input", injectAt: "prepare", failAt: "observe", assertion: "value", actual: null },
};

function adapter(mode) {
  let value = 42;
  return {
    execute(action, { fault }) {
      if (action === "prepare") {
        if (mode === "early-error") throw new Error("setup error");
        if (fault && mode !== "ignore") value = mode === "wrong-value" ? 41 : null;
        return { evidence: { ready: true }, faultApplied: Boolean(fault && mode !== "ignore") };
      }
      if (value === null && mode === "late-error") throw new Error("adapter error");
      return { evidence: { value } };
    },
  };
}

test("built-in declarations have executable assertions and distinct controls", () => {
  assert.equal(BUILT_IN_JOURNEYS.length, 2);
  for (const journey of BUILT_IN_JOURNEYS) validateJourneyPreset(journey);
  assert.notEqual(BUILT_IN_JOURNEYS[0].positiveControl.fault, BUILT_IN_JOURNEYS[1].positiveControl.fault);
});

test("the runner records step evidence and the declared clock", async () => {
  const result = await runJourney(preset, { adapter: adapter(), clock });
  assert.equal(result.outcome, "passed");
  assert.equal(result.startedAt, clock());
  assert.equal(result.endedAt, clock());
  assert.deepEqual(result.steps[1].assertions, [
    { id: "value", path: ["value"], expected: 42, actual: 42, present: true, passed: true },
  ]);
});

test("the same assertion passes normally and fails under the named control", async () => {
  let instances = 0;
  const report = await runPositiveControl(preset, {
    clock,
    withAdapter: (run) => {
      instances += 1;
      return run(adapter());
    },
  });
  assert.equal(instances, 2);
  assert.equal(report.outcome, "passed");
  assert.match(formatPositiveControlReport(report), /normal: PASSED/u);
  assert.match(formatPositiveControlReport(report), /fault: FAILED/u);
  assert.match(formatPositiveControlReport(report), /observe\/value: FAIL \(expected 42, observed null\)/u);
});

test("ignored faults, wrong actual values, and adapter errors fail the comparison", async () => {
  for (const mode of ["ignore", "wrong-value", "early-error", "late-error"]) {
    let arm = 0;
    const report = await runPositiveControl(preset, {
      clock,
      withAdapter: (run) => run(adapter(++arm === 2 ? mode : undefined)),
    });
    assert.equal(report.outcome, "failed", mode);
  }
});

test("a red normal arm fails the comparison", async () => {
  const report = await runPositiveControl(preset, { clock, withAdapter: (run) => run(adapter("early-error")) });
  assert.equal(report.normal.outcome, "failed");
  assert.equal(report.outcome, "failed");
});

test("the control must name an existing assertion at or after injection", () => {
  assert.throws(
    () =>
      validateJourneyPreset({
        ...preset,
        positiveControl: { ...preset.positiveControl, assertion: "missing" },
      }),
    /expected assertion mismatch/u,
  );
});
