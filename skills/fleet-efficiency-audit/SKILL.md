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

When `alertTriggered` is `false`, reply with exactly `QUIET_OK`. Do not add a health essay or repeat
the unavailable probe details. When it is `true`, inspect at most three IDs from `breaches` with
targeted read-only commands. Keep the report concise and use this shape.

```fleet-efficiency-audit
{
  "schema": "fleet-efficiency-audit/v1",
  "observedAt": "<snapshot observedAt>",
  "topSpeedups": [
    { "key": "<breach key>", "action": "<one read-only or operational next step>", "evidence": "<id or metric>" }
  ],
  "spotChecks": [
    { "id": "<entity id>", "result": "<short factual result>" }
  ],
  "unavailable": ["<probe name>"],
  "suppressedByHold": ["<hold key>"]
}
```

Prioritize actionable speedups in this order. Unblock a stalled task or review, isolate a CI check
that alternates between pass and failure, then restore useful Colab capacity or reduce startup lag.
Use the exact breach key and entity ID from the snapshot. Never infer an owner, cause, or deadline
that the read APIs did not expose. `known_holds` are suppression evidence, not an instruction to
write or extend a hold. Expired holds must remain visible in the snapshot and must not suppress a
breach.

The patrol is an occurrence-owned read report. Multiple nodes may run it concurrently, and each
occurrence keeps its own output. Do not write a shared report path or mutate the task ledger.
