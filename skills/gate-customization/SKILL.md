---
name: gate-customization
description: Author, dry-run simulate, and troubleshoot declarative completion sources, JSON Schema predicates, and artifact bindings in vertical and preset packages using `ha vertical init`, `ha preset init`, and `ha vertical simulate`.
---

# Completion Gate Customization (FDE Declarative Gate Workflow)

Declare completion contracts in `vertical.json` or `preset.json` (`completion: { sources, gates, closeoutDefaults }`), never in `harness.yaml settings.gates` or CLI branches. Profiles select gate ids via `profiles[].completionGates`; `ha task complete` freezes sources, bindings, and scripts with the submission cut.

## Sources & fields

- `command`: preset script (`<preset-id>/<entrypoint-id>`) emitting `preset-script-result/v1` with `completion-witness` (`result`, `subjects`, `predicateType`, `predicate`, `diagnostic`) from `JSON.parse(process.env.HA_PRESET_INPUT).witnessInput`.
- `manual`: human sign-off via `ha task attest <task-id> --gate <gate-id> --result pass` (runtime executors cannot attest).
- `external`: pre-authorized external runner role.
- Set `appliesTo` (`artifacts` | `code` | `submission`), `subjects` (`"all-artifacts"` or `artifacts/` list), `resultSchema` (JSON Schema), and `bindings` (`{ artifact, pointer }` RFC 6901). Never use retired hosted CI kinds or `checkerProfile`.

## Authoring & probe loop

1. Scaffold: `ha vertical init <domain>/<name>` or `ha preset init <preset-id> --vertical <domain>/<name>`.
2. Tighten `resultSchema`, `bindings`, `checks/verify-deliverable.mjs`, and `samples/<gate-id>/{positive,negative}.json`.
3. Dry-run simulate (0 ledger writes):
   ```sh
   ha vertical simulate --source <domain>/<name> --preset <preset-id> --json
   ```
   Verify `positive.ok === true` (`result: "pass"`, `predicateIssues: []`) and `negative.ok === true` (`result: "fail"`, `blockerCode: "gate_witness_missing"`).
4. Live repair: fix artifact → `ha doc sync --submit --task <task-id>` → `ha task submit <task-id> --execution-id <exec-id> --amend` (or `ha task witness-rerun`).

## Troubleshooting

- `undeclared source` / `missing_gate`: declare in merged `vertical.json` / `preset.json` `completion.{sources,gates}`.
- `entrypoint_not_found` / `missing_provider`: match `<preset-id>/<entrypoint-id>` and declare/produce `completion-witness` (`checker` v1).
- `gates.<id>.predicate.<field>`: predicate failed `resultSchema` or bound JSON Pointer equality.
- `unknown field "checkerProfile"`: run `ha preset uninstall <id>` or migrate to `completion.{sources,gates}`.
- `gate_witness_missing`: no passing witness for current submission digest; repair + amend submit or rerun gate.

Contract sources: `packages/kernel/src/schemas/completion-{source,predicate}.ts`, `packages/preset/src/{preset-runtime,vertical-simulate}.ts`, `packages/daemon/src/daemon-host/repo-cell-command-witness.ts`.
