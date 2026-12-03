// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RESIDENT_CEO_MAX_HEARTBEAT_HISTORY,
  type ResidentCeoHistoryEntry,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openResidentCeoHistoryStore } from "../src/daemon-host/resident-ceo-history-store.ts";

function entry(input: {
  readonly wakeId: string;
  readonly cause: ResidentCeoHistoryEntry["cause"];
  readonly requestedAt: string;
  readonly status?: ResidentCeoHistoryEntry["status"];
  readonly requestText?: string | null;
  readonly responseText?: string | null;
  readonly detail?: string | null;
}): ResidentCeoHistoryEntry {
  return {
    wakeId: input.wakeId,
    cause: input.cause,
    requestedAt: input.requestedAt,
    completedAt: input.status === "running" ? null : input.requestedAt,
    status: input.status ?? "succeeded",
    runtimeSessionId: input.cause === "heartbeat" ? null : `session-${input.wakeId}`,
    requestText: input.requestText ?? null,
    responseText: input.responseText ?? null,
    detail: input.detail ?? null,
  };
}

test("openResidentCeoHistoryStore splits segmented conversations from bounded heartbeats across restarts", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-history-store-"));
  const rootDir = path.join(parent, "repo");
  try {
    const store = openResidentCeoHistoryStore({ rootDir });
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

    // Insert 230 conversation turns (spanning 3 segments at 100 entries/segment).
    for (let i = 1; i <= 230; i += 1) {
      const wakeId = `conv-${i}`;
      const ts = new Date(baseMs + i * 1_000).toISOString();
      await store.appendOrUpdate(
        "person_owner",
        entry({
          wakeId,
          cause: i % 5 === 0 ? "peer-request" : "human-chat",
          requestedAt: ts,
          status: "running",
          requestText: `Question ${i}`,
        }),
      );
      await store.appendOrUpdate(
        "person_owner",
        entry({
          wakeId,
          cause: i % 5 === 0 ? "peer-request" : "human-chat",
          requestedAt: ts,
          status: "succeeded",
          requestText: `Question ${i}`,
          responseText: `Answer ${i}`,
        }),
      );
    }

    // Write 550 heartbeats after conversations: conversations must remain 100% intact.
    for (let h = 1; h <= 550; h += 1) {
      const ts = new Date(baseMs + (500 + h) * 1_000).toISOString();
      await store.appendOrUpdate(
        "person_owner",
        entry({
          wakeId: `hb-${h}`,
          cause: "heartbeat",
          requestedAt: ts,
          detail: `Inbox checked #${h}`,
        }),
      );
    }

    const convDir = path.join(rootDir, ".harness", "runtime", "resident-ceo", "person_owner", "conversations");
    assert.equal(existsSync(convDir), true);
    assert.equal(readdirSync(convDir).filter((f) => f.endsWith(".jsonl")).length, 3);

    // Reopen fresh store instance and paginate all 230 conversations; insert a new entry mid-pagination
    // to confirm cursor stability (no duplicates, no missed items).
    const reopened = openResidentCeoHistoryStore({ rootDir });
    const page1 = await reopened.queryPage("person_owner", { limit: 50 });
    assert.equal(page1.entries.length, 50);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);
    assert.equal(page1.entries[0]?.wakeId, "conv-181");
    assert.equal(page1.entries[49]?.wakeId, "conv-230");

    await reopened.appendOrUpdate(
      "person_owner",
      entry({
        wakeId: "conv-231",
        cause: "human-chat",
        requestedAt: new Date(baseMs + 2_000_000).toISOString(),
        requestText: "Question 231",
        responseText: "Answer 231",
      }),
    );

    const collectedOlder: string[][] = [];
    let cursor: string | null = page1.nextCursor;
    while (cursor !== null) {
      const next = await reopened.queryPage("person_owner", { limit: 45, cursor });
      collectedOlder.push(next.entries.map((item) => item.wakeId));
      cursor = next.hasMore ? next.nextCursor : null;
    }
    const allIds = [...collectedOlder.reverse().flat(), ...page1.entries.map((item) => item.wakeId)];
    assert.equal(allIds.length, 230);
    assert.equal(new Set(allIds).size, 230);
    assert.equal(allIds[0], "conv-1");
    assert.equal(allIds[229], "conv-230");

    // Heartbeat ring is bounded to RESIDENT_CEO_MAX_HEARTBEAT_HISTORY (100) and keeps the latest entries.
    const hbPage = await reopened.queryPage("person_owner", { cause: "heartbeat", limit: 100 });
    assert.equal(hbPage.entries.length, RESIDENT_CEO_MAX_HEARTBEAT_HISTORY);
    assert.equal(hbPage.hasMore, false);
    assert.equal(hbPage.entries[0]?.wakeId, "hb-451");
    assert.equal(hbPage.entries[99]?.wakeId, "hb-550");

    // Cause "all" merges conversations + heartbeats chronologically.
    const allPage = await reopened.queryPage("person_owner", { cause: "all", limit: 10 });
    assert.equal(allPage.entries.at(-1)?.wakeId, "conv-231");
    assert.equal(
      allPage.entries.some((item) => item.cause === "heartbeat"),
      true,
    );
  } finally {
    removeTempRepository(parent);
  }
});

test("openResidentCeoHistoryStore handles idempotent legacy import and mid-pagination migration cursor", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-legacy-migrate-"));
  const rootDir = path.join(parent, "repo");
  try {
    const store = openResidentCeoHistoryStore({ rootDir });
    const legacy: ResidentCeoHistoryEntry[] = [
      entry({
        wakeId: "leg-1",
        cause: "human-chat",
        requestedAt: "2026-11-28T00:00:00.000Z",
        requestText: "Q1",
        responseText: "A1",
      }),
      entry({
        wakeId: "leg-2",
        cause: "peer-request",
        requestedAt: "2026-11-28T00:01:00.000Z",
        requestText: "Q2",
        responseText: "A2",
      }),
      entry({
        wakeId: "leg-3",
        cause: "human-chat",
        requestedAt: "2026-11-28T00:02:00.000Z",
        requestText: "Q3",
        responseText: "A3",
      }),
    ];

    // Page 1 read before migration emits cursor referencing leg-2 with negative synthetic seq.
    const p1 = await store.queryPage("person_owner", { limit: 2, legacyEntries: legacy });
    assert.deepEqual(
      p1.entries.map((item) => item.wakeId),
      ["leg-2", "leg-3"],
    );
    assert.equal(p1.hasMore, true);
    assert.ok(p1.nextCursor);

    // Import legacy entries into disk store idempotently (calling twice must not duplicate).
    await store.importLegacyEntries?.("person_owner", legacy);
    await store.importLegacyEntries?.("person_owner", legacy);

    // Resolving the pre-migration cursor still yields leg-1 cleanly without duplicates.
    const p2 = await store.queryPage("person_owner", { limit: 2, cursor: p1.nextCursor });
    assert.deepEqual(
      p2.entries.map((item) => item.wakeId),
      ["leg-1"],
    );
    assert.equal(p2.hasMore, false);
    assert.equal(p2.nextCursor, null);
  } finally {
    removeTempRepository(parent);
  }
});
