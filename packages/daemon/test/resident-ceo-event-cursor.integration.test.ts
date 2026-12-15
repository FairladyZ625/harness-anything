// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  localSettings,
  resolveHarnessLayout,
  serializeLocalSettings,
  type CanonicalEventReadRequest,
} from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createResidentCeoRuntimeController } from "../src/daemon-host/resident-ceo-runtime.ts";

function startWatcher(t: TestContext, heads: number[], laggedChecks: number) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-ceo-cursor-"));
  const { settingsLocalPath } = resolveHarnessLayout(rootDir);
  const repoId = "edge";
  const personId = "owner";
  const now = () => "2026-12-15T09:00:00.000Z";
  const profile = {
    schema: "resident-ceo-profile/v1",
    principalPersonId: personId,
    repoId,
    status: "running",
    updatedAt: now(),
    heartbeatIntervalSec: 0,
    lastWake: null,
  };
  mkdirSync(path.dirname(settingsLocalPath), { recursive: true });
  const residentCeoProfilesJson = JSON.stringify({ [personId]: profile });
  writeFileSync(settingsLocalPath, serializeLocalSettings(localSettings({ residentCeoProfilesJson })));

  // The pump imports the promise timer by name. Drive its actual retry schedule without wall-clock waits.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  const reads: CanonicalEventReadRequest[] = [];
  let checks = 0;
  const controller = createResidentCeoRuntimeController({
    context: {
      closeSignal: new AbortController().signal,
      closing: false,
      now,
      code: (error: unknown) => {
        throw error;
      },
      attemptHostRecovery: async () => undefined,
      requiredCell: () => ({ status: () => ({ rootDir, mode: "remote-edge" }) }),
      oidc: { bind: async () => ({ oidcPrincipal: { personId } }) },
      host: {
        run: async () => ({
          outcome: "applied",
          cut: { revision: ++checks <= laggedChecks ? 999 : heads.at(-1) },
        }),
        read: async (_repo: string, method: string, request: CanonicalEventReadRequest) => {
          assert.equal(method, "repo.events.read");
          const headRevision = heads[reads.length]!;
          reads.push(request);
          if (reads.length === heads.length) controller.stopWatcher(repoId, personId);
          const nextAfterRevision = Math.min(request.afterRevision + request.limit, headRevision);
          const events = Array.from({ length: nextAfterRevision - request.afterRevision }, (_, i) => ({
            workspaceRevision: request.afterRevision + i + 1,
          }));
          return { events, headRevision, nextAfterRevision, hasMore: nextAfterRevision < headRevision };
        },
      },
    } as never,
    guardCenterRelocation: () => undefined,
    runtimeNodeId: () => "edge",
  });
  t.after(async () => {
    await controller.closeResidentCeos();
    t.mock.timers.reset();
    syncBuiltinESMExports();
    removeTempRepository(rootDir);
  });
  controller.startWatcher(repoId, personId);
  return { reads, checks: () => checks };
}

test("lag retry exhaustion re-anchors before polling and one event catches up to the head", async (t) => {
  const watcher = startWatcher(t, [1000, 1200, 5000, 5000], 11);
  await setImmediate();
  for (let retry = 1; retry <= 10; retry++) {
    assert.equal(watcher.checks(), retry);
    assert.equal(watcher.reads.length, 1);
    t.mock.timers.tick(150);
    await setImmediate();
  }
  t.diagnostic(JSON.stringify(watcher.reads));
  assert.deepEqual(watcher.reads, [
    { afterRevision: 0, limit: 1 },
    { afterRevision: 0, limit: 1 },
    { afterRevision: 1200, limit: 1, waitMs: 25_000 },
    { afterRevision: 5000, limit: 1, waitMs: 25_000 },
  ]);
  assert.equal(watcher.checks(), 13);
});

test("an empty repository parks locally, then probes again without a zero-cursor long poll", async (t) => {
  const watcher = startWatcher(t, [0, 7, 7], 0);
  await setImmediate();
  assert.deepEqual(watcher.reads, [{ afterRevision: 0, limit: 1 }]);
  t.mock.timers.tick(25_000);
  await setImmediate();
  assert.deepEqual(watcher.reads, [
    { afterRevision: 0, limit: 1 },
    { afterRevision: 0, limit: 1 },
    { afterRevision: 7, limit: 1, waitMs: 25_000 },
  ]);
});
