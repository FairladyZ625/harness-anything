// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  RESIDENT_CEO_MAX_HEARTBEAT_HISTORY,
  RESIDENT_CEO_MAX_HISTORY,
  type ResidentCeoProfile,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { makeResidentCeoService } from "../src/resident-ceo.ts";

function createTestFixture(initialProfile?: ResidentCeoProfile | null) {
  let profile: ResidentCeoProfile | null = initialProfile ?? null;
  let clockMs = Date.parse("2026-12-01T00:00:00.000Z");
  let nextId = 0;
  const service = makeResidentCeoService({
    profiles: {
      read: async () => profile,
      write: async (next, expectedUpdatedAt) => {
        assert.equal(expectedUpdatedAt, profile?.updatedAt ?? null);
        profile = next;
      },
    },
    runtime: {
      run: async (request) => {
        const idx = nextId;
        return {
          runtimeSessionId: `session-${idx}`,
          awaitResponse: async () => ({
            response: `reply:${request.message}`,
            persistentSessionId: `provider-${idx}`,
          }),
        };
      },
    },
    now: () => {
      clockMs += 1_000;
      return new Date(clockMs).toISOString();
    },
    createId: () => {
      nextId += 1;
      return `id-${nextId}`;
    },
  });
  return {
    service,
    getProfile: () => profile,
  };
}

test("heartbeats > 2 * RESIDENT_CEO_MAX_HISTORY never evict human-chat or peer-request entries", async () => {
  const { service, getProfile } = createTestFixture();
  await service.configure("person_owner", {
    runtimeInstanceId: "instance-one",
    model: "model-one",
    heartbeatIntervalSec: 60,
  });
  await service.start("person_owner");

  await service.wake("person_owner", "human-chat", "First owner question");
  await service.wake("person_owner", "peer-request", "First peer request", "peer_1", undefined, {
    fromPersonId: "person_alice",
    peerSummary: "Peer summary 1",
    requestText: "Peer request body 1",
  });

  const heartbeatCount = RESIDENT_CEO_MAX_HISTORY * 2 + 50;
  for (let i = 0; i < heartbeatCount; i += 1) {
    await service.recordHeartbeatCheck("person_owner", `Inbox checked #${i + 1}`);
  }

  // Default conversation query returns human-chat and peer-request without heartbeat clutter.
  const conversations = await service.listHistoryPage("person_owner");
  assert.equal(conversations.entries.length, 2);
  assert.equal(conversations.entries[0]?.cause, "human-chat");
  assert.equal(conversations.entries[0]?.requestText, "First owner question");
  assert.equal(conversations.entries[1]?.cause, "peer-request");
  assert.equal(conversations.entries[1]?.peerRequestId, "peer_1");

  // Heartbeat stream stays bounded independently.
  const heartbeats = await service.listHistoryPage("person_owner", {
    cause: "heartbeat",
    limit: RESIDENT_CEO_MAX_HISTORY,
  });
  assert.equal(heartbeats.entries.length, RESIDENT_CEO_MAX_HEARTBEAT_HISTORY);
  assert.equal(heartbeats.entries.at(-1)?.detail, `Inbox checked #${heartbeatCount}`);
  assert.equal(getProfile()?.history, undefined);
});

test("cursor pagination traverses 155+ conversation turns without duplicates or missing records", async () => {
  const { service } = createTestFixture();
  await service.configure("person_owner", {
    runtimeInstanceId: "instance-one",
    model: "model-one",
    heartbeatIntervalSec: 0,
  });
  await service.start("person_owner");

  const total = 155;
  for (let i = 1; i <= total; i += 1) {
    if (i % 4 === 0) {
      await service.wake("person_owner", "peer-request", `Peer ${i}`, `peer_${i}`, undefined, {
        fromPersonId: "person_alice",
        peerSummary: `Peer summary ${i}`,
        requestText: `Peer ${i}`,
      });
    } else {
      await service.wake("person_owner", "human-chat", `Chat ${i}`);
    }
  }

  const collectedPages: string[][] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await service.listHistoryPage("person_owner", { limit: 35, ...(cursor ? { cursor } : {}) });
    collectedPages.push(page.entries.map((entry) => entry.requestText ?? ""));
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null);
      break;
    }
    assert.ok(page.nextCursor);
    cursor = page.nextCursor;
  }

  const allRequests = collectedPages.reverse().flat();
  assert.equal(allRequests.length, total);
  assert.equal(new Set(allRequests).size, total);
  assert.equal(allRequests[0], "Chat 1");
  assert.equal(allRequests[total - 1], `Chat ${total}`);

  await assert.rejects(
    service.listHistoryPage("person_owner", { cursor: "malformed-cursor" }),
    (error: unknown) => (error as { code?: string }).code === "invalid_field",
  );
});

test("legacy profile.history entries remain readable and migrate cleanly on next mutation", async () => {
  const legacyProfile: ResidentCeoProfile = {
    schema: "resident-ceo-profile/v1",
    principalPersonId: "person_owner",
    runtimeInstanceId: "instance-one",
    model: "model-one",
    heartbeatIntervalSec: 300,
    persistentSessionId: null,
    status: "running",
    lastWake: null,
    history: [
      {
        wakeId: "legacy-chat-1",
        cause: "human-chat",
        requestedAt: "2026-11-28T00:00:00.000Z",
        completedAt: "2026-11-28T00:00:02.000Z",
        status: "succeeded",
        runtimeSessionId: "legacy-session-1",
        requestText: "Legacy question",
        responseText: "Legacy answer",
        detail: null,
      },
      {
        wakeId: "legacy-hb-1",
        cause: "heartbeat",
        requestedAt: "2026-11-28T00:05:00.000Z",
        completedAt: "2026-11-28T00:05:00.000Z",
        status: "succeeded",
        runtimeSessionId: null,
        requestText: null,
        responseText: null,
        detail: "Legacy heartbeat",
      },
    ],
    updatedAt: "2026-11-28T00:05:00.000Z",
  };
  const { service, getProfile } = createTestFixture(legacyProfile);

  // Read-only queries before any mutation see both legacy conversation & legacy heartbeat.
  const beforeConv = await service.listHistoryPage("person_owner");
  assert.deepEqual(
    beforeConv.entries.map((entry) => entry.wakeId),
    ["legacy-chat-1"],
  );
  const beforeAll = await service.listHistoryPage("person_owner", { cause: "all" });
  assert.deepEqual(
    beforeAll.entries.map((entry) => entry.wakeId),
    ["legacy-chat-1", "legacy-hb-1"],
  );
  assert.equal(await service.latestHeartbeatAt("person_owner"), Date.parse("2026-11-28T00:05:00.000Z"));

  // First mutation migrates legacy entries into split store and strips profile.history.
  await service.wake("person_owner", "human-chat", "New post-migration question");
  assert.equal(getProfile()?.history, undefined);

  const afterConv = await service.listHistoryPage("person_owner");
  assert.deepEqual(
    afterConv.entries.map((entry) => entry.wakeId),
    ["legacy-chat-1", "id-1"],
  );
  const afterHb = await service.listHistoryPage("person_owner", { cause: "heartbeat" });
  assert.deepEqual(
    afterHb.entries.map((entry) => entry.wakeId),
    ["legacy-hb-1"],
  );
});
