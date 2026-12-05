---
name: fleet-efficiency-audit
description: Read-only fleet throughput patrol using one bounded telemetry snapshot and a small number of targeted follow-up reads.
---

# Fleet Efficiency Audit

Run the collector from the repository root.

```sh
node tools/fleet-efficiency-snapshot.mjs --json
```

The collector is the only required tool call. It reads existing Harness, GitHub, and Colab status
interfaces and never writes a file, ref, task, pull request, or schedule. Each external probe has a
bounded timeout. Treat an object with `status: "unavailable"` as an explicit observation and do not
turn it into a healthy result.

When `alertTriggered` is `false`, reply with exactly `QUIET_OK`. When it is `true`, report
`budgetSoftCapAlerts` first, then `tokenWasteAlerts`, then `breaches`. Task alerts belong in
`topSpeedups` even when `breaches` is empty. Use `reason` or each `reasons[].code` as the `key`,
copy the alert's `action` as the suggested next step, and include `taskId`, the measured value,
and its threshold in `evidence`. Use `totalTokens` and `thresholdTokens` for budget alerts, and
`reasons[].value` and `reasons[].threshold` for waste alerts, with the unit implied by the reason.
Use targeted read-only commands to spot-check at most three distinct IDs across the whole report,
starting with task alerts. Keep the report concise and use this shape.

```fleet-efficiency-audit
{
  "schema": "fleet-efficiency-audit/v1",
  "observedAt": "<snapshot observedAt>",
  "topSpeedups": [
    { "key": "<alert reason or breach key>", "action": "<suggested next step>", "evidence": "<id and observed metric or threshold evidence>" }
  ],
  "spotChecks": [
    { "id": "<entity id>", "result": "<short factual result>" }
  ],
  "unavailable": ["<probe name>"],
  "suppressedByHold": ["<hold key>"]
}
```

Order breaches by stalled task or review, CI flake, then Colab capacity or startup lag.
Use the exact breach key and entity ID from the snapshot. Never infer an owner, cause, or deadline
that the read APIs did not expose. `known_holds` are suppression evidence, not an instruction to
write or extend a hold. Expired holds must remain visible in the snapshot and must not suppress a
breach.

The patrol is an occurrence-owned read report. Multiple nodes may run it concurrently, and each
occurrence keeps its own output. Do not write a shared report path or mutate the task ledger.
