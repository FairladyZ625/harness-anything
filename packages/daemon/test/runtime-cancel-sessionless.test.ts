// harness-test-tier: fast
// Issue #4831: a dispatch that exited before runtime_session_started has no session row.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentRuntimeEventV1 } from "@harness-anything/kernel";
import { doctorHealth } from "../src/daemon-host/repo-cell-doctor.ts";
import { cancelRuntime } from "../src/daemon-host/runtime-spawn-control.ts";
import { adoptRuntimes } from "../src/daemon-host/runtime-spawn-adoption.ts";
import { readRuntimeDispatchOwner } from "../src/daemon-host/runtime-dispatch-owner-evidence.ts";
import { runtimeSpawnError } from "../src/runtime-engine/runtime-spawn-errors.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const owner = { actor: { principal: { personId: "operator" }, executor: null }, source: "local" as const };
const foreign = { actor: { principal: { personId: "intruder" }, executor: null }, source: "local" as const };
const dispatchId = "dispatch_484848484848484848484848";
const runtimeSessionId = "runtime_484848484848484848484848";

function sessionlessFixture(t: test.TestContext) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-cancel-sessionless-"));
  t.after(() => removeTempRepository(rootDir));
  const ids = { dispatchId, instanceId: "instance-1", source: "local" as const },
    events: AgentRuntimeEventV1[] = [lifecycleEvent("R", runtimeSessionId, ids)],
    published: Array<{ type: string; payload: Record<string, unknown> }> = [],
    readDispatchLifecycle = dispatchLifecycleReadOf(() => events),
    dispatch = { actor: owner.actor, source: "local", payload: { dispatchId, instanceId: "instance-1" } };
  const projection = {
    readRuntimeSession: () => null,
    readDispatchLifecycle,
    readRuntimeSessions: () => [],
    readRuntimeDispatch: () => dispatch,
    readRuntimeSessionEvents: () => [],
    // The recorded group leader is gone, which is the stop proof cancel requires on POSIX.
    readRuntimeSessionEventsByType: () => [
      { type: "runtime_session_liveness_changed", source: "local", payload: { processGroupPid: 2_147_483_647 } },
    ],
  };
  const context = {
    input: { rootDir, repoId: "cancel-sessionless", now: () => "2026-12-04T00:00:00.000Z" },
    requiredRuntimeProjection: () => projection,
    processes: new Map(),
    exiting: new Set<string>(),
    ownsModelSlot: () => false,
    publishExit: async () => assert.fail("a sessionless dispatch has no stream to adopt"),
    publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
      published.push({ type, payload });
      if (type === "runtime_session_exited") events.push(lifecycleEvent("X", runtimeSessionId, ids));
      if (type === "runtime_session_outcome_observed")
        events.push({ ...lifecycleEvent("O", runtimeSessionId, ids), payload } as unknown as AgentRuntimeEventV1);
      return {};
    },
    controlReceipt: (_opId: string, _id: string, detail: string) => ({ detail }),
    runtimeSpawnError,
  };
  return { context, projection, published, readDispatchLifecycle };
}

test("owner lookup falls back to the dispatch when no session was ever started", (t) => {
  const f = sessionlessFixture(t);
  const found = readRuntimeDispatchOwner(f.projection as never, runtimeSessionId);
  assert.equal(found?.payload.dispatchId, dispatchId);
  assert.equal(found?.actor.principal.personId, "operator");
});

test("runtime cancel settles an exited dispatch that never started a session, carrying dispatchId", async (t) => {
  const f = sessionlessFixture(t);
  const receipt = await cancelRuntime(f.context as never, { runtimeSessionId }, owner);
  assert.equal(receipt.detail, "cancelled");
  const outcome = f.published.find(({ type }) => type === "runtime_session_outcome_observed");
  assert.equal(outcome?.payload.dispatchId, dispatchId);
  const exited = f.published.find(({ type }) => type === "runtime_session_exited");
  assert.equal(exited?.payload.dispatchId, dispatchId);
  const lifecycle = await f.readDispatchLifecycle({ by: "session", runtimeSessionId });
  assert.equal(lifecycle.status, "ready");
  if (lifecycle.status === "ready")
    assert.equal(lifecycle.rows[0]?.attempt.outcome, "cancelled", "nothing stays unsettled");
});

test("runtime cancel of a sessionless dispatch still refuses a foreign actor", async (t) => {
  const f = sessionlessFixture(t);
  await assert.rejects(cancelRuntime(f.context as never, { runtimeSessionId }, foreign), {
    code: "execution_scope_mismatch",
  });
  assert.deepEqual(f.published, []);
});

test("daemon recovery settles an exited sessionless dispatch and clears the doctor warning", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-recover-sessionless-"));
  t.after(() => removeTempRepository(rootDir));
  const ids = { dispatchId, instanceId: "instance-1", source: "local" as const },
    events: AgentRuntimeEventV1[] = [
      lifecycleEvent("R", runtimeSessionId, ids),
      lifecycleEvent("X", runtimeSessionId, ids),
    ],
    projection = {
      readRuntimeSession: () => null,
      readRuntimeSessions: () => [],
      readRuntimeDispatch: () => ({
        actor: owner.actor,
        source: "local",
        payload: { dispatchId, instanceId: ids.instanceId },
      }),
      readRuntimeSessionEventsByType: () => [],
      readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
    },
    context = {
      input: { rootDir, repoId: "recover-sessionless", now: () => "2026-12-04T00:00:00.000Z" },
      requiredRuntimeProjection: () => projection,
      processes: new Map(),
      exiting: new Set<string>(),
      dispatchState: { deactivate: () => undefined, activate: () => undefined },
      publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
        const eventType = type === "runtime_session_exited" ? "X" : "O";
        events.push({
          ...lifecycleEvent(eventType, runtimeSessionId, ids),
          payload: { ...payload },
        } as unknown as AgentRuntimeEventV1);
        return {};
      },
      runtimeSpawnError,
    },
    cell = {
      rootDir,
      mode: "local",
      input: { repoId: "recover-sessionless" },
      now: () => "2026-12-04T00:00:00.000Z",
      projection: {
        getEntity: () => undefined,
        list: () => ({ rows: [] }),
        readTaskChildCounts: () => ({}),
        currentLease: () => null,
        readCut: () => ({ sourceRevision: 1 }),
        readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
        readRelationCycleAudit: () => ({
          status: "ready",
          scannedEdges: 0,
          watermark: 1,
          sourceRevision: 1,
          issues: [],
        }),
      },
      operationId: () => "recover-sessionless",
      readResult: () => ({ outcome: "applied" }),
    };
  const doctorCheck = async () => {
    const receipt = await doctorHealth(cell as never, { kind: "doctor-health" }, owner);
    return (receipt as unknown as { checks: { id: string; status: string; count: number }[] }).checks.find(
      ({ id }) => id === "exited-unsettled-runtime",
    )!;
  };
  const before = await doctorCheck();
  assert.equal(before.status, "warn");
  assert.equal(before.count, 1);

  const results = await adoptRuntimes(context as never);

  assert.equal(results[0]?.outcome, "settled");
  const exited = events.find((event) => event.type === "runtime_session_exited");
  assert.equal(exited?.payload.dispatchId, dispatchId);
  const after = await doctorCheck();
  assert.equal(after.status, "ok");
  assert.equal(after.count, 0);
});
