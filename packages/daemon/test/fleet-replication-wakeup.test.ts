// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { createDurableEvidencePipe, createOperationalLogRing } from "../src/daemon-host/graded-log-channel.ts";
import {
  REPLICATION_WAKE_CHANNEL,
  createReplicationWakeHub,
  encodeReplicationWakeHint,
  parseReplicationWakeHint,
  type ReplicationWakeHub,
} from "../src/daemon-host/fleet/replication-wakeup.ts";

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
