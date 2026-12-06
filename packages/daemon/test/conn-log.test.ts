// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  daemonConnLogFileStem,
  DAEMON_CONN_LOG_SCHEMA,
  openDaemonConnLog,
  type DaemonTrafficLogEntry,
} from "../src/daemon-host/conn-log.ts";
import { resultErrorDetail } from "../src/daemon-host/protocol/json-rpc-dispatch-support.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "harness-conn-log-"));
  t.after(() => removeTempRepository(root));
  return root;
}
function recordsOf(userRoot: string, daemonId = "test-daemon"): Record<string, unknown>[] {
  const dir = path.join(userRoot, "logs"),
    stem = daemonConnLogFileStem(daemonId),
    // Chain rotation keeps the base file newest; older content shifts to higher generations.
    generation = (name: string) => Number(/\.jsonl\.(\d+)$/u.exec(name)?.[1] ?? -1);
  return readdirSync(dir)
    .filter((name) => name.startsWith(stem) && /\.jsonl(?:\.\d+)?$/u.test(name))
    .sort((left, right) => generation(right) - generation(left))
    .flatMap((name) =>
      readFileSync(path.join(dir, name), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}
const at = (iso: string) => () => new Date(iso);

test("request failure detail records the structured diagnostic instead of prose fallback", () => {
  assert.equal(
    resultErrorDetail({
      ok: false,
      error: { code: "invalid_result" },
      diagnostic: {
        kind: "validation",
        entity: "request",
        field: "payload",
        actual: "invalid",
        expectation: "valid",
      },
    }),
    '{"kind":"validation","entity":"request","field":"payload","actual":"invalid","expectation":"valid"}',
  );
  assert.equal(resultErrorDetail({ ok: true }), null);
});

test("request failure detail records native SQLite result details", () => {
  assert.equal(
    resultErrorDetail({
      ok: false,
      error: { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" },
    }),
    '{"errcode":5,"errstr":"database is locked"}',
  );
});

test("request failure detail carries the daemon's rejection message over the code-only placeholder", () => {
  const message = "CI receipt cannot support completion: evidence executionId is not the current execution.";
  assert.equal(
    resultErrorDetail({
      ok: false,
      code: "invalid_proof",
      error: { code: "invalid_proof" },
      diagnostic: { kind: "failure", code: "invalid_proof" },
      rejectionExplanation: message,
    }),
    message,
  );
  // A structured diagnostic that says more than the code still wins when no message exists.
  assert.equal(
    resultErrorDetail({
      ok: false,
      error: { code: "invalid_result" },
      diagnostic: { kind: "invalid-enum", field: "status", actual: "unknown", allowedValues: ["ready"] },
    }),
    '{"kind":"invalid-enum","field":"status","actual":"unknown","allowedValues":["ready"]}',
  );
});

test("conn log records open/request/close with monotonic ids, active counts, and per-connection request totals", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "test-daemon", now: at("2026-08-20T13:00:00Z") });
  const first = log.connectionOpened("uuid-1", "unix-socket"),
    second = log.connectionOpened("uuid-2", "unix-socket");
  assert.equal(first, "c-1");
  assert.equal(second, "c-2");
  log.request({
    conn: first,
    transport: "unix-socket",
    method: "protocol.hello",
    command: "protocol-hello",
    actor: "runtime-session:runtime_actor_check",
    wait: true,
    frameReceivedAt: Date.parse("2026-08-20T13:00:00.990Z"),
    handlerStartedAt: Date.parse("2026-08-20T13:00:01Z"),
    repliedAt: Date.parse("2026-08-20T13:00:01.003Z"),
    startedAt: Date.parse("2026-08-20T13:00:01Z"),
    dispatchDelayMs: 10,
    serviceMs: 3,
    durationMs: 3,
    ok: true,
    code: null,
    detail: null,
  });
  log.request({
    conn: first,
    transport: "unix-socket",
    method: "daemon.status",
    startedAt: Date.parse("2026-08-20T13:00:02Z"),
    durationMs: 11,
    ok: true,
    code: null,
    detail: null,
  });
  log.connectionClosed("uuid-1");
  log.request({
    conn: second,
    transport: "unix-socket",
    method: "repo.task.run",
    startedAt: Date.parse("2026-08-20T13:00:04Z"),
    durationMs: 40,
    ok: false,
    code: "repo_warming",
    detail: 'entity="task-1" field=status must be ready; actual="warming"',
  });
  log.connectionClosed("uuid-2");
  await log.settle();
  const records = recordsOf(userRoot);
  assert.deepEqual(
    records.map((record) => record.event),
    ["conn_open", "conn_open", "request", "request", "conn_close", "request", "conn_close"],
  );
  assert.equal(records[0].conn, "c-1");
  assert.equal(records[0].active, 1);
  assert.equal(records[1].conn, "c-2");
  assert.equal(records[1].active, 2);
  const hello = records[2] as {
    at: string;
    atEnd: string;
    frameReceivedAt: string;
    handlerStartedAt: string;
    repliedAt: string;
    dispatchDelayMs: number;
    serviceMs: number;
    durationMs: number;
    method: string;
    ok: boolean;
  };
  assert.equal(hello.method, "protocol.hello");
  assert.equal(hello.at, "2026-08-20T13:00:01.000Z");
  assert.equal(hello.frameReceivedAt, "2026-08-20T13:00:00.990Z");
  assert.equal(hello.handlerStartedAt, hello.at);
  assert.equal(hello.repliedAt, "2026-08-20T13:00:01.003Z");
  assert.equal(hello.atEnd, hello.repliedAt);
  assert.equal(hello.dispatchDelayMs, 10);
  assert.equal(hello.serviceMs, 3);
  assert.equal(hello.command, "protocol-hello");
  assert.equal(hello.wait, true);
  assert.equal(hello.durationMs, 3);
  assert.equal(hello.ok, true);
  assert.equal((hello as { actor?: string | null }).actor, "runtime-session:runtime_actor_check");
  assert.equal((records[3] as { actor?: string | null }).actor, null, "undeclared requests record null actor");
  const close = records[4] as { conn: string; active: number; durationMs: number; requests: number };
  assert.equal(close.conn, "c-1");
  assert.equal(close.active, 1);
  assert.equal(close.requests, 2);
  assert.equal(close.durationMs, 0);
  const rejected = records[5] as { ok: boolean; code: string | null; detail: string };
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "repo_warming");
  assert.match(rejected.detail, /task-1.*field=status/u);
  const lastClose = records[6] as { conn: string; active: number };
  assert.equal(lastClose.conn, "c-2");
  assert.equal(lastClose.active, 0);
  for (const record of records) {
    assert.equal(record.schema, DAEMON_CONN_LOG_SCHEMA.id);
    assert.equal(record.daemonId, "test-daemon");
    assert.equal(typeof record.pid, "number");
    assert.equal(typeof record.at, "string");
  }
  removeTempRepository(userRoot);
});

test("conn log preserves protocol hello frames and aggregates repeated lifecycle enables and reads", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({
      userRoot,
      daemonId: "summary",
      now: at("2026-08-20T13:00:00Z"),
      summaryWindowMs: 100,
      slowRequestMs: 10,
    });
  const request = (method: string, startedAt: number, command = method): void =>
    log.request({
      conn: "c-1",
      transport: "unix-socket",
      method,
      command,
      startedAt,
      durationMs: 2,
      ok: true,
      code: null,
      detail: null,
    });
  request("protocol.hello", 0, "protocol-hello");
  request("protocol.hello", 20, "protocol-hello");
  request("protocol.dispatchLifecycle.enable", 25);
  request("protocol.dispatchLifecycle.enable", 27);
  request("repo.task.read", 30, "task-show");
  request("repo.task.read", 40, "task-show");
  request("repo.task.read", 50, "task-show");
  await log.settle();

  const records = recordsOf(userRoot, "summary");
  assert.deepEqual(
    records.map((record) => record.event),
    ["request", "request", "request", "request", "request_summary", "request_summary"],
  );
  const summaries = records.filter((record) => record.event === "request_summary");
  assert.deepEqual(
    summaries.map((record) => ({
      method: record.method,
      count: record.count,
      maxDurationMs: record.maxDurationMs,
    })),
    [
      { method: "protocol.dispatchLifecycle.enable", count: 1, maxDurationMs: 2 },
      { method: "repo.task.read", count: 2, maxDurationMs: 2 },
    ],
  );
  assert.equal(
    records.filter((record) => record.event === "request" && record.method === "protocol.hello").length,
    2,
  );
});

test("conn log never aggregates writes, failures, or slow routine probes", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({
      userRoot,
      daemonId: "passthrough",
      summaryWindowMs: 100,
      slowRequestMs: 10,
      now: at("2026-08-20T13:00:00Z"),
    });
  const request = (entry: Partial<DaemonTrafficLogEntry>): void =>
    log.request({
      conn: "c-1",
      transport: "unix-socket",
      method: "repo.task.run",
      command: "task-run",
      startedAt: 0,
      durationMs: 2,
      ok: true,
      code: null,
      detail: null,
      ...entry,
    });
  request({ startedAt: 0 });
  request({ startedAt: 1 });
  request({ method: "repo.task.read", command: "task-show", startedAt: 2, durationMs: 11 });
  request({ method: "repo.task.read", command: "task-show", startedAt: 3, durationMs: 12 });
  request({
    method: "repo.task.read",
    command: "task-show",
    startedAt: 4,
    ok: false,
    code: "repo_warming",
    detail: "warming",
  });
  await log.settle();

  const records = recordsOf(userRoot, "passthrough").filter((record) => record.event === "request");
  assert.equal(records.length, 5);
  assert.deepEqual(
    records.map((record) => [record.method, record.ok, record.durationMs]),
    [
      ["repo.task.run", true, 2],
      ["repo.task.run", true, 2],
      ["repo.task.read", true, 11],
      ["repo.task.read", true, 12],
      ["repo.task.read", false, 2],
    ],
  );
  assert.equal(
    records.some((record) => record.event === "request_summary"),
    false,
  );
});

test("conn close remains a complete boundary while routine request summaries are pending", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "disconnect", now: at("2026-08-20T13:00:00Z") });
  const conn = log.connectionOpened("socket", "unix-socket");
  for (const startedAt of [0, 1, 2])
    log.request({
      conn,
      transport: "unix-socket",
      method: "protocol.dispatchLifecycle.enable",
      startedAt,
      durationMs: 1,
      ok: true,
      code: null,
      detail: null,
    });
  log.connectionClosed("socket");
  await log.settle();

  const records = recordsOf(userRoot, "disconnect");
  assert.equal(records.filter((record) => record.event === "conn_close").length, 1);
  assert.equal(records.find((record) => record.event === "conn_close")?.active, 0);
  assert.equal(records.find((record) => record.event === "request_summary")?.count, 2);
});

test("conn log rolls over at a UTC day boundary and keeps both day files", async (t) => {
  const userRoot = tempRoot(t);
  let iso = "2026-08-20T23:59:58Z";
  let log = openDaemonConnLog({ userRoot, daemonId: "day", now: () => new Date(iso) });
  log.connectionOpened("a", "unix-socket");
  await log.settle();
  iso = "2026-08-21T00:00:01Z";
  log = openDaemonConnLog({ userRoot, daemonId: "day", now: () => new Date(iso) });
  log.connectionOpened("b", "unix-socket");
  await log.settle();
  const names = readdirSync(path.join(userRoot, "logs")).sort();
  assert.deepEqual(names, ["daemon-day-conn-20260820.jsonl", "daemon-day-conn-20260821.jsonl"]);
  removeTempRepository(userRoot);
});

test("conn log prunes day files beyond the kept-days horizon", async (t) => {
  const userRoot = tempRoot(t),
    dir = path.join(userRoot, "logs");
  mkdirSync(dir, { recursive: true });
  for (let day = 1; day <= 12; day += 1)
    writeFileSync(path.join(dir, `daemon-prune-conn-202608${String(day).padStart(2, "0")}.jsonl`), "\n", "utf8");
  const log = openDaemonConnLog({ userRoot, daemonId: "prune", keptDays: 7, now: at("2026-08-13T10:00:00Z") });
  log.connectionOpened("a", "unix-socket");
  await log.settle();
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, [
    "daemon-prune-conn-20260806.jsonl",
    "daemon-prune-conn-20260807.jsonl",
    "daemon-prune-conn-20260808.jsonl",
    "daemon-prune-conn-20260809.jsonl",
    "daemon-prune-conn-20260810.jsonl",
    "daemon-prune-conn-20260811.jsonl",
    "daemon-prune-conn-20260812.jsonl",
    "daemon-prune-conn-20260813.jsonl",
  ]);
  removeTempRepository(userRoot);
});

test("conn log rotates the day file by size into generation suffixes", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "size", maxBytes: 220, now: at("2026-08-20T10:00:00Z") });
  log.connectionOpened("a", "unix-socket");
  log.connectionOpened("b", "unix-socket");
  log.connectionOpened("c", "unix-socket");
  await log.settle();
  const names = readdirSync(path.join(userRoot, "logs")).sort();
  // One generation per overflow: three ~170-byte opens against a 220-byte cap roll twice.
  assert.deepEqual(names, [
    "daemon-size-conn-20260820.jsonl",
    "daemon-size-conn-20260820.jsonl.1",
    "daemon-size-conn-20260820.jsonl.2",
  ]);
  removeTempRepository(userRoot);
});

test("conn log size rotation never deletes same-day generations: a busy day keeps every line", async (t) => {
  const userRoot = tempRoot(t),
    // One conn_open line is ~170 bytes at this timestamp; 300 bytes holds one line per generation.
    log = openDaemonConnLog({ userRoot, daemonId: "lossless", maxBytes: 300, now: at("2026-08-20T10:00:00Z") });
  const total = 9;
  for (let index = 0; index < total; index += 1) log.connectionOpened(`conn-${index}`, "unix-socket");
  await log.settle();
  const records = recordsOf(userRoot, "lossless"),
    opened = records.filter((record) => record.event === "conn_open");
  // The within-day loss this test pins: research 3 measured 10-16 losing a full day segment to
  // generation deletion (canonical 23,959 requests vs 22,131 retained cross-repo).
  assert.equal(opened.length, total);
  for (let index = 0; index < total; index += 1) assert.equal(opened[index]?.conn, `c-${index + 1}`);
  removeTempRepository(userRoot);
});

test("a failing conn log reports once and never throws into the request path", async (t) => {
  const userRoot = tempRoot(t),
    blocker = path.join(userRoot, "logs");
  writeFileSync(blocker, "not a directory", "utf8");
  const failures: unknown[] = [];
  const log = openDaemonConnLog({
    userRoot,
    daemonId: "fail",
    now: at("2026-08-20T10:00:00Z"),
    onFailure: (error) => failures.push(error),
  });
  log.connectionOpened("a", "unix-socket");
  log.request({
    conn: "c-1",
    transport: "unix-socket",
    method: "protocol.hello",
    startedAt: 0,
    durationMs: 1,
    ok: true,
    code: null,
    detail: null,
  });
  await log.settle();
  log.connectionOpened("b", "unix-socket");
  await log.settle();
  assert.equal(failures.length, 1);
  removeTempRepository(userRoot);
});

test("conn log drops traffic arriving after settlement without reopening its file", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "late" });
  await log.settle();
  log.connectionOpened("late-connection", "unix-socket");
  log.request({
    conn: "c-1",
    transport: "unix-socket",
    method: "protocol.hello",
    startedAt: 0,
    durationMs: 1,
    ok: true,
    code: null,
    detail: null,
  });
  await log.settle();
  assert.equal(readdirSync(userRoot, { withFileTypes: true }).length, 0);
});

test("a close for a connection this sink never saw is ignored instead of corrupting the active count", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "ghost", now: at("2026-08-20T10:00:00Z") });
  log.connectionOpened("a", "unix-socket");
  log.connectionClosed("never-opened");
  log.connectionClosed("a");
  await log.settle();
  const records = recordsOf(userRoot, "ghost");
  assert.deepEqual(
    records.map((record) => record.event),
    ["conn_open", "conn_close"],
  );
  assert.equal((records.at(-1) as { active: number }).active, 0);
  removeTempRepository(userRoot);
});

test("a request record carries OpenTelemetry span fields, stage windows, bytes and source node", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "test-daemon", now: at("2026-11-04T01:00:02Z") });
  const conn = log.connectionOpened("uuid-trace", "fleet-tls");
  log.request({
    conn,
    transport: "fleet-tls",
    method: "repo.task.run",
    repoId: "repo-a",
    command: "task-run",
    actor: "node:node-7",
    nodeId: "node-7",
    frameReceivedAt: Date.parse("2026-11-04T01:00:00.000Z"),
    handlerStartedAt: Date.parse("2026-11-04T01:00:00.250Z"),
    repliedAt: Date.parse("2026-11-04T01:00:01.000Z"),
    startedAt: Date.parse("2026-11-04T01:00:00.250Z"),
    eventLoopStallMs: 250,
    requestBytes: 1_234,
    replyBytes: 5_678,
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    phases: [
      { name: "authentication", startedAtMs: 1_000, endedAtMs: 1_010 },
      { name: "write-queue", startedAtMs: 1_010, endedAtMs: 1_300 },
      { name: "write-execution", startedAtMs: 1_300, endedAtMs: 1_900 },
    ],
    durationMs: 750,
    ok: false,
    code: "timeout",
    detail: "too slow",
  });
  await log.settle();
  const record = recordsOf(userRoot).find((value) => value.event === "request")!;
  assert.equal(record.dispatchDelayMs, 250);
  assert.equal(record.eventLoopStallMs, 250);
  assert.equal(record.requestBytes, 1_234);
  assert.equal(record.replyBytes, 5_678);
  assert.equal(record.nodeId, "node-7");
  assert.equal(record.traceId, "a".repeat(32));
  assert.equal(record.spanId, "b".repeat(16));
  assert.deepEqual(record.phases, [
    { name: "authentication", startedAtMs: 1_000, endedAtMs: 1_010 },
    { name: "write-queue", startedAtMs: 1_010, endedAtMs: 1_300 },
    { name: "write-execution", startedAtMs: 1_300, endedAtMs: 1_900 },
  ]);
  const otel = record.otel as Record<string, unknown>;
  assert.equal(otel.traceId, "a".repeat(32));
  assert.equal(otel.spanId, "b".repeat(16));
  assert.equal(otel.kind, "SERVER");
  assert.equal(otel.name, "repo.task.run");
  assert.deepEqual(otel.status, { code: 2 });
  assert.equal(otel.startTimeUnixNano, String(BigInt(Date.parse("2026-11-04T01:00:00.250Z")) * 1_000_000n));
  assert.equal(otel.endTimeUnixNano, String(BigInt(Date.parse("2026-11-04T01:00:01.000Z")) * 1_000_000n));
  assert.ok(Array.isArray(otel.attributes));
});

test("a Fleet transport record persists through the same conn-log sink", async (t) => {
  const userRoot = tempRoot(t),
    log = openDaemonConnLog({ userRoot, daemonId: "test-daemon", now: at("2026-11-04T01:00:03Z") });
  log.request({
    conn: "fleet:node-7",
    transport: "fleet-tls",
    method: "repo.task.dispatches",
    repoId: "repo-a",
    actor: "node:node-7",
    nodeId: "node-7",
    traceId: "c".repeat(32),
    spanId: "d".repeat(16),
    requestBytes: 300,
    replyBytes: 900,
    frameReceivedAt: Date.parse("2026-11-04T01:00:02.000Z"),
    handlerStartedAt: Date.parse("2026-11-04T01:00:02.001Z"),
    repliedAt: Date.parse("2026-11-04T01:00:02.010Z"),
    startedAt: Date.parse("2026-11-04T01:00:02.001Z"),
    durationMs: 9,
    ok: true,
    code: null,
    detail: null,
  });
  await log.settle();
  const record = recordsOf(userRoot).find((value) => value.event === "request")!;
  assert.equal(record.transport, "fleet-tls");
  assert.equal(record.nodeId, "node-7");
  assert.equal(record.requestBytes, 300);
  assert.equal(record.replyBytes, 900);
  assert.equal(record.traceId, "c".repeat(32));
});
