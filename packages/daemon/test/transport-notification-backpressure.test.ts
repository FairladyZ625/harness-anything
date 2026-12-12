// harness-test-tier: fast
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";

const authContext: DaemonAuthenticationContext = {
  transportKind: "unix-socket",
  unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
};

test("view notifications coalesce to one head behind a blocked socket", async () => {
  let emit!: (method: string, params: Record<string, unknown>) => Promise<void>;
  const chunks: string[] = [],
    callbacks: Array<() => void> = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callbacks.push(callback);
    },
  });
  const connection = serveJsonRpcStream({
    input: new Readable({ read() {} }),
    output,
    authContext,
    transportKind: "unix-socket",
    maxBufferedOutputBytes: 1024,
    createProtocolServer: (_auth, nextEmit) => {
      emit = nextEmit;
      return { handle: async () => undefined, close: () => undefined };
    },
  });
  try {
    for (let revision = 1; revision <= 10000; revision++) {
      await emit("repo.views.changed", {
        headCursor: { repoId: "sample", generation: 2, workspaceRevision: revision, eventSequence: revision },
      });
      assert.ok(output.writableLength <= 1024);
    }
    assert.equal(chunks.length, 1);
    callbacks.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      chunks.map((chunk) => JSON.parse(chunk).params.headCursor.workspaceRevision),
      [1, 10000],
    );
    callbacks.shift()!();
  } finally {
    output.destroy();
    await connection.close();
  }
});

test("ordinary reads interleave by id while writes retain their order", async () => {
  const input = new Readable({ read() {} }),
    ids: number[] = [],
    starts: number[] = [];
  const releaseRead = Promise.withResolvers<void>(),
    releaseWrite = Promise.withResolvers<void>();
  const output = new Writable({
    write(chunk, _encoding, callback) {
      ids.push(JSON.parse(String(chunk)).id);
      callback();
    },
  });
  const connection = serveJsonRpcStream({
    input,
    output,
    authContext,
    transportKind: "unix-socket",
    createProtocolServer: () => ({
      handle: async (request) => {
        assert.ok(!Array.isArray(request));
        const id = Number(request.id);
        starts.push(id);
        if (id === 2) await releaseRead.promise;
        if (id === 4) await releaseWrite.promise;
        return { jsonrpc: "2.0" as const, id, result: { ok: true } };
      },
      close: () => undefined,
    }),
  });
  try {
    input.push(
      ["protocol.hello", "repo.tasks.list", "repo.tasks.wip", "repo.task.create", "repo.task.create"]
        .map((method, index) => JSON.stringify({ jsonrpc: "2.0", method, id: index + 1 }) + "\n")
        .join(""),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(starts, [1, 2, 3, 4]);
    assert.deepEqual(ids, [1, 3]);
    releaseWrite.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ids, [1, 3, 4, 5]);
  } finally {
    releaseWrite.resolve();
    releaseRead.resolve();
    await connection.close();
  }
  assert.deepEqual(ids, [1, 3, 4, 5, 2]);
});

test("a notification waits for drain when the output socket is full", async () => {
  let emit!: (method: string, params: Record<string, unknown>) => Promise<void>;
  let release!: () => void;
  let writes = 0;
  const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        writes += 1;
        release = callback;
      },
    }),
    connection = serveJsonRpcStream({
      input: new Readable({ read() {} }),
      output,
      transportKind: "unix-socket",
      authContext,
      createProtocolServer: (_auth, nextEmit) => {
        emit = nextEmit;
        return { handle: async () => undefined, close: () => undefined };
      },
    });
  try {
    let settled = false;
    const sent = emit("fixture.notification", { value: 1 }).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes, 1);
    assert.equal(settled, false, "backpressure must hold the notification until drain");
    release();
    await sent;
    assert.equal(settled, true);
  } finally {
    connection.close();
  }
});

test("a slow notification consumer receives a bounded resync signal", async () => {
  let emit!: (method: string, params: Record<string, unknown>) => Promise<void>;
  let release!: () => void;
  const chunks: string[] = [];
  const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        release = callback;
      },
    }),
    connection = serveJsonRpcStream({
      input: new Readable({ read() {} }),
      output,
      transportKind: "unix-socket",
      authContext,
      maxBufferedOutputBytes: 512,
      createProtocolServer: (_auth, nextEmit) => {
        emit = nextEmit;
        return { handle: async () => undefined, close: () => undefined };
      },
    });
  try {
    const first = emit("fixture.notification", { value: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    await emit("fixture.notification", { value: "x".repeat(256) });
    assert.ok(output.writableLength <= 512);
    assert.equal(output.writableEnded, true);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(chunks.join(""), /"method":"stream_resync_required"/u);
    const finished = new Promise<void>((resolve) => output.once("finish", resolve));
    release();
    await finished;
    output.destroy();
    await first;
  } finally {
    output.destroy();
    await connection.close();
  }
});

test("a response that exceeds the connection budget closes with a resync frame", async () => {
  const input = new Readable({ read() {} }),
    chunks: string[] = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const connection = serveJsonRpcStream({
    input,
    output,
    authContext,
    transportKind: "unix-socket",
    maxBufferedOutputBytes: 512,
    createProtocolServer: () => ({
      handle: async (request) => {
        assert.ok(!Array.isArray(request));
        return { jsonrpc: "2.0" as const, id: request.id!, result: { value: "x".repeat(400) } };
      },
      close: () => undefined,
    }),
  });
  try {
    input.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "repo.tasks.list" })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(output.writableLength <= 512);
    assert.equal(output.writableEnded, true);
    assert.match(chunks.join(""), /"method":"stream_resync_required"/u);
  } finally {
    output.destroy();
    await connection.close();
  }
});
