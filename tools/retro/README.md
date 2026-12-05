# Offline retrospective tools

The retrospective CLI reads local repository history and ledger snapshots without writing to
`harness/tasks/`. Waste analysis uses `runtime-dispatch/v1` JSON records, review Markdown, report
JSON, and optional dispatch `stream.jsonl` metadata.

```powershell
npm run retro:waste -- --tasks-root "<ledger-root>/harness/tasks" --days 7 --out "$env:TEMP/retro-waste.json" --markdown "$env:TEMP/retro-waste.md"
```

`--tasks-root` defaults to `harness/tasks` relative to the current directory. JSON is also emitted
to standard output. The Markdown file is written only when `--markdown` is supplied. Output paths
are caller-owned and must be outside both the repository and the input ledger after resolving
filesystem links. Existing output files must be regular files with a single hard link.

The report hashes task identifiers into stable short references. It attributes dispatch token
usage only from top-level `runtime_metrics` events with a valid `totalTokens` counter and reports output-token
ratios when both counters exist. A missing token counter, absent stream, malformed line, or
truncated stream is counted as missing telemetry. It never estimates token usage. Report JSON is
used as a fallback only when dispatch streams contain no attributed token count.

Rework rounds use the larger of explicit `changes_requested` review count and retry-dispatch count,
avoiding double-counting the same return when both sources describe it. Rework duration share uses
durations for dispatches whose attempt index is greater than zero. When the ledger does not provide
per-retry token telemetry, rework token share is `null`. Merge
state is reported as unavailable when task-package metadata does not carry a canonical merge field.
Review themes use fixed keyword categories and are frequency-ranked deterministically. Proposed
targets divide recurring deterministic failures into static gates, repeated exploration into
templates or skills, and retry patterns into inspection thresholds.

`goodhart` audits Git patches in a bounded window for additions to gate exemption files, new
skip markers, and removed test assertions. It groups revert commits and timestamped
`changes_requested` review/execution records by their referenced module paths. The command emits
JSON to stdout and can write JSON and Markdown reports outside both the repository and selected
tasks root:

```powershell
npm run retro:goodhart -- --days 30 --out "$env:TEMP/goodhart.json" --markdown "$env:TEMP/goodhart.md"
```

Diff matching is heuristic and the report includes its limitations. A signal identifies a review
target and does not classify a gate or test change as unjustified on its own.
