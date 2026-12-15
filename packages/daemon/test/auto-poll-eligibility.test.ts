// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { createAutoPollCache } from "../src/daemon-host/node-auto-dispatch.ts";
import type { RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import type { CanonicalEventStore } from "@harness-anything/kernel";
import { guardRepoCellWriteStore } from "../src/daemon-host/repo-cell-write-authorization.ts";
import { pollStatus } from "../src/daemon-host/repo-cell-write-poll.ts";

const heartbeat = {
  schema: "agent-runtime-event/v1",
  type: "runtime_session_liveness_changed",
  payload: { runtimeSessionId: "session", liveness: "live" },
};
const fact = { schema: "fact-event/v1", type: "fact_recorded", payload: {} };
const kb = { schema: "kb-document-event/v1", type: "kb_document_upserted", payload: {} };

function openPollFixture() {
  let revision = 10;
  const store = {
    append: ({ event }) => {
      if (event.opId === "reject") throw new Error("append failed");
      return { event, revision: event.workspaceRevision } as never;
    },
  } as CanonicalEventStore;
  let writer = guardRepoCellWriteStore(store, "repo");
  const open = () => {
    writer = guardRepoCellWriteStore(store, "repo");
  };
  const status = (overrides: Partial<RepoCellStatus> = {}) =>
    pollStatus(writer, {
      repoId: "repo",
      mode: "remote-center",
      state: "attached",
      generation: 1,
      queueDepth: 0,
      projectionReadable: true,
      ledgerRevision: revision,
      projectionWatermark: revision,
      ...overrides,
    } as RepoCellStatus);
  const append = (...events: readonly object[]) => {
    const members = events.map((event, i) => ({ event: { ...event, workspaceRevision: revision + i + 1 } }));
    writer.append({ ...members.at(-1), preceding: members.slice(0, -1) } as never);
    revision += events.length;
  };
  const cache = createAutoPollCache<number>(() => false);
  const read = () => {
    const entry = cache(status, "reader", 100);
    if (entry.hit !== undefined) return entry.hit;
    entry.store(revision, Infinity, revision);
    return revision;
  };
  return { open, append, status, read, cache, revision: () => revision };
}

test("only independent committed events preserve the poll result, including atomic batches", () => {
  const { append, read, revision } = openPollFixture();
  const first = read();
  for (const noise of [
    heartbeat,
    fact,
    ...["fact_reclassified", "fact_archived", "fact_unarchived"].map((type) => ({ ...fact, type })),
    kb,
  ]) {
    append(noise);
    assert.equal(read(), first, noise.type);
  }
  append(kb, heartbeat, fact);
  assert.equal(read(), first);
  assert.throws(() => append({ opId: "reject" }), /append failed/u);
  assert.equal(read(), first);

  for (const event of [
    ...[
      "task_created",
      "task_started",
      "lease_acquired",
      "lease_released",
      "execution_submitted",
      "review_recorded",
    ].map((type) => ({ schema: "task-event/v1", type })),
    ...[
      "runtime_dispatch_requested",
      "runtime_session_started",
      "runtime_session_exited",
      "runtime_session_cancelled",
    ].map((type) => ({ ...heartbeat, type })),
    ...[{ stopUnconfirmed: true }, { controlRequest: { action: "cancel" } }, { controlReceipt: {} }, { future: 1 }].map(
      (extra) => ({ ...heartbeat, payload: { ...heartbeat.payload, ...extra } }),
    ),
    { ...fact, taskId: "linked" },
    { ...fact, payload: { supersedes: {} } },
    { ...fact, type: "fact_unknown" },
    { ...kb, type: "kb_document_unknown" },
    { schema: "settings-event/v1", type: "settings_changed" },
    { schema: "settings-event/v1", type: "settings_updated" },
    { schema: "relation-event/v1", type: "relation_created" },
    { schema: "schedule-event/v1", type: "schedule_created" },
    { schema: "decision-event/v1", type: "decision_proposed" },
    { schema: "entity-event/v1", type: "agent_registered" },
    { schema: "future/v1", type: "opaque" },
    { ...heartbeat, schema: "future/v1" },
  ]) {
    append(event);
    assert.equal(read(), revision(), JSON.stringify(event));
    append(heartbeat);
    assert.equal(read(), revision() - 1);
  }
  append(heartbeat, { type: "future" }, kb);
  assert.equal(read(), revision(), "a harmless tail cannot hide an earlier mutation");
});

test("polling still requires a fully projected cut and loses continuity on reset or unobserved writes", () => {
  const { open, append, status, cache, read, revision } = openPollFixture();
  read();
  append(heartbeat);
  assert.equal(read(), 10);
  for (const change of [
    { generation: 2 },
    { queueDepth: 1 },
    { projectionWatermark: 10 },
    { projectionReadable: false },
  ])
    assert.equal(cache(() => status(change), "reader", 100).hit, undefined);

  assert.equal(read(), revision(), "an unreadable cut cannot become a hit again at the same head");
  const stale = cache(status, "other", 100);
  const observed = revision();
  append({ type: "future" });
  stale.store(observed, Infinity, observed);
  assert.equal(cache(status, "other", 100).hit, undefined);
  read();
  append(heartbeat);
  status({ ledgerRevision: 1, projectionWatermark: 1 });
  assert.equal(read(), revision(), "rewinding and returning to the same revision must miss");
  append(heartbeat);
  open();
  assert.equal(read(), revision(), "a new store cannot inherit a previous proof");
  append(heartbeat);
  status({ ledgerRevision: revision() + 2 });
  assert.equal(read(), revision(), "a gap must invalidate");
});
