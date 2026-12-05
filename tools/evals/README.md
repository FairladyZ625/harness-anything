# Evaluation tools

## User journey acceptance

`fixtures/user-journey-acceptance.mjs` runs ordered actions through a caller-supplied adapter. Each step declares equality assertions against paths in the action's evidence. The first error or failed assertion stops the journey. The result includes the clock readings, executed steps, evidence, and the expected and observed values for each assertion.

The integration test runs the two built-in presets through the Daemon repository cell with a fixed clock, a fresh temporary repository per run, and a loopback identity fixture.

| Preset                               | Normal acceptance                                                                                                               | Positive control                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `child-task-completion-with-consent` | The child inherits the parent's required reading and reaches `done` after approval and consent.                                 | Omit consent. The child's completion returns `consent_missing`.         |
| `dependent-task-handoff`             | The consumer's read-set requires the completed producer. The consumer reads the producer's handoff artifact and reaches `done`. | Omit `depends-on`. The consumer's read-set lacks the required producer. |

The runner is imported by the caller's test so it can own that test's fixture and adapter:

```js
const preset = {
  schema: JOURNEY_PRESET_SCHEMA,
  id: "delivery-consumption",
  steps: [
    { id: "publish", action: "publish", assertions: [{ id: "accepted", path: ["accepted"], equals: true }] },
    { id: "read", action: "read", assertions: [{ id: "contents", path: ["body"], equals: "delivery" }] },
  ],
  positiveControl: {
    fault: "publish-empty",
    injectAt: "publish",
    failAt: "read",
    assertion: "contents",
    actual: "",
  },
};

const report = await runPositiveControl(preset, { withAdapter, clock: deterministicClock });
console.log(formatPositiveControlReport(report));
```

`withAdapter(run)` creates a fresh fixture, awaits `run(adapter)`, returns its result, and cleans up the fixture. The adapter's `execute(action, { fault })` returns `{ evidence }` with the real action result and adds `faultApplied: true` when it applies the named fault. The comparison passes when the normal journey passes and the fault causes exactly the declared assertion mismatch, including its observed value. `runJourney(preset, { adapter, clock })` executes the same assertions without a fault.

Run the runner tests through the isolated dispatcher with `--file tools/evals/user-journey-acceptance.test.mjs` and the lifecycle tests with `--file tools/evals/user-journey-acceptance.integration.test.mjs`.
