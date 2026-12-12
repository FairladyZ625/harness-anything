// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  daemonReconnectDelayMs,
  followDaemonEvents,
  replayDaemonEventGap,
  resumeDaemonEvents,
  type DaemonEventCursor,
  type DaemonEventReadPage,
} from "@harness-anything/daemon/client/sdk";

const cursor = (eventSequence: number, generation = 2): DaemonEventCursor => ({
  repoId: "repo-a",
  generation,
  workspaceRevision: eventSequence,
  eventSequence,
});

test("reconnect retry delay grows exponentially to a bounded five-second cap", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(daemonReconnectDelayMs), [100, 200, 400, 800, 1600, 3200, 5000]);
});

test("resumes a bounded event gap without duplicates and rejects a generation switch", () => {
  const events = Array.from({ length: 50 }, (_, index) => ({ cursor: cursor(index + 51) }));
  const replay = resumeDaemonEvents(cursor(50), {
    cursor: cursor(100),
    snapshotHighWatermark: 100,
    events: [{ cursor: cursor(50) }, ...events],
  });
  assert.equal(replay.kind, "replay");
  if (replay.kind === "replay") {
    assert.equal(replay.events.length, 50);
    assert.equal(replay.cursor.eventSequence, 100);
  }
  assert.deepEqual(
    resumeDaemonEvents(cursor(50), {
      cursor: cursor(100, 3),
      snapshotHighWatermark: 100,
      events,
    }),
    { kind: "resync", reason: "generation_changed" },
  );
});

test("refuses a replay with a missing event or a high watermark the page did not reach", () => {
  assert.deepEqual(
    resumeDaemonEvents(cursor(10), {
      cursor: cursor(12),
      snapshotHighWatermark: 12,
      events: [{ cursor: cursor(12) }],
    }),
    { kind: "resync", reason: "gap_unavailable" },
  );
  assert.deepEqual(
    resumeDaemonEvents(cursor(10), {
      cursor: cursor(12),
      snapshotHighWatermark: 12,
      events: [{ cursor: cursor(11) }],
    }),
    { kind: "resync", reason: "gap_unavailable" },
  );
});

test("paginates a reconnect gap to the first page's pinned high watermark", async () => {
  const events = Array.from({ length: 60 }, (_, index) => ({ workspaceRevision: index + 11 }));
  const delivered: number[] = [];
  let calls = 0;
  const result = await replayDaemonEventGap({
    cursor: cursor(10),
    pageSize: 10,
    readPage: async (afterRevision, limit): Promise<DaemonEventReadPage<(typeof events)[number]>> => {
      calls += 1;
      const pageEvents = events.filter((event) => event.workspaceRevision > afterRevision).slice(0, limit);
      const nextRevision = pageEvents.at(-1)?.workspaceRevision ?? afterRevision;
      return {
        cursor: cursor(nextRevision),
        snapshotHighWatermark: calls === 1 ? 60 : 70,
        events: pageEvents.filter((event) => event.workspaceRevision <= (calls === 1 ? 60 : 70)),
        hasMore: nextRevision < 100,
      };
    },
    onEvent: (event, eventCursor) => {
      delivered.push(event.workspaceRevision);
      assert.equal(eventCursor.eventSequence, event.workspaceRevision);
    },
  });
  assert.equal(result.kind, "replay");
  assert.equal(calls, 5);
  assert.deepEqual(
    delivered,
    Array.from({ length: 50 }, (_, index) => index + 11),
  );
  if (result.kind === "replay") assert.equal(result.cursor.eventSequence, 60);
});

test("reconnects after a failed page and resumes from the last delivered revision", async () => {
  const controller = new AbortController(),
    delivered: number[] = [];
  let connects = 0,
    closes = 0;
  const result = await followDaemonEvents({
    cursor: cursor(0),
    signal: controller.signal,
    connect: async () => {
      connects++;
      return {
        request: async (_method, { payload }) => {
          assert.deepEqual(payload.cursor, cursor(delivered.length));
          if (connects === 1 && delivered.length) throw Object.assign(new Error(), { code: "daemon_closed" });
          const next = delivered.length + 1;
          return {
            ok: true,
            cursor: cursor(next),
            events: [{ workspaceRevision: next }],
            snapshotHighWatermark: 3,
            hasMore: next < 3,
          };
        },
        close: () => {
          closes++;
        },
      };
    },
    onEvent: (event) => {
      delivered.push(event.workspaceRevision);
      if (delivered.length === 3) controller.abort();
    },
  });
  assert.deepEqual(result, { kind: "stopped", cursor: cursor(3) });
  assert.deepEqual(delivered, [1, 2, 3]);
  assert.equal(connects, 2);
  assert.equal(closes, 2);
});
