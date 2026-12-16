// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalEventWritePlan,
  createAgentRuntimeEvent,
  runtimeDefinitionSnapshotArtifact,
  type AgentRuntimeEventV1,
} from "@harness-anything/kernel";
import { makeTaskEventStore } from "@harness-anything/storage";
import { makeTaskProjection } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  pickWriterReceiptCut,
  postRequestCutPlan,
  resolveCompletedLedgerCut,
} from "../src/daemon-host/repo-orchestration-host.ts";
import { appendAuxiliaryRuntimeIngress, runtimeIngressReceipt } from "../src/daemon-host/repo-cell-runtime-ingress.ts";
import { writerLedgerCut, type RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import type { RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { controlReceipt } from "../src/daemon-host/runtime-spawn-settlement.ts";

function attachedStatus(ledgerRevision: number, generation = 1, projectionReadable = true): RepoCellStatus {
  return {
    repoId: "repo-cut-test",
    rootDir: "/tmp/repo-cut-test",
    mode: "local",
    state: "attached",
    generation,
    ledgerRevision,
    projectionReadable,
    queueDepth: 0,
    lastError: null,
    causeClass: null,
    recoveryMs: null,
    materialization: null,
  };
}

function initGitRepo(prefix: string): string {
  const rootDir = mkdtempSync(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", rootDir, "init", "-q"]);
  execFileSync("git", ["-C", rootDir, "config", "user.name", "Cut Test"]);
  execFileSync("git", ["-C", rootDir, "config", "user.email", "cut-test@example.invalid"]);
  execFileSync("git", ["-C", rootDir, "commit", "--allow-empty", "-qm", "base"]);
  return rootDir;
}

function dispatchPayload(repoId: string, opId: string) {
  const dispatchKey = `dispatch-${opId}`;
  const hash = createHash("sha256").update(`${repoId}\0${dispatchKey}`).digest("hex");
  const definitionSnapshot = {
    schema: "agent-definition-snapshot/v1" as const,
    configVersion: 1,
    instanceId: "worker-test",
    installationId: "install-test",
    kindId: "codex",
    providerId: "test-provider",
    model: "model",
    reasoningEffort: null,
    endpointKind: "official" as const,
    baseUrlHash: null,
    authMode: "subscription" as const,
  };
  const definitionArtifact = runtimeDefinitionSnapshotArtifact(definitionSnapshot);
  return {
    definitionArtifact,
    payload: {
      dispatchKey,
      dispatchId: `dispatch_${hash.slice(0, 24)}`,
      runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
      instanceId: definitionSnapshot.instanceId,
      installationId: definitionSnapshot.installationId,
      kindId: definitionSnapshot.kindId,
      definitionSnapshotRef: definitionArtifact.ref,
      definitionSnapshot,
    },
  };
}

function runtimeHeartBeatEvent(
  repoId: string,
  opId: string,
  workspaceRevision: number,
): {
  readonly event: AgentRuntimeEventV1;
  readonly blobs: readonly { sha256: string; size: number; mediaType: string; body: string }[];
} {
  const { definitionArtifact, payload } = dispatchPayload(repoId, opId);
  const event = createAgentRuntimeEvent({
    eventId: `event-${createHash("sha256").update(opId).digest("hex")}`,
    opId,
    workspaceRevision,
    type: "runtime_dispatch_requested",
    actor: { principal: { personId: "person-test" }, executor: null },
    source: "local",
    occurredAt: "2026-12-16T00:00:00.000Z",
    payload,
  }) as AgentRuntimeEventV1;
  return {
    event,
    blobs: [{ ...definitionArtifact.claim, body: definitionArtifact.body }],
  };
}

test("resolveCompletedLedgerCut positive & negative controls preserve exact cut reuse and fallback safety", () => {
  const repoId = "repo-cut-test";
  const cut2 = { repoId, revision: 2, headDigest: "sha256:" + "2".repeat(64) };
  const cut3 = { repoId, revision: 3, headDigest: "sha256:" + "3".repeat(64) };
  let fallbackCalls = 0;

  // Positive control: matching receiptCut avoids replica.ledgerCut() and still emits exact ledgerCut.
  const positive = resolveCompletedLedgerCut({
    repoId,
    status: attachedStatus(2),
    publishedHead: { generation: 1, revision: 1 },
    receiptCut: cut2,
    readFallbackCut: () => {
      fallbackCalls += 1;
      return cut2;
    },
  });
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(positive.ledgerCutPatch, { ledgerCut: cut2 });
  assert.deepEqual(positive.nextPublishedHead, { generation: 1, revision: 2 });

  // Same head short-circuits cleanly without fallback.
  const unchanged = resolveCompletedLedgerCut({
    repoId,
    status: attachedStatus(2),
    publishedHead: positive.nextPublishedHead,
    receiptCut: undefined,
    readFallbackCut: () => {
      fallbackCalls += 1;
      return cut2;
    },
  });
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(unchanged.ledgerCutPatch, {});

  // Negative control 1: missing receiptCut falls back to replica.ledgerCut().
  const missingCut = resolveCompletedLedgerCut({
    repoId,
    status: attachedStatus(3),
    publishedHead: positive.nextPublishedHead,
    receiptCut: undefined,
    readFallbackCut: () => {
      fallbackCalls += 1;
      return cut3;
    },
  });
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(missingCut.ledgerCutPatch, { ledgerCut: cut3 });

  // Negative control 2: stale/mismatched revision or foreign repoId falls back to replica.ledgerCut().
  for (const badReceiptCut of [cut2, { repoId: "other-repo", revision: 3, headDigest: cut3.headDigest }]) {
    const beforeCalls = fallbackCalls;
    const mismatched = resolveCompletedLedgerCut({
      repoId,
      status: attachedStatus(3),
      publishedHead: { generation: 1, revision: 2 },
      receiptCut: badReceiptCut,
      readFallbackCut: () => {
        fallbackCalls += 1;
        return cut3;
      },
    });
    assert.equal(fallbackCalls, beforeCalls + 1);
    assert.deepEqual(mismatched.ledgerCutPatch, { ledgerCut: cut3 });
  }

  // Unavailable or unreadable projection skips both cut and fallback.
  const beforeUnreadable = fallbackCalls;
  const unreadable = resolveCompletedLedgerCut({
    repoId,
    status: attachedStatus(3, 1, false),
    publishedHead: { generation: 1, revision: 2 },
    receiptCut: cut3,
    readFallbackCut: () => {
      fallbackCalls += 1;
      return cut3;
    },
  });
  assert.equal(fallbackCalls, beforeUnreadable);
  assert.deepEqual(unreadable.ledgerCutPatch, {});
});

test("pickWriterReceiptCut and postRequestCutPlan handle all write, non-ledger, and latch recovery paths", () => {
  const committed = { repoId: "repo-cut-test", revision: 5, headDigest: "sha256:" + "5".repeat(64) };
  const sym = { repoId: "repo-cut-test", revision: 4, headDigest: "sha256:" + "4".repeat(64) };
  const explicit = { repoId: "repo-cut-test", revision: 3, headDigest: "sha256:" + "3".repeat(64) };

  assert.equal(pickWriterReceiptCut({ [writerLedgerCut]: sym, cut: explicit }, committed), committed);
  assert.equal(pickWriterReceiptCut({ [writerLedgerCut]: sym, cut: explicit }), sym);
  assert.equal(pickWriterReceiptCut({ cut: explicit }), explicit);
  assert.equal(pickWriterReceiptCut(true), undefined);

  const attached = attachedStatus(5, 1, true);
  const nonLedgerMethods: RepoWriterRequestV1["method"][] = [
    "settlePendingMaterialization",
    "hasBuiltinExecutor",
    "backup",
    "pruneReplicationLog",
    "fleetBackup",
  ];
  for (const method of nonLedgerMethods) {
    assert.deepEqual(
      postRequestCutPlan({
        method,
        value: { ok: true },
        receiptCut: undefined,
        lastPublishedStatus: attached,
      }),
      { action: "skip" },
      `${method} must not poll status/cut`,
    );
  }

  for (const value of [
    { outcome: "no_changes" },
    { schema: "agent-dispatch-preview/v1", outcome: "applied" },
    { status: "settled_no_write", outcome: "applied" },
  ]) {
    assert.deepEqual(
      postRequestCutPlan({
        method: "run",
        value,
        receiptCut: undefined,
        lastPublishedStatus: attached,
      }),
      { action: "skip" },
    );
  }

  // Positive control: op_rejected may latch the in-worker cell from "attached" -> "unavailable"
  // (e.g. fatal invalid_store or rollback error) and MUST publish status rather than skipping.
  for (const method of ["run", "runtimeIngress"] as const) {
    for (const value of [
      { outcome: "op_rejected", code: "invalid_store" },
      { status: "settled_no_write", outcome: "op_rejected", code: "invalid_store" },
    ]) {
      assert.deepEqual(
        postRequestCutPlan({
          method,
          value,
          receiptCut: undefined,
          lastPublishedStatus: attached,
        }),
        { action: "publish", receiptCut: undefined },
        `${method} op_rejected must publish status so a latch to unavailable is never hidden`,
      );
    }
  }

  // Latch publication triggers 0 replica.ledgerCut() calls both when latched (unavailable)
  // and on a negative-control non-latching op_rejected (attached at unchanged head).
  let latchFallbackCalls = 0;
  for (const statusAfterReject of [
    {
      ...attached,
      state: "unavailable" as const,
      projectionReadable: true,
      causeClass: "data-shape" as const,
      lastError: "invalid store",
    },
    {
      ...attached,
      state: "unavailable" as const,
      projectionReadable: false,
      causeClass: "projection" as const,
      lastError: "corrupt projection",
    },
    attached,
  ]) {
    const resolved = resolveCompletedLedgerCut({
      repoId: "repo-cut-test",
      status: statusAfterReject,
      publishedHead: { generation: 1, revision: 5 },
      receiptCut: undefined,
      readFallbackCut: () => {
        latchFallbackCalls += 1;
        return committed;
      },
    });
    assert.deepEqual(resolved.ledgerCutPatch, {});
    assert.deepEqual(resolved.nextPublishedHead, { generation: 1, revision: 5 });
  }
  assert.equal(latchFallbackCalls, 0);

  // Latch recovery: unavailable cell recovering on read-only task-list MUST still publish cut.
  assert.deepEqual(
    postRequestCutPlan({
      method: "run",
      value: { status: "settled_no_write", outcome: "applied" },
      receiptCut: undefined,
      lastPublishedStatus: { ...attached, state: "unavailable" },
    }),
    { action: "publish", receiptCut: undefined },
  );

  // Indeterminate write or applied write with receiptCut MUST publish cut.
  assert.deepEqual(
    postRequestCutPlan({
      method: "runtimeIngress",
      value: { outcome: "indeterminate" },
      receiptCut: undefined,
      lastPublishedStatus: attached,
    }),
    { action: "publish", receiptCut: undefined },
  );
  assert.deepEqual(
    postRequestCutPlan({
      method: "runtimeIngress",
      value: { outcome: "applied" },
      receiptCut: committed,
      lastPublishedStatus: attached,
    }),
    { action: "publish", receiptCut: committed },
  );
});

test("runtimeIngressReceipt and controlReceipt carry writerLedgerCut symbol without adding enumerable JSON keys", async (t) => {
  const rootDir = initGitRepo("ha-runtime-ingress-cut-");
  const repoId = "repo-cut-symbol";
  const store = makeTaskEventStore({ rootDir, repoId });
  t.after(async () => {
    await store.drain();
    removeTempRepository(rootDir);
  });

  const { event, blobs } = runtimeHeartBeatEvent(repoId, "op-ingress-1", 1);
  const plan = canonicalEventWritePlan(event, "agent-runtime/v1", event.opId);
  store.append({ event, plan, blobs });

  const expectedCut = store.publication(event).cut;
  const cell = {
    store,
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as never;

  const receipt = runtimeIngressReceipt(cell, event) as Record<string | symbol, unknown>;
  assert.equal("cut" in receipt, false, "runtimeIngressReceipt must keep closed JSON keys unchanged");
  assert.deepEqual(receipt[writerLedgerCut], expectedCut);
  const reused = { ...receipt, reused: true } as Record<string | symbol, unknown>;
  assert.deepEqual(reused[writerLedgerCut], expectedCut);
  assert.equal("cut" in JSON.parse(JSON.stringify(receipt)), false);
  assert.equal("cut" in JSON.parse(JSON.stringify(reused)), false);

  // Real SQLite cut before-vs-after check: missing .cut fell back to replica.ledgerCut(); [writerLedgerCut] reuses it.
  let beforeCalls = 0;
  resolveCompletedLedgerCut({
    repoId,
    status: { ...attachedStatus(1), repoId },
    publishedHead: { generation: 1, revision: 0 },
    receiptCut: (receipt as { cut?: typeof expectedCut }).cut,
    readFallbackCut: () => {
      beforeCalls += 1;
      return store.currentCut();
    },
  });
  assert.equal(beforeCalls, 1);
  let afterCalls = 0;
  const afterResolved = resolveCompletedLedgerCut({
    repoId,
    status: { ...attachedStatus(1), repoId },
    publishedHead: { generation: 1, revision: 0 },
    receiptCut: pickWriterReceiptCut(receipt),
    readFallbackCut: () => {
      afterCalls += 1;
      return store.currentCut();
    },
  });
  assert.equal(afterCalls, 0);
  assert.deepEqual(afterResolved.ledgerCutPatch, {
    ledgerCut: { repoId: expectedCut.repoId, revision: expectedCut.revision, headDigest: expectedCut.headDigest },
  });

  // Control receipt applied vs pending: applied carries symbol, JSON serialization stays exact.
  const { event: cancelEvent, blobs: cancelBlobs } = runtimeHeartBeatEvent(repoId, "op-cancel-2", 2);
  store.append({
    event: cancelEvent,
    plan: canonicalEventWritePlan(cancelEvent, "agent-runtime/v1", cancelEvent.opId),
    blobs: cancelBlobs,
  });
  const cancelContext = {
    input: {},
    requiredRuntimeStore: () => store,
  } as never;
  const cancelApplied = controlReceipt(
    cancelContext,
    cancelEvent.opId,
    String((cancelEvent.payload as { runtimeSessionId: string }).runtimeSessionId),
    "cancelled",
  ) as Record<string | symbol, unknown>;
  assert.equal(cancelApplied.outcome, "applied");
  assert.equal("cut" in cancelApplied, false);
  assert.deepEqual(cancelApplied[writerLedgerCut], store.publication(cancelEvent).cut);
  assert.equal("cut" in JSON.parse(JSON.stringify(cancelApplied)), false);

  const cancelPending = controlReceipt(cancelContext, "op-missing-cancel", "runtime_missing", "cancelled") as Record<
    string | symbol,
    unknown
  >;
  assert.equal(cancelPending.outcome, "pending");
  assert.equal(cancelPending[writerLedgerCut], undefined);
  assert.equal("cut" in cancelPending, false);
});

test("appendAuxiliaryRuntimeIngress launchGeneration attaches started.event cut without mutating JSON receipt", async (t) => {
  const rootDir = initGitRepo("ha-launch-gen-cut-");
  const repoId = "repo-launch-gen";
  const store = makeTaskEventStore({ rootDir, repoId });
  const projection = makeTaskProjection({ rootDir, eventStore: store });
  t.after(async () => {
    projection.close();
    await store.drain();
    removeTempRepository(rootDir);
  });

  const cell = {
    input: { repoId, killpoint: undefined },
    store,
    projection,
    now: () => "2026-12-16T00:00:00.000Z",
    requiredCellText: (value: unknown) => String(value),
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as never;

  const { definitionArtifact, payload } = dispatchPayload(repoId, "op-launch-1");
  const dispatchAction = {
    type: "runtime_dispatch_requested",
    opId: "op-launch-1",
    payload,
    resultBody: definitionArtifact.body,
    dispatchContext: {
      role: null,
      taskId: null,
      executionId: null,
      launchGeneration: 1,
    },
  } as never;
  const binding = {
    actor: { principal: { personId: "person-test" }, executor: null },
    source: "local",
    authorizationDecision: {
      schema: "authorization-decision/v1",
      outcome: "allowed",
      actor: { principal: { personId: "person-test" }, executor: null },
      source: "local",
      action: "runtime-ingress",
      repoId,
      decidedAt: "2026-12-16T00:00:00.000Z",
    },
  } as never;

  const receipt = appendAuxiliaryRuntimeIngress(cell, dispatchAction, binding) as Record<string | symbol, unknown>;
  assert.equal(receipt.opId, "op-launch-1");
  assert.equal(receipt.outcome, "applied");
  assert.equal("cut" in receipt, false);
  assert.equal("cut" in JSON.parse(JSON.stringify(receipt)), false);

  const startedEvent = store.readEvent("op-launch-1-started");
  assert.ok(startedEvent);
  assert.equal(startedEvent.workspaceRevision, 2);
  const extractedCut = pickWriterReceiptCut(receipt);
  assert.deepEqual(extractedCut, store.publication(startedEvent).cut);
  assert.equal(extractedCut?.revision, 2);

  let fallbackCalls = 0;
  const resolved = resolveCompletedLedgerCut({
    repoId,
    status: { ...attachedStatus(2), repoId },
    publishedHead: { generation: 1, revision: 0 },
    receiptCut: extractedCut,
    readFallbackCut: () => {
      fallbackCalls += 1;
      return null;
    },
  });
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(resolved.ledgerCutPatch, {
    ledgerCut: {
      repoId,
      revision: 2,
      headDigest: store.publication(startedEvent).cut.headDigest,
    },
  });
});
