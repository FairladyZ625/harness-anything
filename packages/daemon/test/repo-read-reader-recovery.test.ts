// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskProjectionReader } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import { executeRepoReadRequest } from "../src/daemon-host/repo-read-worker.ts";
import { REPO_WRITER_PROTOCOL_VERSION, type RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";

type LedgerReader = ReturnType<typeof makeTaskEventReader>;
type ProjectionBehavior =
  | "healthy"
  | "timeout"
  | "exited"
  | "protocol"
  | "closed-message"
  | "born-closed"
  | "close-after"
  | "benign";

interface ProjectionRecord {
  readonly id: number;
  closeCalls: number;
  closed: boolean;
  sessions: number;
}

function poison(code: string): Error {
  return Object.assign(new Error("PostgreSQL task query worker timed out"), { code });
}

function projectionOpener(behavior: ProjectionBehavior): {
  readonly open: () => TaskProjectionReader;
  readonly opened: ProjectionRecord[];
} {
  const opened: ProjectionRecord[] = [];
  const open = (): TaskProjectionReader => {
    const record: ProjectionRecord = {
      id: opened.length + 1,
      closeCalls: 0,
      closed: behavior === "born-closed" && opened.length === 0,
      sessions: 0,
    };
    opened.push(record);
    const queries = {
      readRuntimeSession: (runtimeSessionId: string) => ({ runtimeSessionId, reader: record.id }),
      readDispatchLifecycle: () => ({ reader: record.id, status: "ready" }),
      taskIdForDocumentPath: (logicalPath: string) => `${record.id}:${logicalPath}`,
    };
    return {
      path: `memory:${record.id}`,
      isClosed: () => record.closed,
      close: () => {
        record.closed = true;
        record.closeCalls += 1;
      },
      withSession: (read) => {
        record.sessions += 1;
        if (record.closed) throw new Error("PostgreSQL task query reader is closed");
        if (record.id === 1 && behavior === "timeout") {
          record.closed = true;
          throw poison("pg_query_worker_timeout");
        }
        if (record.id === 1 && behavior === "exited") {
          record.closed = true;
          throw poison("pg_query_worker_exited");
        }
        if (record.id === 1 && behavior === "protocol") {
          record.closed = true;
          throw poison("pg_query_worker_protocol_error");
        }
        if (record.id === 1 && behavior === "closed-message") {
          record.closed = true;
          throw new Error("PostgreSQL task query reader is closed");
        }
        if (record.id === 1 && behavior === "benign" && record.sessions === 1) throw new Error("projection_pending");
        const value = read(queries as never);
        if (record.id === 1 && behavior === "close-after") record.closed = true;
        return value;
      },
    };
  };
  return { open, opened };
}

function runtimeFor(behavior: ProjectionBehavior, openLedgerReader?: () => LedgerReader) {
  const projection = projectionOpener(behavior);
  const runtime = makeRepoReadRuntime({
    repoId: "repo" as never,
    rootDir: "/unused" as never,
    openProjectionReader: projection.open,
    ...(openLedgerReader ? { openLedgerReader } : {}),
  });
  return { ...projection, runtime };
}

interface LedgerRecord {
  readonly id: number;
  closeCalls: number;
  closed: boolean;
  reads: number;
}

function ledgerOpener(behavior: "timeout" | "close-after"): {
  readonly open: () => LedgerReader;
  readonly opened: LedgerRecord[];
} {
  const opened: LedgerRecord[] = [];
  const open = (): LedgerReader => {
    const record: LedgerRecord = { id: opened.length + 1, closeCalls: 0, closed: false, reads: 0 };
    opened.push(record);
    return {
      isClosed: () => record.closed,
      drain: async () => {
        record.closed = true;
        record.closeCalls += 1;
      },
      readBatch: () => {
        record.reads += 1;
        if (record.id === 1 && behavior === "timeout") {
          record.closed = true;
          throw poison("pg_query_worker_timeout");
        }
        if (record.id === 1 && behavior === "close-after") record.closed = true;
        return { events: [], sourceRevision: record.id, done: true };
      },
    } as unknown as LedgerReader;
  };
  return { open, opened };
}

test("a timed-out projection query closes the reader and the next query uses a new one", async () => {
  for (const behavior of ["timeout", "exited", "protocol", "closed-message"] as const) {
    const { runtime, opened } = runtimeFor(behavior);
    try {
      assert.throws(
        () => runtime.taskIdForDocumentPath("docs/a.md"),
        (error: unknown) => {
          assert.equal(error instanceof Error, true);
          return true;
        },
      );
      assert.equal(runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
      assert.equal(opened.length, 2);
      assert.equal(opened[0]!.closeCalls, 1);
      assert.equal(opened[0]!.sessions, 1);
      assert.equal(opened[1]!.sessions, 1);
    } finally {
      await runtime.close();
    }
  }
});

test("readSession and readSettlementSession recover through the same reader guard", async () => {
  const { runtime, opened } = runtimeFor("timeout");
  try {
    assert.throws(
      () => runtime.readSession("session-1"),
      (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
    );
    assert.deepEqual(runtime.readSession("session-1"), { runtimeSessionId: "session-1", reader: 2 });
    await runtime.close();
  } finally {
    await runtime.close();
  }

  const settlement = runtimeFor("timeout");
  try {
    assert.throws(
      () => settlement.runtime.readSettlementSession("session-1"),
      (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
    );
    assert.deepEqual(settlement.runtime.readSettlementSession("session-1"), { reader: 2, status: "ready" });
    assert.equal(settlement.opened[0]!.closeCalls, 1);
    assert.equal(opened[0]!.closeCalls, 1);
  } finally {
    await settlement.runtime.close();
  }
});

test("a reader that is already closed is replaced before the next session", async () => {
  const born = runtimeFor("born-closed");
  try {
    assert.equal(born.opened.length, 1);
    assert.equal(born.runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
    assert.equal(born.opened[0]!.sessions, 0);
    assert.equal(born.opened[0]!.closeCalls, 1);
    assert.equal(born.opened[1]!.sessions, 1);
  } finally {
    await born.runtime.close();
  }

  const after = runtimeFor("close-after");
  try {
    assert.equal(after.runtime.taskIdForDocumentPath("docs/a.md"), "1:docs/a.md");
    assert.equal(after.runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
    assert.equal(after.opened[0]!.closeCalls, 1);
    assert.equal(after.opened.length, 2);
  } finally {
    await after.runtime.close();
  }
});

test("an ordinary projection error keeps the same reader", async () => {
  const { runtime, opened } = runtimeFor("benign");
  try {
    assert.throws(() => runtime.taskIdForDocumentPath("docs/a.md"), /projection_pending/);
    assert.equal(runtime.taskIdForDocumentPath("docs/a.md"), "1:docs/a.md");
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.closeCalls, 0);
    assert.equal(opened[0]!.sessions, 2);
  } finally {
    await runtime.close();
  }
});

test("a poisoned ledger reader is drained and the next event page uses a new store", async () => {
  const ledger = ledgerOpener("timeout");
  const { runtime } = runtimeFor("healthy", ledger.open);
  try {
    assert.throws(
      () => runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }),
      (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
    );
    const page = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
    assert.equal(page.headRevision, 2);
    assert.equal(ledger.opened.length, 2);
    assert.equal(ledger.opened[0]!.closeCalls, 1);
    assert.equal(ledger.opened[0]!.reads, 1);
    assert.equal(ledger.opened[1]!.reads, 1);
  } finally {
    await runtime.close();
  }
});

test("a ledger store that closes after a successful read is replaced before the next page", async () => {
  const ledger = ledgerOpener("close-after");
  const { runtime } = runtimeFor("healthy", ledger.open);
  try {
    const first = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
    const second = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
    assert.equal(first.headRevision, 1);
    assert.equal(second.headRevision, 2);
    assert.equal(ledger.opened[0]!.closeCalls, 1);
    assert.equal(ledger.opened.length, 2);
  } finally {
    await runtime.close();
  }
});

function readRequest(method: string, args: readonly unknown[] = []): RepoWriterRequestV1 {
  return {
    schema: "harness-repo-writer-request/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    requestId: method,
    method: "read",
    payload: {
      readerId: "reader-recovery",
      config: { repoId: "repo" as never, rootDir: "/unused" as never },
      method,
      args,
    },
    writerEpoch: null,
  };
}

test("a poisoned error escaping the worker drops the cached runtime", async () => {
  const closed: number[] = [];
  let builds = 0;
  const createRuntime = () => {
    const id = ++builds;
    return {
      async close() {
        closed.push(id);
      },
      readSession() {
        if (id === 1) throw poison("pg_query_worker_timeout");
        return { reader: id };
      },
    } as unknown as ReturnType<typeof makeRepoReadRuntime>;
  };
  await executeRepoReadRequest(readRequest("close"), createRuntime);
  await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
    code: "pg_query_worker_timeout",
  });
  assert.deepEqual(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
    reader: 2,
  });
  assert.deepEqual(closed, [1]);
  assert.equal(builds, 2);
  await executeRepoReadRequest(readRequest("close"), createRuntime);
  assert.deepEqual(closed, [1, 2]);
});

test("the worker keeps its runtime when the read error is not a poisoned reader", async () => {
  const closed: number[] = [];
  let builds = 0;
  const createRuntime = () => {
    const id = ++builds;
    let calls = 0;
    return {
      async close() {
        closed.push(id);
      },
      readSession() {
        calls += 1;
        if (calls === 1) throw new Error("projection_pending");
        return { reader: id, calls };
      },
    } as unknown as ReturnType<typeof makeRepoReadRuntime>;
  };
  await executeRepoReadRequest(readRequest("close"), createRuntime);
  await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
    message: "projection_pending",
  });
  assert.deepEqual(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
    reader: 1,
    calls: 2,
  });
  assert.equal(builds, 1);
  assert.deepEqual(closed, []);
  await executeRepoReadRequest(readRequest("close"), createRuntime);
  assert.deepEqual(closed, [1]);
});

test("a closed-reader message escaping the worker drops the cached runtime", async () => {
  let builds = 0;
  const createRuntime = () => {
    const id = ++builds;
    return {
      async close() {
        return undefined;
      },
      readSession() {
        if (id === 1) throw new Error("PostgreSQL task query reader is closed");
        return id;
      },
    } as unknown as ReturnType<typeof makeRepoReadRuntime>;
  };
  await executeRepoReadRequest(readRequest("close"), createRuntime);
  await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
    message: "PostgreSQL task query reader is closed",
  });
  assert.equal(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), 2);
  assert.equal(builds, 2);
  await executeRepoReadRequest(readRequest("close"), createRuntime);
});
