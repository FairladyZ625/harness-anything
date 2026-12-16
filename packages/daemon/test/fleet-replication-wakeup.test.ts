// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createDurableEvidencePipe, createOperationalLogRing } from "../src/daemon-host/graded-log-channel.ts";
import { readCenterReplicationBatch } from "../src/daemon-host/fleet/center-listener.ts";
import {
  REPLICATION_WAKE_CHANNEL,
  createReplicationWakeHub,
  createWriteReplicationSequence,
  encodeReplicationWakeHint,
  parseReplicationWakeHint,
  watchLedgerFiles,
  type ReplicationWakeHub,
} from "../src/daemon-host/fleet/replication-wakeup.ts";

import { REPO_WRITER_PROTOCOL_VERSION, writerReceiptValue } from "../src/daemon-host/repo-writer-protocol.ts";

test("only matching applied commits skip the Fleet head read and wake subscribers at the event revision", () => {
  const hints: { repoId: string; headRevision: number }[] = [];
  let reads = 0;
  const sequence = createWriteReplicationSequence(
    () => {
      reads++;
      return { sequence: 12, revision: 53 };
    },
    {
      publishHint: (hint) => {
        hints.push(hint);
      },
    },
  );
  const receipt = (opId: string, revision: number, outcome = "applied") =>
    writerReceiptValue({
      schema: "harness-repo-writer-receipt/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      requestId: "request",
      outcome: "ok",
      committed: { opId: "accepted", revision: 42, sequence: 9 },
      value: { opId, revision, outcome },
    });
  const applied = receipt("accepted", 42);
  assert.equal(sequence("repo", applied), 9);
  assert.equal(reads, 0);
  assert.deepEqual(hints, [{ repoId: "repo", headRevision: 42 }]);
  const legacy = JSON.parse(JSON.stringify(applied));
  assert.deepEqual(legacy, { opId: "accepted", revision: 42, outcome: "applied" });
  for (const unmatched of [legacy, receipt("other", 42), receipt("accepted", 43)])
    assert.equal(sequence("repo", unmatched), 12);
  for (const outcome of ["op_rejected", "indeterminate", "no_changes"])
    assert.equal(sequence("repo", receipt("accepted", 42, outcome)), null);
  assert.equal(reads, 3);
  assert.deepEqual(
    hints.map((hint) => hint.headRevision),
    [42, 53, 53, 53],
  );
});

const SEED = 0x43d222a8;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function flushTurn(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(resolve);
  });
}

function scriptedHub(): { readonly hub: ReplicationWakeHub; readonly fireReconcile: () => void } {
  const intervals: Array<() => void> = [];
  const hub = createReplicationWakeHub({
    reconcileMs: 10_000,
    degradedPollMs: 0,
    schedule: (run) => run(),
    startInterval: (run) => {
      intervals.push(run);
      return () => {
        const index = intervals.indexOf(run);
        if (index >= 0) intervals.splice(index, 1);
      };
    },
    watchLedger: () => ({ armed: 0, close() {} }),
  });
  return {
    hub,
    fireReconcile: () => {
      const reconcile = intervals[0];
      if (!reconcile) throw new Error("reconcile interval was not armed");
      reconcile();
    },
  };
}

async function wakeTrace(seed: number): Promise<string> {
  const rand = mulberry32(seed);
  const hinted = 50 + Math.floor(rand() * 40);
  const caught = 1 + Math.floor(rand() * 20);
  const reorderHint = 1_000 + Math.floor(rand() * 100);
  const overflow = 1 + Math.floor(rand() * 5);
  let sequence = 0;
  let revision = 0;
  const { hub, fireReconcile } = scriptedHub();
  const read = () => ({ history: "h", sequence, revision });
  hub.bindReader("repo", read);
  hub.observeHead("repo", read);
  const steps: string[] = [];
  const controller = new AbortController();
  const pending = hub.waitForAdvance({
    repoId: "repo",
    afterSequence: 0,
    force: false,
    keepaliveMs: 60_000,
    waitSignal: controller.signal,
    relocated: () => false,
  });
  sequence = caught;
  revision = caught;
  const droppedBefore = hub.stats().hintsDropped;
  hub.dropNextHint("repo");
  hub.publishHint({ repoId: "repo", headRevision: hinted });
  const duringDrop = hub.observeHead("repo", read);
  steps.push(`drop:${hub.stats().hintsDropped > droppedBefore}:${duringDrop.sequence}`);
  fireReconcile();
  const reason = await pending;
  const caughtUp = hub.observeHead("repo", read);
  steps.push(`reconcile:${reason}:${caughtUp.sequence}:${caughtUp.revision}:${hinted}`);
  sequence = caught + 3;
  revision = caught + 3;
  hub.publishHint({ repoId: "repo", headRevision: reorderHint });
  const reordered = hub.observeHead("repo", read);
  steps.push(
    `reorder:${reordered.sequence}:${reordered.revision}:${reorderHint}:${reordered.revision !== reorderHint}`,
  );
  await flushTurn();
  const before = hub.stats().sqlReads;
  const abort = new AbortController();
  const waits = Array.from({ length: 100 }, () =>
    hub.waitForAdvance({
      repoId: "repo",
      afterSequence: sequence,
      force: true,
      keepaliveMs: 60_000,
      waitSignal: abort.signal,
      relocated: () => false,
    }),
  );
  const delta = hub.stats().sqlReads - before;
  abort.abort();
  await Promise.all(waits);
  steps.push(`reconnect:${delta}`);
  const noise = JSON.stringify({ repoId: "repo", headRevision: hinted, events: [{ type: "wal" }] });
  const sqlBefore = hub.stats().sqlReads;
  hub.ingestPayload(noise);
  steps.push(`eventjson:${parseReplicationWakeHint(noise) === null}:${hub.stats().sqlReads === sqlBefore}`);
  const ring = createOperationalLogRing({ cap: 2 });
  const pipe = createDurableEvidencePipe<string>({ cap: 2 });
  let ringDrops = 0;
  let pipeRefused = 0;
  for (let index = 0; index < 2 + overflow; index += 1) {
    if (!ring.tryAdmit()) ringDrops += 1;
    if (!pipe.tryPush(`line-${index}`)) pipeRefused += 1;
  }
  steps.push(`slow:${ringDrops}:${pipe.dropped}:${pipeRefused}:${pipe.size}:${overflow}`);
  hub.close();
  return steps.join("|");
}

test("shared cursor catches a dropped hint on reconcile and ignores event JSON", async () => {
  assert.equal(REPLICATION_WAKE_CHANNEL, "harness_replication_wakeup");
  const encoded = encodeReplicationWakeHint({ repoId: "repo", headRevision: 4 });
  assert.equal(encoded, JSON.stringify({ repoId: "repo", headRevision: 4 }));
  assert.deepEqual(parseReplicationWakeHint(encoded!), { repoId: "repo", headRevision: 4 });
  assert.equal(encodeReplicationWakeHint({ repoId: "", headRevision: 1 }), null);
  assert.equal(parseReplicationWakeHint(JSON.stringify({ wal: "page" })), null);
  assert.equal(parseReplicationWakeHint(JSON.stringify({ repoId: "repo", headRevision: 1, event: {} })), null);

  const first = await wakeTrace(SEED);
  const second = await wakeTrace(SEED);
  assert.equal(first, second);
  const [drop, reconcile, reorder, reconnect, eventjson, slow] = first.split("|");
  assert.equal(drop, "drop:true:0");
  const [, reason, sequence, revision, hinted] = reconcile!.split(":");
  assert.equal(reason, "advanced");
  assert.equal(sequence, revision);
  assert.notEqual(sequence, hinted);
  assert.notEqual(Number(sequence), 0);
  const [, reorderSequence, reorderRevision, reorderHint, ignoredHint] = reorder!.split(":");
  assert.equal(reorderSequence, reorderRevision);
  assert.notEqual(reorderRevision, reorderHint);
  assert.equal(ignoredHint, "true");
  assert.equal(reconnect, "reconnect:1");
  assert.equal(eventjson, "eventjson:true:true");
  const [, ringDrops, pipeDropped, pipeRefused, pipeSize, overflow] = slow!.split(":");
  assert.equal(pipeDropped, "0");
  assert.equal(ringDrops, overflow);
  assert.equal(pipeRefused, overflow);
  assert.equal(pipeSize, "2");
  assert.ok(Number(overflow) > 0);
});

test("equal sequence with mismatched history or revision does not short-circuit as caught-up", () => {
  let readCalls = 0;
  const sentinel = { commits: [], done: false, head: { history: "h2", sequence: 5, revision: 5 } };
  const matched = readCenterReplicationBatch({
    head: { history: "h1", sequence: 5, revision: 5 },
    after: { history: "h1", sequence: 5, revision: 5 },
    retentionWindowCommits: 100,
    readCommits: () => {
      readCalls += 1;
      return sentinel;
    },
  });
  assert.deepEqual(matched, { commits: [], done: true, head: { history: "h1", sequence: 5, revision: 5 } });
  assert.equal(readCalls, 0);

  const historyMismatch = readCenterReplicationBatch({
    head: { history: "h2", sequence: 5, revision: 5 },
    after: { history: "h1", sequence: 5, revision: 5 },
    retentionWindowCommits: 100,
    readCommits: () => {
      readCalls += 1;
      return sentinel;
    },
  });
  assert.equal(historyMismatch, sentinel);
  assert.equal(readCalls, 1);

  const revisionMismatch = readCenterReplicationBatch({
    head: { history: "h1", sequence: 5, revision: 6 },
    after: { history: "h1", sequence: 5, revision: 5 },
    retentionWindowCommits: 100,
    readCommits: () => {
      readCalls += 1;
      return sentinel;
    },
  });
  assert.equal(revisionMismatch, sentinel);
  assert.equal(readCalls, 2);
});

test("watcher error closes broken watchers cleanly, degrades to poll, and transient read errors do not crash reconcile", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-wake-watch-err-"));
  t.after(() => removeTempRepository(root));
  const storeDir = path.join(root, ".harness", "store", "generations", "3");
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(path.join(storeDir, "ledger.sqlite"), "");
  writeFileSync(path.join(storeDir, "ledger.sqlite-wal"), "");

  const fakeWatchers: Array<EventEmitter & { closed: boolean; close(): void }> = [];
  let onErrorCalled = 0;
  const watched = watchLedgerFiles(
    root,
    () => undefined,
    () => {
      onErrorCalled += 1;
    },
    (() => {
      const emitter = Object.assign(new EventEmitter(), {
        closed: false,
        close() {
          this.closed = true;
        },
      });
      fakeWatchers.push(emitter);
      return emitter as unknown as FSWatcher;
    }) as unknown as typeof import("node:fs").watch,
  );
  assert.equal(watched.armed, 3);
  assert.doesNotThrow(() => {
    fakeWatchers[0]!.emit("error", new Error("EPERM watcher failed"));
  });
  assert.equal(onErrorCalled, 1);
  assert.equal(
    fakeWatchers.every((w) => w.closed),
    true,
  );

  // Verify hub degrades on watch error, survives transient read errors across repos,
  // handles synchronous registerExternalWake without leaking unregister, and short-circuits waitForAdvance after close().
  const intervals: Array<() => void> = [];
  let triggerWatchError: (() => void) | undefined;
  let watchClosed = false;
  const hub = createReplicationWakeHub({
    reconcileMs: 10_000,
    degradedPollMs: 50,
    schedule: (run) => run(),
    startInterval: (run) => {
      intervals.push(run);
      return () => {
        const idx = intervals.indexOf(run);
        if (idx >= 0) intervals.splice(idx, 1);
      };
    },
    watchLedger: (_dir, _onChange, onError) => {
      triggerWatchError = onError;
      return {
        armed: 1,
        close: () => {
          watchClosed = true;
        },
      };
    },
  });
  let badReads = 0;
  let goodSeq = 0;
  hub.acquireStore("bad-repo", root, () => ({
    replicationPosition: () => {
      badReads += 1;
      throw new Error("SQLITE_BUSY");
    },
    close: () => undefined,
  }));
  hub.bindReader("good-repo", () => ({ history: "h", sequence: goodSeq, revision: goodSeq }));

  // Watch error closes watch and arms degraded poll interval.
  assert.equal(intervals.length, 1);
  triggerWatchError?.();
  assert.equal(watchClosed, true);
  assert.equal(intervals.length, 2);

  // Reconcile catches bad-repo's error and still reconciles good-repo.
  goodSeq = 2;
  assert.doesNotThrow(() => intervals[0]!());
  assert.ok(badReads >= 1);
  assert.equal(
    hub.observeHead("good-repo", () => ({ history: "h", sequence: goodSeq, revision: goodSeq })).sequence,
    2,
  );

  // Synchronous registerExternalWake callback invokes unregister without leaking it.
  let unregistered = 0;
  const syncReason = await hub.waitForAdvance({
    repoId: "good-repo",
    afterSequence: 2,
    force: false,
    keepaliveMs: 60_000,
    waitSignal: new AbortController().signal,
    registerExternalWake: (wake) => {
      wake();
      return () => {
        unregistered += 1;
      };
    },
    relocated: () => false,
  });
  assert.equal(syncReason, "external");
  assert.equal(unregistered, 1);

  // waitForAdvance after close() short-circuits immediately without reading.
  hub.close();
  const readsBeforeClosedWait = hub.stats().sqlReads;
  const closedReason = await hub.waitForAdvance({
    repoId: "good-repo",
    afterSequence: 2,
    force: true,
    keepaliveMs: 60_000,
    waitSignal: new AbortController().signal,
    relocated: () => false,
  });
  assert.equal(closedReason, "external");
  assert.equal(hub.stats().sqlReads, readsBeforeClosedWait);
});
