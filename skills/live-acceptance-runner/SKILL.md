---
name: live-acceptance-runner
description: Drive a real GUI or CLI stack through a bounded repair loop, capture fresh runtime evidence, and produce the platform live-acceptance proof artifacts. Use for live-stack acceptance work, not unit-only changes.
---

# Live Acceptance Runner

Use the `live-acceptance` preset for L1/L2 live-stack acceptance. The contract authority is `packages/preset/assets/software-coding/presets/live-acceptance/PRESET.md` and its `live-proof-manifest/v1` schema/Witness; do not reproduce its field list here. The deterministic proof renderer and browser selfcheck are `ha proof render` and `ha proof selfcheck` (see `ha proof --help`).

## Repair loop

1. **Fingerprint the target.** Identify the exact GUI/CLI entry point, environment, data tenant, base URL or command, and current commit. Start the app using the project’s documented runner. Record the launched process identity and commit; verify the responding endpoint belongs to that process, not a stale server. A healthy HTTP status alone does not prove the intended page or command works.
2. **Probe the user path.** Run the declared GUI/CLI journey against the real started stack, not mocks. For GUI, inspect rendered content and interactions; for CLI, execute the user-facing command and inspect its structured result. Check console/page errors, failed requests, HTTP 5xx, empty/placeholder output, and tenant isolation. Each step must test a named outcome.
3. **Repair the cause.** On a failure, keep its exact output and reproduction, trace it to the responsible layer, fix the product, restart only the owned target, and repeat the same probe. Do not mask errors with retries, weaken assertions, replace the target with a mock, or claim a screenshot is a repair. Stop after three attempts without new evidence and report the blocker.
4. **Capture fresh proof.** Capture each GUI state from the repaired run; never reuse an earlier image, even if the URL or source commit is unchanged. Save distinct screenshots under task `artifacts/` and calculate each digest from the actual bytes. Include a connectivity probe and a passing negative cross-tenant access probe whenever multi-tenancy is enabled. External integrations may use only a named test tenant/sandbox with reversible, idempotent data cleanup; never use production credentials or destructive production actions.
5. **Close the proof loop.** Build the `live-proof-manifest/v1` from the actual process, probes, outcomes, and captures. Run the live-acceptance preset Witness through the task’s declared completion gate (or `ha vertical simulate` for a dry-run fixture); fix every rejection at its source. Then run `ha proof render`, followed by `ha proof selfcheck --write-back`, and render/selfcheck again if the manifest changed. Require zero reported errors/leaks and a passing Witness for the submitted cut. Do not hand-author or post-process `acceptance-proof.html`.

## Isolation and truth

- Keep test data isolated by tenant and run identifier. Prove that tenant B cannot read tenant A’s seeded record; a successful same-tenant request is not an isolation test.
- Keep secrets out of manifests, screenshots, console logs, URLs, and reports. Redact before capture; never read or copy production secret values.
- Use only local disposable services or explicitly authorized external sandboxes. No production write, delete, payment, email, or ticket action.
- The browser selfcheck proves artifact/runtime hygiene, not business correctness. Reviewer semantic judgment still decides whether the walkthrough demonstrates the intended behavior.
- Keep artifacts tied to the current commit and current run. Do not claim L2 aggregation or cross-node review unless those outputs actually exist.

## Sandbox rehearsal

For a disposable target that deliberately serves a blank page and a failing API response, first record both failures, repair the page and endpoint, and rerun the same journey. The rehearsal is valid only when the initial blank/5xx failures are observed, the repaired journey succeeds, and the T1 Witness plus T2 selfcheck accept the resulting artifacts. The sandbox must be local, disposable, and contain no real credentials or external writes.
