---
schema: preset-document/v1
description: Require a tamper-evident live-proof-manifest/v1 package with runtime fingerprint, real connectivity probes, unique GUI screenshot byte digests, zero selfcheck leaks, and multi-tenant isolation negative probes.
whenToUse: End-to-end live-stack GUI/CLI feature delivery or acceptance milestones that must prove real runtime behavior before submission.
---

# Live Acceptance

Use this preset when a task must deliver mechanically verified live-stack acceptance evidence (`artifacts/live-proof-manifest.json` + submitted screenshot/proof artifacts) instead of unit-only or mock-only claims.

## Required Artifact (`artifacts/live-proof-manifest.json`, schema `live-proof-manifest/v1`)

The witness script `checks/verify-live-proof.mjs` enforces seven mechanical anti-forgery invariants (without replacing Reviewer semantic judgment on business sufficiency):

1. **Process Commit Match**: `runtimeTarget.runningProcessCommit` matches frozen `commitSha` (and `witness.code.commitSha` on code submissions).
2. **Freshness**: `generatedAt >= runtimeTarget.startedAt` (ISO-8601 timestamps with timezone).
3. **Mock Restriction**: `mockMode` must be `"none"` or `"external-sandbox-only"`.
4. **Connectivity Probes**: `connectivityProbes` must contain at least 1 probe and all probes must report `ok: true` (non-5xx).
5. **Outcome Walkthrough & Unique Screenshots**: `outcomeWalkthrough.steps` must contain at least 1 step and all steps must report `status: "PASS"`; every GUI step screenshot must be a safe `artifacts/...` path, exist in submitted artifacts, match its declared SHA-256 byte digest, and have a globally unique SHA-256 across all steps.
6. **Zero Selfcheck Errors/Leaks**: `selfcheck` must report `0` across all seven counters (`consoleErrors`, `pageErrors`, `http5xx`, `brokenImages`, `externalRequests`, `localPathLeaks`, `secretLeaks`), and submitted manifest/HTML proof artifacts must contain no external URL or local filesystem path leaks.
7. **Multi-Tenant Negative Probe**: When `runtimeTarget.multiTenant.enabled === true`, `negativeProbes` must include at least one passing (`ok: true`) probe with `category: "tenant-isolation"`.
