// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { CanonicalEventStore, TaskProjection, WriteReceiptDraft } from "@harness-anything/kernel";
import { attachWriteReceiptAcceptance } from "../src/commands/write-receipt-settlement.ts";

const headDigest = `sha256:${"a".repeat(64)}`;
const fallbackDigest = `sha256:${"b".repeat(64)}`;

function makeProxyStore(options: {
  readonly currentRevision?: number;
  readonly eventRevision?: number;
  readonly onPublication?: () => void;
}) {
  const eventRevision = options.eventRevision ?? 4;
  const currentRevision = options.currentRevision ?? eventRevision;
  const event = {
    schema: "task-event/v1",
    opId: "op-receipt-proxy",
    workspaceRevision: eventRevision,
    occurredAt: "2026-12-10T05:00:00.000Z",
    type: "task_updated",
    taskId: "task-1",
    payload: {},
  };
  const backing = {
    canonicalRef: "sqlite:generation-3",
    ledgerMetadata: () => ({ repoId: "repo-1", generation: 3 as const, revision: currentRevision, storage: "sqlite" }),
    currentCut: () => ({ repoId: "repo-1", revision: currentRevision, headDigest, opId: event.opId }),
    readCommandOutcome: (opId: string) =>
      opId === event.opId
        ? {
            opId,
            status: "accepted_durable" as const,
            firstRevision: eventRevision,
            lastRevision: eventRevision,
            recordedAt: event.occurredAt,
            memberOpIds: [opId],
          }
        : null,
    readEvent: (opId: string) => (opId === event.opId ? event : null),
    readEventAtRevision: (revision: number) => (revision === eventRevision ? event : null),
    followerStatus: () => ({
      git: null,
      worktree: {
        status: "verified" as const,
        cut: { repoId: "repo-1", revision: eventRevision, headDigest },
      },
    }),
    publication: (targetEvent: { readonly workspaceRevision: number; readonly opId: string }) => {
      options.onPublication?.();
      return {
        commitSha: null,
        cut: {
          repoId: "repo-1",
          revision: targetEvent.workspaceRevision,
          headDigest: fallbackDigest,
          opId: targetEvent.opId,
        },
      };
    },
  };

  // Mirrors repo-read-runtime.ts lazyLedgerStore: an empty-target Proxy whose methods live only in get traps.
  const lazyStore = new Proxy({} as CanonicalEventStore, {
    get(_target, property) {
      const value: unknown = Reflect.get(backing, property, backing);
      return typeof value === "function" ? value.bind(backing) : value;
    },
  });

  // Mirrors repo-read-runtime.ts receiptStore overriding followerStatus on top of lazyLedgerStore.
  return new Proxy(lazyStore, {
    get(target, property, receiver) {
      if (property === "followerStatus") {
        return () => backing.followerStatus();
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function makeProjection(watermark = 4): TaskProjection {
  return {
    readCut: () => ({ status: "ready", watermark, sourceRevision: watermark, warnings: [] }),
  } as unknown as TaskProjection;
}

test("attachWriteReceiptAcceptance preserves Proxy({}, { get }) store traps on receipt-show and reuses receipt.cut", () => {
  let publicationCalls = 0;
  const store = makeProxyStore({
    eventRevision: 4,
    onPublication: () => {
      publicationCalls += 1;
    },
  });
  const draft: WriteReceiptDraft = {
    outcome: "applied",
    opId: "op-receipt-proxy",
    revision: 4,
    cut: { repoId: "repo-1", revision: 4, headDigest, opId: "op-receipt-proxy" },
    proof: {
      committedRevision: 4,
      appliedCut: 4,
      durable: true,
      canonicalVisible: true,
      worktreeVisible: true,
    },
  };

  const settled = attachWriteReceiptAcceptance(
    { store, projection: makeProjection(4) },
    { kind: "receipt-show", opId: "op-receipt-proxy" } as never,
    draft,
  );

  assert.equal(settled.status, "accepted_durable");
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.acceptance?.revisionTo, 4);
  assert.equal(settled.cut?.headDigest, headDigest);
  assert.equal(publicationCalls, 0);
});

test("attachWriteReceiptAcceptance falls back to Proxy store.publication when receipt.cut lags behind event revision", () => {
  let publicationCalls = 0;
  const store = makeProxyStore({
    eventRevision: 5,
    onPublication: () => {
      publicationCalls += 1;
    },
  });
  const draft: WriteReceiptDraft = {
    outcome: "applied",
    opId: "op-receipt-proxy",
    revision: 5,
    cut: { repoId: "repo-1", revision: 4, headDigest, opId: "op-receipt-proxy" },
  };

  const settled = attachWriteReceiptAcceptance(
    { store, projection: makeProjection(5) },
    { kind: "receipt-show", opId: "op-receipt-proxy" } as never,
    draft,
  );

  assert.equal(settled.status, "accepted_durable");
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.cut?.headDigest, fallbackDigest);
  assert.equal(publicationCalls, 1);
});

test("attachWriteReceiptAcceptance preserves Proxy({}, { get }) store traps on write actions using currentCut shortcut", () => {
  let publicationCalls = 0;
  const store = makeProxyStore({
    eventRevision: 4,
    currentRevision: 4,
    onPublication: () => {
      publicationCalls += 1;
    },
  });
  const draft: WriteReceiptDraft = {
    outcome: "applied",
    opId: "op-receipt-proxy",
    revision: 4,
    cut: { repoId: "repo-1", revision: 4, headDigest, opId: "op-receipt-proxy" },
  };

  const settled = attachWriteReceiptAcceptance(
    { store, projection: makeProjection(4) },
    { kind: "task-update" } as never,
    draft,
  );

  assert.equal(settled.status, "accepted_durable");
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.cut?.headDigest, headDigest);
  assert.equal(publicationCalls, 0);
});
