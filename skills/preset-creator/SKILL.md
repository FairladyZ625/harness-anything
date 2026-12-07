---
name: preset-creator
description: Scaffold, customize, validate, and simulate Harness Anything preset-manifest/v3 packages using `ha preset init`, `ha preset validate`, and `ha vertical simulate`. Use when authoring or migrating presets within the FDE domain bootstrap workflow.
---

# Preset Creator (FDE Preset Authoring Workflow)

`packages/preset/src/preset.contract.ts` is the single schema contract; `ha preset init` is the canonical scaffold. Never add CLI or daemon branches keyed by preset id.

## Workflow

1. **Choose shape**: `template-content` or `process-action`, and `outputShape` (`task-package-artifact` vs `repository-diff`).
2. **Scaffold**:
   ```sh
   ha preset init <preset-id> --vertical <domain>/<name> --title "<Title>" --dry-run
   ha preset init <preset-id> --vertical <domain>/<name> --title "<Title>"
   ```
   Creates `preset.json` (`preset-manifest/v3`), `PRESET.md` (`preset-document/v1`), `template-catalog.json` (`template-catalog/v2`), `templates/brief/{en-US,zh-CN}.md`, `checks/verify-deliverable.mjs`, and `samples/<gate-id>/{positive,negative}.json` under `verticals/<slug>/presets/<preset-id>/` (or `presets/<preset-id>/` for builtin verticals).
3. **Customize**: keep shared gates in `vertical.json`, preset gates in `preset.json` `completion`, select via `profiles[].completionGates` (`[]` if none), reference `bodyPath`-backed templates via `template://<id>@<version>`, and read frozen inputs from `HA_PRESET_INPUT` (see [gate-customization](../gate-customization/SKILL.md)).
4. **Validate & simulate**:
   ```sh
   ha preset validate --source <preset-dir> --json
   ha vertical simulate --source <domain>/<name> --preset <preset-id> --json
   ```
   For standalone presets: `ha preset install --source ./presets/<preset-id> [--dry-run] --json` and `ha preset audit --vertical <vertical-id>`.
5. **Broken user shadows / v2 migration**: remove legacy `checkerProfile` shadows via `ha preset uninstall <preset-id>` or upgrade to `preset-manifest/v3` (`outputShape`, `profiles`, `defaultProfile`, flat capability refs `{ id, kind, version }`, `{ name, type, required }[]` inputs, declarative `completion.{sources,gates}`).

## Checklist

- `ha preset validate` (`valid: true`) and `ha vertical simulate` pass positive/negative probes.
- `PRESET.md` has `preset-document/v1` frontmatter; every profile declares `completionGates`; new tests declare `// harness-test-tier:` on line 1.
