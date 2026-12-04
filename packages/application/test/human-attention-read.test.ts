// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { CanonicalEventV1 } from "@harness-anything/kernel";
import { readHumanAttention } from "../src/queries/human-attention-read.ts";

const NOW = "2026-12-04T12:00:00.000Z";
let eventSequence = 0;

function event(input: {
  readonly type: string;
  readonly occurredAt: string;
  readonly personId?: string;
  readonly executor?: { readonly kind: "agent"; readonly id: string } | null;
  readonly schema?: string;
  readonly payload?: Record<string, unknown>;
  readonly relationId?: string;
}): CanonicalEventV1 {
  return {
    schema: input.schema ?? "task-event/v1",
    eventId: `event-${++eventSequence}`,
    workspaceRevision: eventSequence,
    opId: `op-${eventSequence}`,
    type: input.type,
    actor: { principal: { personId: input.personId ?? "alice" }, executor: input.executor ?? null },
    source: "local",
    occurredAt: input.occurredAt,
    ...(input.relationId ? { relationId: input.relationId } : {}),
    payload: input.payload ?? {},
  } as CanonicalEventV1;
}

test("human attention returns an empty backlog for a requested person with no events", () => {
  const result = readHumanAttention({ events: [], pending: [], now: NOW, personId: "alice" });

  assert.deepEqual(result.people, [
    {
      personId: "alice",
      backlog: { awaits: 0, peerRequest: 0, adjudicationReview: 0, inbox: 0 },
      windows: [
        {
          days: 7,
          interventions: 0,
          interventionsPerDay: 0,
          interventionsPerWeek: 0,
          responseWaitMs: { median: null, p90: null, samples: 0 },
          responseIntervalMs: { median: null, p90: null, samples: 0 },
          approvalIntervalMs: { median: null, p90: null, samples: 0 },
        },
        {
          days: 30,
          interventions: 0,
          interventionsPerDay: 0,
          interventionsPerWeek: 0,
          responseWaitMs: { median: null, p90: null, samples: 0 },
          responseIntervalMs: { median: null, p90: null, samples: 0 },
          approvalIntervalMs: { median: null, p90: null, samples: 0 },
        },
      ],
    },
  ]);
  assert.deepEqual(
    readHumanAttention({ events: [], pending: [], now: NOW, personIds: ["bob", "alice"] }).people.map(
      ({ personId }) => personId,
    ),
    ["alice", "bob"],
  );
});

test("human attention isolates principals, filters windows, and ignores agent and invalid timestamps", () => {
  const events = [
    event({ type: "task_updated", occurredAt: "2026-12-04T10:00:00.000Z", personId: "alice" }),
    event({ type: "decision_accepted", occurredAt: "2026-12-04T11:00:00.000Z", personId: "alice" }),
    event({ type: "decision_accepted", occurredAt: "2026-12-04T11:30:00.000Z", personId: "alice" }),
    event({ type: "task_updated", occurredAt: "2026-12-04T11:30:00.000Z", personId: "bob" }),
    event({
      type: "task_updated",
      occurredAt: "2026-12-04T11:45:00.000Z",
      personId: "alice",
      executor: { kind: "agent", id: "agent-1" },
    }),
    event({ type: "task_updated", occurredAt: "invalid", personId: "alice" }),
    event({ type: "task_updated", occurredAt: "2026-11-01T10:00:00.000Z", personId: "alice" }),
  ];
  const result = readHumanAttention({
    events,
    pending: [
      { personId: "alice", bucket: "awaits" },
      { personId: "bob", bucket: "peerRequest" },
    ],
    now: NOW,
  });

  assert.deepEqual(
    result.people.map(({ personId }) => personId),
    ["alice", "bob"],
  );
  assert.deepEqual(result.people[0]?.backlog, { awaits: 1, peerRequest: 0, adjudicationReview: 0, inbox: 0 });
  assert.deepEqual(result.people[0]?.windows[0], {
    days: 7,
    interventions: 3,
    interventionsPerDay: 3 / 7,
    interventionsPerWeek: 3,
    responseWaitMs: { median: null, p90: null, samples: 0 },
    responseIntervalMs: { median: 2_700_000, p90: 3_600_000, samples: 2 },
    approvalIntervalMs: { median: 1_800_000, p90: 1_800_000, samples: 1 },
  });
  assert.equal(result.people[0]?.windows[1]?.interventions, 3);
  assert.equal(result.people[1]?.windows[0]?.interventions, 1);
});

test("human attention measures waits from awaits and PeerRequest open to human response", () => {
  const events = [
    event({
      schema: "relation-event/v1",
      type: "relation_created",
      occurredAt: "2026-12-04T08:00:00.000Z",
      personId: "alice",
      relationId: "relation-1",
      payload: { relation: { type: "awaits", target: "person/alice" } },
    }),
    event({
      schema: "peer-request-event/v1",
      type: "peer_request_opened",
      occurredAt: "2026-12-04T09:00:00.000Z",
      personId: "bob",
      payload: { request: { requestId: "request-1", to: { personId: "alice" } } },
    }),
    event({
      schema: "relation-event/v1",
      type: "relation_retired",
      occurredAt: "2026-12-04T09:00:00.000Z",
      personId: "alice",
      relationId: "relation-1",
    }),
    event({
      schema: "peer-request-event/v1",
      type: "peer_request_answered",
      occurredAt: "2026-12-04T11:00:00.000Z",
      personId: "alice",
      payload: { requestId: "request-1" },
    }),
  ];
  const result = readHumanAttention({ events, pending: [], now: NOW, personId: "alice", windowDays: [7] });

  assert.deepEqual(result.people[0]?.windows[0]?.responseWaitMs, {
    median: 5_400_000,
    p90: 7_200_000,
    samples: 2,
  });
});
