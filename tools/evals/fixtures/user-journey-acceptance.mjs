import { isDeepStrictEqual } from "node:util";

export const JOURNEY_PRESET_SCHEMA = "user-journey-acceptance-preset/v1";

function readPath(value, path) {
  return path.reduce((parent, key) => (parent != null && Object.hasOwn(parent, key) ? parent[key] : undefined), value);
}

export function validateJourneyPreset(preset) {
  if (preset?.schema !== JOURNEY_PRESET_SCHEMA || !preset.id || !Array.isArray(preset.steps) || preset.steps.length < 2)
    throw new TypeError("A journey needs a supported schema, an ID, and at least two steps");
  const steps = new Map();
  for (const step of preset.steps) {
    if (!step?.id || !step.action || steps.has(step.id) || !step.assertions?.length)
      throw new TypeError("Each step needs a unique ID, an action, and assertions");
    const ids = new Set();
    for (const check of step.assertions) {
      if (!check?.id || ids.has(check.id) || !Array.isArray(check.path) || !Object.hasOwn(check, "equals"))
        throw new TypeError(`Invalid or duplicate assertion in ${step.id}`);
      ids.add(check.id);
    }
    steps.set(step.id, ids);
  }
  const control = preset.positiveControl;
  if (
    !control?.fault ||
    !steps.has(control.injectAt) ||
    !steps.get(control.failAt)?.has(control.assertion) ||
    preset.steps.findIndex(({ id }) => id === control.failAt) <
      preset.steps.findIndex(({ id }) => id === control.injectAt) ||
    !Object.hasOwn(control, "actual")
  )
    throw new TypeError("The control needs a fault and an expected assertion mismatch at or after injection");
}

async function execute(preset, adapter, clock, control) {
  const startedAt = clock(),
    steps = [];
  let failedStep = null;
  for (const { id, action, assertions } of preset.steps) {
    const fault = control?.injectAt === id ? control.fault : undefined;
    const step = { id, action, assertions: [], evidence: null, faultApplied: false };
    steps.push(step);
    try {
      const result = await adapter.execute(action, { fault });
      step.evidence = structuredClone(result.evidence);
      step.faultApplied = fault !== undefined && result.faultApplied === true;
      for (const { id: assertion, path, equals } of assertions) {
        const actual = readPath(step.evidence, path);
        step.assertions.push({
          id: assertion,
          path,
          expected: equals,
          actual: actual ?? null,
          present: actual !== undefined,
          passed: isDeepStrictEqual(actual, equals),
        });
      }
    } catch (error) {
      step.error = { message: error instanceof Error ? error.message : String(error), code: error?.code ?? null };
    }
    if (step.error || step.assertions.some(({ passed }) => !passed)) {
      failedStep = id;
      break;
    }
  }
  return {
    schema: "user-journey-acceptance-result/v1",
    journeyId: preset.id,
    startedAt,
    endedAt: clock(),
    outcome: failedStep === null ? "passed" : "failed",
    failedStep,
    steps,
  };
}

export async function runJourney(preset, { adapter, clock = () => new Date().toISOString() }) {
  validateJourneyPreset(preset);
  return execute(preset, adapter, clock);
}

export async function runPositiveControl(preset, { withAdapter, clock = () => new Date().toISOString() }) {
  validateJourneyPreset(preset);
  const control = preset.positiveControl;
  const normal = await withAdapter((adapter) => execute(preset, adapter, clock));
  const fault = await withAdapter((adapter) => execute(preset, adapter, clock, control));
  const injection = fault.steps.find(({ id }) => id === control.injectAt);
  const failed = fault.steps.at(-1);
  const normalAtFailure = normal.steps.find(({ id }) => id === control.failAt);
  const mismatches = failed?.assertions.filter(({ passed }) => !passed) ?? [];
  const expectedFailure =
    injection?.faultApplied === true &&
    fault.failedStep === control.failAt &&
    mismatches.length === 1 &&
    mismatches[0].id === control.assertion &&
    mismatches[0].present &&
    isDeepStrictEqual(mismatches[0].actual, control.actual) &&
    normalAtFailure?.assertions.some(({ id, passed }) => id === control.assertion && passed);
  return {
    schema: "positive-control-report/v1",
    journeyId: preset.id,
    control,
    normal,
    fault,
    outcome: normal.outcome === "passed" && expectedFailure ? "passed" : "failed",
  };
}

export function formatPositiveControlReport(report) {
  const lines = [
    `${report.journeyId}: ${report.outcome.toUpperCase()}`,
    `Fault: ${report.control.fault} at ${report.control.injectAt}`,
  ];
  for (const arm of ["normal", "fault"]) {
    const run = report[arm];
    lines.push(`${arm}: ${run.outcome.toUpperCase()}`);
    for (const step of run.steps) {
      if (step.error) lines.push(`  ${step.id}: ERROR ${step.error.message}`);
      for (const assertion of step.assertions) {
        const observed = assertion.present ? JSON.stringify(assertion.actual) : "<missing>";
        lines.push(
          `  ${step.id}/${assertion.id}: ${assertion.passed ? "PASS" : "FAIL"} (expected ${JSON.stringify(assertion.expected)}, observed ${observed})`,
        );
      }
    }
  }
  return lines.join("\n");
}

const check = (id, path, equals) => ({ id, path: path.split("."), equals });
const applied = (id, task, kind, assertions = []) => ({
  id,
  action: { task, kind },
  assertions: [check("applied", "outcome", "applied"), ...assertions],
});
const prepare = (task, parent) => [
  {
    id: `${task}-create`,
    action: { task, kind: "create", ...(parent ? { parent } : {}) },
    assertions: [check("applied", "outcome", "applied")],
  },
  applied(`${task}-plan`, task, "plan"),
];

function readSet(task, requiredTask, source) {
  return {
    id: `${task}-read-set`,
    action: { task, kind: "read-set", requiredTask, source },
    assertions: [check("applied", "outcome", "applied"), check(`required-${requiredTask}`, "requiredTask", true)],
  };
}

const finish = (task) => [
  applied(`${task}-start`, task, "start"),
  applied(`${task}-submit`, task, "submit"),
  applied(`${task}-review`, task, "review"),
  { id: `${task}-consent`, action: { task, kind: "consent" }, assertions: [check("consent-code", "code", null)] },
  { id: `${task}-complete`, action: { task, kind: "complete" }, assertions: [check("completion-code", "code", null)] },
  applied(`${task}-read`, task, "show", [check("task-done", "status", "done")]),
];

const consentJourney = {
  schema: JOURNEY_PRESET_SCHEMA,
  id: "child-task-completion-with-consent",
  steps: [
    ...prepare("parent"),
    ...prepare("child", "parent"),
    readSet("child", "parent", "ancestor"),
    ...finish("child"),
  ],
  positiveControl: {
    fault: "omit-consent",
    injectAt: "child-consent",
    failAt: "child-complete",
    assertion: "completion-code",
    actual: "consent_missing",
  },
};
const handoffJourney = {
  schema: JOURNEY_PRESET_SCHEMA,
  id: "dependent-task-handoff",
  steps: [
    ...prepare("producer"),
    ...finish("producer"),
    ...prepare("consumer"),
    {
      id: "link",
      action: { task: "consumer", kind: "link", dependency: "producer" },
      assertions: [check("link-code", "code", null)],
    },
    readSet("consumer", "producer", "task-relation"),
    applied("read-producer-delivery", "producer", "read-delivery", [
      check("handoff-content", "body", "# Journey delivery\n"),
    ]),
    ...finish("consumer"),
  ],
  positiveControl: {
    fault: "omit-dependency",
    injectAt: "link",
    failAt: "consumer-read-set",
    assertion: "required-producer",
    actual: false,
  },
};

export const BUILT_IN_JOURNEYS = [consentJourney, handoffJourney];
