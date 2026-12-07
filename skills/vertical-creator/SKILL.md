---
name: vertical-creator
description: Productized FDE 5-step workflow to interview a domain, scaffold a complete local vertical with `ha vertical init`, customize entities/templates/agents/gates, dry-run simulate with `ha vertical simulate`, and hand off a verified non-code or code vertical.
---

# Vertical Creator (FDE Domain Bootstrap Workflow)

Keep verticals 100% declarative under `verticals/<slug>/`—never add vertical-id branches to kernel, daemon, or CLI.

## 5-Step FDE Loop

1. **Interview**: lock (a) `<domain>/<name>` id (never reuse `software/coding`), (b) custom `artifact` entity kinds alongside contract `task`/`decision`/`fact`, (c) worker + independent reviewer `agents/*.json` (`agent-declaration/v1`), (d) declarative completion gates + RFC 6901 JSON Pointer bindings + positive/negative samples.
2. **Scaffold**:
   ```sh
   ha vertical init <domain>/<name> --title "<Title>" --preset <preset-id> --dry-run
   ha vertical init <domain>/<name> --title "<Title>" --preset <preset-id>
   ```
   Generates `vertical.json`, `capabilities.json`, `template-catalog.json` (`template-catalog/v2`), `presets/work-root/`, `presets/<preset-id>/` (`preset-manifest/v3`), `agents/{contributor,closeout-reviewer}.json`, and `samples/<gate-id>/{positive,negative}.json`. Add extra presets via `ha preset init <preset-id> --vertical <domain>/<name>` (see [preset-creator](../preset-creator/SKILL.md)).
3. **Customize**: extend `vertical.json` `entityKinds`, keep bilingual `templates/<slot>/{en-US,zh-CN}.md` anchors synced with `template-catalog.json` (never inline bodies), refine `agents/*.json`, and tailor gates + samples (see [gate-customization](../gate-customization/SKILL.md)).
4. **Dry-run simulate** (0 ledger writes):
   ```sh
   ha vertical validate --source <domain>/<name>
   ha vertical simulate --source <domain>/<name> --locale zh-CN --json
   ```
   Checks schema/catalog, `work-root` (`requiredTaskClass: "work"`), scaffold preview, task materialization, agent roster, and positive (`PASS`) / negative (`FAIL` + `gate_witness_missing`) gate probes. Clear broken legacy user preset pointers (`checkerProfile`) with `ha preset uninstall <id>`.
5. **Handoff**: activate via `ha init --vertical <id>`, verify `ha work create` + `ha task create`, and add `// harness-test-tier:` tests with zero core vertical-id branches.
