// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { readCanonicalEventPage } from "../src/queries/canonical-event-page.ts";
import { factBacklog, memoryFactStore } from "./fact-event-service.fixtures.ts";

const maxBytes = 4 * 1024 * 1024;

function reader(...statements: string[]) {
  const backlog = factBacklog(statements.length, "task-page");
  const events = backlog.events.map((event, i) => ({
    ...event,
    payload: { ...event.payload, statement: statements[i]! },
  }));
  const store = memoryFactStore({ ...backlog, events });
  return (afterRevision: number, limit = 200) => readCanonicalEventPage(store, "repo-页", { afterRevision, limit });
}

test("event pages bound UTF-8 JSON bytes and resume after the last delivered revision", () => {
  const text = "页".repeat(500_000);
  const read = reader(text, text, text);
  const first = read(0);
  assert.deepEqual(
    first.events.map((event) => event.workspaceRevision),
    [1, 2],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= maxBytes);
  assert.equal(first.headRevision, 3);
  assert.equal(first.nextAfterRevision, 2);
  assert.equal(first.hasMore, true);
  const last = read(first.nextAfterRevision);
  assert.deepEqual(
    last.events.map((event) => event.workspaceRevision),
    [3],
  );
  assert.equal(last.nextAfterRevision, 3);
  assert.equal(last.hasMore, false);
  assert.equal(read(0, 1).hasMore, true);
  const empty = read(last.nextAfterRevision);
  assert.equal(empty.events.length, 0);
  assert.equal(empty.nextAfterRevision, 3);
  assert.equal(empty.hasMore, false);
});

test("the whole page fits at exactly 4 MiB and splits one byte later, including JSON escaping", () => {
  const escaped = '"\n\\';
  const padding = maxBytes - Buffer.byteLength(JSON.stringify(reader(escaped, "")(0)));
  const exact = reader(escaped, "x".repeat(padding))(0);
  assert.equal(exact.events.length, 2);
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), maxBytes);
  const over = reader(escaped, "x".repeat(padding + 1))(0);
  assert.equal(over.events.length, 1);
  assert.equal(over.nextAfterRevision, 1);
  assert.equal(over.hasMore, true);
});

test("an oversized event travels alone and never blocks the following event", () => {
  const read = reader("x".repeat(maxBytes + 1), "next");
  const first = read(0);
  assert.equal(first.events.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(first.events[0])) > maxBytes);
  assert.equal(first.nextAfterRevision, 1);
  assert.equal(first.hasMore, true);
  const last = read(first.nextAfterRevision);
  assert.deepEqual(
    last.events.map((event) => event.workspaceRevision),
    [2],
  );
  assert.equal(last.hasMore, false);
});
