// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { runtimeEventContentClaims } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import {
  canonicalEventWritePlan,
  makeTaskEventStore,
  type CanonicalWriteBundle,
} from "../../src/store/task-event-store.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { appendRuntimeQueryFixtures } from "../postgres/pg-runtime-query-parity.fixture.ts";
import { initRepo } from "../store/task-event-store.fixtures.ts";
import { outcome, requested, runtimeEvent, started } from "../store/dispatch-lifecycle.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

for (const reason of ["lease", "runtime"] as const)
  test(`freeze refuses an unreleased ${reason} before taking the writer epoch`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-freeze-refusal-")),
      repoId = "migration",
      scope = { tenantId: "tenant", projectId: "project", policyEpoch: 0, readers: [] };
    initRepo(root);
    const store = makeTaskEventStore({ repoId, rootDir: root });
    try {
      if (reason === "lease")
        for (const event of lifecycleFixture().events.slice(0, 2))
          store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      else {
        const candidates: CanonicalWriteBundle[] = [];
        let revision = 1;
        await appendRuntimeQueryFixtures(
          async (value) => {
            candidates.push(value);
            revision++;
          },
          () => revision,
        );
        for (const value of candidates.slice(0, 3)) store.append(value);
      }
      const endpoint = openSqliteMigrationEndpoint({ rootDir: root, repoId, scope }),
        before = await endpoint.epoch();
      try {
        await assert.rejects(endpoint.export("refusal"), { code: `storage_migration_${reason}_active` });
        assert.equal(await endpoint.epoch(), before);
        assert.equal(await endpoint.state(), null);
        process.stdout.write(`MIGRATION_FREEZE_REFUSAL ${reason}: no epoch takeover\n`);
      } finally {
        await endpoint.close();
      }
    } finally {
      await store.drain();
      removeTempRepository(root);
    }
  });

test("settled awaiting_ruling and waiting_backoff dispatch groups do not block cold storage migration", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-settled-dispatch-migration-")),
    sourceRoot = path.join(root, "source"),
    targetRoot = path.join(root, "target"),
    scope = { tenantId: "tenant", projectId: "project", policyEpoch: 0, readers: [] };
  mkdirSync(sourceRoot, { recursive: true });
  mkdirSync(targetRoot, { recursive: true });
  initRepo(sourceRoot);
  initRepo(targetRoot);
  const writer = makeTaskEventStore({ repoId: "settled-dispatch", rootDir: sourceRoot }),
    events = [
      requested("dispatch-ruling", "session-ruling"),
      started("session-ruling"),
      runtimeEvent("runtime_session_exited", { runtimeSessionId: "session-ruling" }),
      outcome("session-ruling", "failed", {
        classification: "awaiting_ruling",
        reason: "operator_ruling_needed",
        fallbackState: "exhausted",
      }),
      requested("dispatch-backoff", "session-backoff"),
      started("session-backoff"),
      runtimeEvent("runtime_session_exited", { runtimeSessionId: "session-backoff" }),
      outcome("session-backoff", "failed", {
        classification: "provider_quota",
        reason: "quota",
        fallbackState: "scheduled",
      }),
    ];
  let source: ReturnType<typeof openSqliteMigrationEndpoint> | undefined,
    target: ReturnType<typeof openSqliteMigrationEndpoint> | undefined;
  try {
    for (const [index, raw] of events.entries()) {
      const event = { ...raw, workspaceRevision: index + 1 };
      writer.append({
        event,
        plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
        blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
      });
    }
    await writer.drain();
    source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId: "settled-dispatch", scope });
    target = openSqliteMigrationEndpoint({ rootDir: targetRoot, role: "target", repoId: "settled-dispatch", scope });
    const before = await source.export("settled-run"),
      receipt = await migrateStorage({
        repoId: "settled-dispatch",
        runId: "settled-run",
        source,
        target,
        exportDirectory: path.join(root, "export"),
      });
    assert.equal(receipt.phase, "target_activated");
    assert.deepEqual(await target.export("settled-run"), before);
  } finally {
    await source?.close();
    await target?.close();
    removeTempRepository(root);
  }
});
