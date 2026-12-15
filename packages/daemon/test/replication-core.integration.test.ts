// harness-test-tier: integration
// harness-test-file-timeout: 360000
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import test, { describe } from "node:test";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  createReplicationRetention,
  makeTaskProjection,
  makeTaskProjectionReader,
  openReplicaProjection,
  openReplicaStore,
  openReplicationSlots,
  openSqliteEventStore,
  replicationCommitChunks,
  startBaseBackup,
} from "@harness-anything/storage";
import * as tar from "tar";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { eventAt, initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { openWalReceiverGeneration, runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { runWalSender } from "../src/daemon-host/fleet/walsender.ts";
import { openReplicationCommitFile } from "../src/fleet-sync/fleet/commit-file.ts";
import {
  parseReplicationCommit,
  parseReplicationFrame,
  REPLICATION_FRAME_BYTES,
  ReplicationDecoder,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { createReplicaGenerationCases, createReplicationStreamCases } from "./replication-core.cases.ts";

// --- Original host: replication-core.integration.test.ts ---
describe("replication-core", () => {
  test("real backup worker installs a generation readable by the common projection reader", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-basebackup-core-"));
    t.after(() => removeTempRepository(root));
    initRepo(root);
    activateEmptyCanonicalGeneration({ repoId: "backup-core", rootInput: root });
    const ledger = openSqliteEventStore({ repoId: "backup-core", rootInput: root });
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: {
        readHead: () => null,
        readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
        readContentBlob: () => null,
      },
    });
    try {
      projection.catchUp();
      ledger.claimWriter({ repoId: "backup-core", holder: "primary", epoch: 1 });
      const initial = ledger.replicationPosition();
      const transfer = await startBaseBackup({
        ledgerPath: ledger.databasePath,
        projectionPath: projection.path,
        directory: path.join(root, "transfer"),
      });
      ledger.appendCommand({
        fence: { repoId: "backup-core", holder: "primary", epoch: 1 },
        events: [],
        rejectionCode: "test",
        intent: { opId: "later", intentDigest: `sha256:${"a".repeat(64)}`, summary: "after pinned" },
      });
      const archive = await transfer.complete;
      assert.deepEqual(archive.metadata.position, initial);
      const replicaRoot = path.join(root, "replica");
      const installed = await installReplicaGeneration({
        root: replicaRoot,
        archive: archive.file,
        metadata: archive.metadata,
        sha256: archive.sha256,
        size: archive.size,
        quotaBytes: 16 * 1024 * 1024,
      });
      assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
      await assert.rejects(
        installReplicaGeneration({
          root: replicaRoot,
          archive: archive.file,
          metadata: archive.metadata,
          sha256: archive.sha256,
          size: archive.size,
          quotaBytes: 1,
        }),
        /disk quota/u,
      );
      assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
      assert.deepEqual(readdirSync(path.join(replicaRoot, "generations")), [installed.id]);
      writeFileSync(path.join(root, "unexpected"), "not a backup member");
      symlinkSync("unexpected", path.join(root, "backup.json"));
      for (const [member, message] of [
        ["unexpected", /unexpected base backup archive member/u],
        ["backup.json", /invalid base backup archive member/u],
      ] as const) {
        const file = path.join(root, "invalid.tar.gz");
        await tar.create({ file, cwd: root, gzip: true }, [member]);
        const bytes = readFileSync(file);
        await assert.rejects(
          installReplicaGeneration({
            root: replicaRoot,
            archive: file,
            metadata: archive.metadata,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
            quotaBytes: 16 * 1024 * 1024,
          }),
          message,
        );
        assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
        assert.deepEqual(readdirSync(path.join(replicaRoot, "generations")), [installed.id]);
      }
      const receiving = openWalReceiverGeneration(installed);
      try {
        ledger.appendCommand({
          fence: { repoId: "backup-core", holder: "primary", epoch: 1 },
          events: [eventAt(1)],
          intent: { opId: "task-created", intentDigest: `sha256:${"b".repeat(64)}`, summary: "task after backup" },
        });
        for (const commit of ledger.replicationCommits(initial, 10).commits) receiving.apply(commit, []);
        await receiving.project();
        assert.deepEqual(receiving.position(), ledger.replicationPosition());
      } finally {
        await receiving.close();
      }
      // A replica generation directory has no harness.yaml of its own, so its layout would resolve to
      // whatever repository contains the view. Production fleet readers therefore always name the
      // installed generation's projection explicitly; do the same here.
      const reader = makeTaskProjectionReader({
        rootDir: installed.rootDir,
        projectionPath: installed.projectionPath,
      });
      try {
        assert.equal(
          reader.withSession((queries) => queries.readCut().watermark),
          1,
        );
      } finally {
        reader.close();
      }
      await assert.rejects(
        installReplicaGeneration({
          root: replicaRoot,
          archive: archive.file,
          metadata: archive.metadata,
          sha256: "0".repeat(64),
          size: archive.size,
          quotaBytes: 16 * 1024 * 1024,
        }),
        /corrupt/u,
      );
      assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
    } finally {
      projection.close();
      ledger.close();
    }
  });

  test("slots persist ACKs and fence an older connection", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-slot-core-"));
    t.after(() => removeTempRepository(root));
    const file = path.join(root, "slots.sqlite"),
      key = { repoId: "repo", nodeId: "node" };
    let slots = openReplicationSlots(file);
    try {
      const old = slots.claim(key, "history"),
        sent = { history: "history", sequence: 5, revision: 3 };
      slots.acknowledge(old, { durable: sent, applied: sent }, sent);
      const next = slots.claim(key, "history");
      assert.equal(slots.current(old), false);
      assert.throws(() => slots.acknowledge(old, { durable: sent, applied: sent }, sent), /fenced/u);
      assert.throws(
        () => slots.acknowledge(next, { durable: { ...sent, sequence: 6 }, applied: sent }, sent),
        /exceeds/u,
      );
      slots.close();
      slots = openReplicationSlots(file);
      assert.deepEqual(slots.cursor(key), { durable: sent, applied: sent });
      slots.claim(key, "new-history");
      assert.equal(slots.cursor(key), null);
    } finally {
      slots.close();
    }
  });

  test("retention keeps the slowest slot's suffix within the cap and each active backup pins its start", async () => {
    const pruned: number[] = [];
    let slowest: number | null = 90;
    const retention = createReplicationRetention({
      windowCommits: 63,
      slotFloor: () => slowest,
      prune: (before) => {
        pruned.push(before);
      },
    });
    const head = { history: "history", sequence: 100, revision: 80 };
    await retention.advance(head); // the slowest slot (90) is inside the cap: keep its suffix
    slowest = 10;
    await retention.advance(head); // a slot beyond the cap does not hold the log: prune to the cap
    slowest = null;
    await retention.advance(head); // no slot: only the head anchor stays
    const position = { history: "history", sequence: 1, revision: 1 };
    const releaseFirst = retention.pin(position),
      releaseSecond = retention.pin(position),
      releaseOtherHistory = retention.pin({ history: "other", sequence: 0, revision: 0 });
    await retention.advance(head);
    releaseFirst();
    await retention.advance(head);
    releaseSecond();
    await retention.advance(head);
    releaseOtherHistory();
    assert.deepEqual(pruned, [90, 37, 100, 1, 1, 100]);
  });

  test("the slot floor is the slowest durable ACK on the current history", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-slot-floor-"));
    t.after(() => removeTempRepository(root));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    try {
      assert.equal(slots.minimumAck("repo", "h1"), null);
      const at = (history: string, sequence: number) => ({ history, sequence, revision: sequence });
      const fast = slots.claim({ repoId: "repo", nodeId: "fast" }, "h1"),
        slow = slots.claim({ repoId: "repo", nodeId: "slow" }, "h1"),
        other = slots.claim({ repoId: "repo", nodeId: "other" }, "h0");
      slots.acknowledge(fast, { durable: at("h1", 9), applied: at("h1", 9) }, at("h1", 9));
      slots.acknowledge(slow, { durable: at("h1", 4), applied: at("h1", 4) }, at("h1", 4));
      slots.acknowledge(other, { durable: at("h0", 1), applied: at("h0", 1) }, at("h0", 1));
      assert.equal(slots.minimumAck("repo", "h1"), 4);
      assert.equal(slots.minimumAck("another-repo", "h1"), null);
    } finally {
      slots.close();
    }
  });

  test("decoder accepts many complete frames per chunk and rejects oversized remainder and inherited names", () => {
    const decoder = new ReplicationDecoder();
    const line = JSON.stringify({ type: "replica.backup.end" }) + "\n";
    assert.equal(decoder.push(Buffer.from(line.repeat(5000))).length, 5000);
    decoder.finish();
    assert.throws(() => new ReplicationDecoder().push(Buffer.alloc(REPLICATION_FRAME_BYTES + 1, 32)), /capacity/u);
    assert.throws(() => parseReplicationFrame('{"type":"constructor"}'), /invalid/u);
    const partial = new ReplicationDecoder();
    partial.push(Buffer.from('{"type":'));
    assert.throws(() => partial.finish(), /mid-frame/u);
  });

  test("sender streams eventless commits to the real replica and records an applied ACK", (t) => eventlessPage(t, 1));
  test("a page of eventless outcomes advances the durable pointer at the ACK boundary", (t) => eventlessPage(t, 64));

  async function eventlessPage(t: import("node:test").TestContext, pageSize: number) {
    const root = mkdtempSync(path.join(tmpdir(), "ha-stream-core-"));
    t.after(() => removeTempRepository(root));
    const center = openSqliteEventStore({ repoId: "stream", databasePath: path.join(root, "center.sqlite") });
    const sourceDb = new DatabaseSync(center.databasePath, { readOnly: true });
    const replicaPath = path.join(root, "replica.sqlite");
    try {
      await backup(sourceDb, replicaPath);
    } finally {
      sourceDb.close();
    }
    const replica = openReplicaStore({ repoId: "stream", databasePath: replicaPath });
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    const abort = new AbortController();
    const stop = new Error("test stream complete");
    const channel = () => {
      let controller!: ReadableStreamDefaultController<ReplicationFrame>;
      const stream = new ReadableStream<ReplicationFrame>({
        start(value) {
          controller = value;
        },
      });
      const reader = stream.getReader();
      abort.signal.addEventListener("abort", () => controller.error(abort.signal.reason), { once: true });
      return {
        send: async (frame: ReplicationFrame) => {
          controller.enqueue(frame);
        },
        receive: async () => {
          const result = await reader.read();
          if (result.done) throw new Error("closed channel");
          return result.value;
        },
      };
    };
    const incoming = channel(),
      outgoing = channel();
    const primaryPeer: ReplicationPeer = { send: outgoing.send, receive: incoming.receive };
    const replicaPeer: ReplicationPeer = { send: incoming.send, receive: outgoing.receive };
    try {
      const fence = { repoId: "stream", holder: "primary", epoch: 1 };
      center.claimWriter(fence);
      center.appendCommand({
        fence,
        events: [],
        rejectionCode: "test",
        intent: {
          opId: "eventless",
          intentDigest: `sha256:${"a".repeat(64)}`,
          summary: "eventless command",
        },
      });
      if (pageSize > 1) {
        for (let i = 0; i < 30; i++) {
          center.appendCommand({
            fence,
            events: [],
            rejectionCode: "test",
            intent: { opId: "extra-" + i, intentDigest: `sha256:${"b".repeat(64)}`, summary: "same revision" },
          });
        }
      }
      const pointers: number[] = [];
      const key = { repoId: "stream", nodeId: "replica" };
      let projected = 0;
      await primaryPeer.send({
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      });
      const sender = runWalSender({
        peer: primaryPeer,
        slots,
        lease: slots.claim(key, center.replicationPosition().history),
        signal: abort.signal,
        source: {
          read: (after) => center.replicationCommits(after, pageSize),
          wait: async () => {
            abort.abort(stop);
            throw stop;
          },
          acknowledged: async () => undefined,
          backup: async () => {
            throw new Error("unexpected backup");
          },
          object: () => {
            throw new Error("unexpected object");
          },
        },
      });
      const receiver = runWalReceiver({
        peer: replicaPeer,
        directory: root,
        quotaBytes: 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: abort.signal,
        target: {
          position: replica.position,
          updatePosition: (pos) => pointers.push(pos.sequence),
          apply: (commit) => replica.apply(commit, []),
          installObject: async () => {
            throw new Error("unexpected object");
          },
          install: async () => {
            throw new Error("unexpected install");
          },
          project: async (position) => {
            projected = position.sequence;
          },
        },
      });
      const results = await Promise.allSettled([sender, receiver]);
      assert.ok(results.every((result) => result.status === "rejected" && result.reason === stop));
      assert.equal(projected, center.replicationPosition().sequence);
      assert.equal(pointers.at(-1), projected);
      if (pageSize > 1) assert.ok(pointers.length <= 2, "eventless page rewrote the generation pointer per outcome");
      assert.deepEqual(replica.position(), center.replicationPosition());
      assert.deepEqual(slots.cursor(key), { durable: replica.position(), applied: replica.position() });
      const read = openSqliteEventStore({ databasePath: replicaPath, readOnly: true });
      try {
        assert.deepEqual(read.outcome("eventless"), center.outcome("eventless"));
      } finally {
        read.close();
      }
    } finally {
      abort.abort(stop);
      slots.close();
      replica.close();
      center.close();
    }
  }

  test("receiver reports an apply failure to the sender before closing the stream", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-stream-failure-core-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite")),
      abort = new AbortController(),
      position = { history: "failure-history", sequence: 0, revision: 0 },
      nextPosition = { ...position, sequence: 1 },
      commit = { position: nextPosition, events: [], outcome: null, writer: null },
      observed: { readonly code: string; readonly message: string }[] = [];
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });
    const channel = () => {
        const queue: ReplicationFrame[] = [],
          waiters: {
            readonly resolve: (frame: ReplicationFrame) => void;
            readonly reject: (error: unknown) => void;
            readonly signal?: AbortSignal;
            onAbort?: () => void;
          }[] = [];
        return {
          send: async (frame: ReplicationFrame) => {
            const waiter = waiters.shift();
            if (waiter) {
              if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
              waiter.resolve(frame);
            } else queue.push(frame);
          },
          receive: (signal?: AbortSignal): Promise<ReplicationFrame> => {
            if (queue.length) return Promise.resolve(queue.shift()!);
            if (signal?.aborted) return Promise.reject(signal.reason);
            return new Promise<ReplicationFrame>((resolve, reject) => {
              const waiter: (typeof waiters)[number] = { resolve, reject, signal };
              waiter.onAbort = () => {
                const index = waiters.indexOf(waiter);
                if (index >= 0) waiters.splice(index, 1);
                reject(signal!.reason);
              };
              signal?.addEventListener("abort", waiter.onAbort, { once: true });
              waiters.push(waiter);
            });
          },
        };
      },
      edgeToCenter = channel(),
      centerToEdge = channel(),
      centerPeer: ReplicationPeer = { send: centerToEdge.send, receive: edgeToCenter.receive },
      edgePeer: ReplicationPeer = { send: edgeToCenter.send, receive: centerToEdge.receive };
    await centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    const sender = runWalSender({
      peer: centerPeer,
      slots,
      lease: slots.claim({ repoId: "stream", nodeId: "edge" }, position.history),
      signal: abort.signal,
      onFailure: (reason) => {
        observed.push(reason);
        abort.abort(new Error("center closed the failed session"));
      },
      source: {
        read: () => ({ commits: [commit], done: true, head: nextPosition }),
        wait: async () => undefined,
        acknowledged: async () => undefined,
        backup: async () => assert.fail("unexpected base backup"),
        object: () => assert.fail("unexpected content object"),
      },
    });
    const receiver = runWalReceiver({
      peer: edgePeer,
      repoId: "stream",
      directory: root,
      quotaBytes: 1024 * 1024,
      maxBufferedBytes: 1024 * 1024,
      signal: abort.signal,
      target: {
        position: () => position,
        apply: () => {
          const error = new Error("completion contract is invalid") as Error & { code: string };
          error.name = "TaskLifecycleContractError";
          error.code = "invalid_schema";
          throw error;
        },
        installObject: async () => assert.fail("unexpected content object"),
        install: async () => assert.fail("unexpected base backup"),
        project: async () => undefined,
      },
    });
    const results = await Promise.allSettled([sender, receiver]);
    assert.deepEqual(
      results.map((result) => result.status),
      ["rejected", "rejected"],
    );
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.code, "invalid_schema");
    assert.match(observed[0]!.message, /completion contract is invalid; replica=/u);
    assert.match(observed[0]!.message, /"repoId":"stream"/u);
    assert.match(observed[0]!.message, /"size":\d+/u);
    assert.match(observed[0]!.message, /"sequence":0/u);
  });

  test("a late stream cannot start a replication worker after listener shutdown", async () => {
    const { createReplicationReader } = await import("../src/daemon-host/fleet/replication-reader.ts");
    const reader = createReplicationReader();
    await reader.close();
    try {
      await assert.rejects(
        reader.read({
          kind: "page",
          repoId: "closing",
          rootDir: "closed-reader",
          after: { history: "closed", sequence: 1, revision: 0 },
          limit: 1,
        }),
        /replication reader is closed/iu,
      );
    } finally {
      await reader.close();
    }
  });

  const commitFilePosition = { history: "history", sequence: 1, revision: 0 };
  const commitFileStub = { position: commitFilePosition, events: [], outcome: null, writer: null };

  test("stream parsing retains claimed and retired paths without replaying staged rows", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-commit-paths-"));
    t.after(() => removeTempRepository(root));
    const digest = `sha256:${"a".repeat(64)}`,
      claim = { sha256: "a".repeat(64), size: 1, mediaType: "text/markdown" },
      row = {
        revision: 1,
        opId: "op",
        eventJson: JSON.stringify({
          schema: "doc-event/v1",
          type: "documents_written",
          payload: {
            changes: [
              { path: "new.md", candidate: claim, baseBlobSha256: null },
              { path: "new.md", candidate: claim, baseBlobSha256: null },
              { path: "old.md", candidate: null, baseBlobSha256: claim.sha256 },
            ],
          },
        }),
        occurredAt: "now",
        recordedAt: "now",
        digest,
      },
      staged = openReplicationCommitFile(path.join(root, "rows"), 64);
    try {
      staged.write(
        Buffer.from(
          JSON.stringify({
            ...commitFileStub,
            position: { ...commitFilePosition, revision: 1 },
            events: [row],
            outcome: {
              opId: "op",
              status: "accepted_durable",
              firstRevision: 1,
              lastRevision: 1,
              intentDigest: digest,
              summary: "paths",
              rejectionCode: null,
              recordedAt: "now",
              memberOpIds: ["op"],
            },
          }),
        ),
      );
      assert.deepEqual(staged.changedPaths(), ["new.md", "old.md"]);
      assert.deepEqual([...staged.finish().events], [row]);
    } finally {
      staged.close();
    }
  });

  test("record-wise encoding preserves the N-1 envelope byte for byte; staging accepts arbitrary byte boundaries", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-commit-file-"));
    t.after(() => removeTempRepository(root));
    const unicode = {
      ...commitFileStub,
      outcome: {
        opId: "op",
        status: "rejected" as const,
        firstRevision: null,
        lastRevision: null,
        intentDigest: `sha256:${"a".repeat(64)}`,
        summary: '台灣😀\\"\n',
        rejectionCode: "test",
        recordedAt: "now",
        memberOpIds: [],
      },
    };
    const wire = [...replicationCommitChunks(unicode)].join("");
    assert.equal(wire, JSON.stringify(unicode));
    const staged = openReplicationCommitFile(path.join(root, "rows"), 64);
    try {
      for (const byte of Buffer.from(wire)) staged.write(Buffer.from([byte]));
      const decoded = staged.finish();
      assert.deepEqual({ ...decoded, events: [...decoded.events] }, parseReplicationCommit(Buffer.from(wire)));
      assert.deepEqual([...decoded.events], [...decoded.events], "staged rows are replayable");
    } finally {
      staged.close();
      staged.close();
    }
    assert.deepEqual(readdirSync(root), [], "closing staging twice is harmless and leaves no file");
  });

  test("staged envelopes retain the protocol shape boundary", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-commit-invalid-"));
    t.after(() => removeTempRepository(root));
    for (const [index, wire] of [
      JSON.stringify({ ...commitFileStub, events: null }),
      JSON.stringify({ ...commitFileStub, extra: true }),
      JSON.stringify({ ...commitFileStub, position: { ...commitFilePosition, sequence: -1 } }),
      JSON.stringify(commitFileStub).slice(0, -1),
      JSON.stringify(commitFileStub).replace('"events":[]', '"events":{},"events":[]'),
      "[]",
    ].entries()) {
      const staged = openReplicationCommitFile(path.join(root, String(index)), 64);
      try {
        assert.throws(() => {
          staged.write(Buffer.from(wire));
          staged.finish();
        });
      } finally {
        staged.close();
      }
    }
  });

  test("quota, truncated transfer and malformed commit carry context and leave no staged files or apply", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-commit-abort-"));
    t.after(() => removeTempRepository(root));
    for (const mode of ["quota", "truncated", "malformed", "cancelled"] as const) {
      const signal = new AbortController();
      const frames: ReplicationFrame[] = [
        { type: "replica.accept", centerBuildCommit: null, taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION },
        { type: "replica.commit", size: mode === "quota" ? 1000 : 4 },
        { type: "replica.data", offset: 0, data: Buffer.from(mode === "malformed" ? "null" : "{").toString("base64") },
      ];
      let applied = false;
      const stopped = new Error("cancelled transfer");
      await assert.rejects(
        runWalReceiver({
          repoId: "context-repo",
          directory: root,
          quotaBytes: 100,
          maxBufferedBytes: 64,
          signal: signal.signal,
          peer: {
            send: async () => {},
            receive: async () => {
              const next = frames.shift();
              if (next) return next;
              if (mode === "cancelled") signal.abort(stopped);
              throw mode === "cancelled"
                ? stopped
                : Object.assign(new Error("connection closed"), { code: "ECONNRESET" });
            },
          },
          target: {
            position: () => commitFilePosition,
            apply: () => {
              applied = true;
            },
            install: async () => assert.fail(),
            installObject: async () => assert.fail(),
            project: async () => assert.fail(),
          },
        }),
        (error) => {
          if (mode === "cancelled") return error === stopped;
          assert.ok(error instanceof Error);
          assert.match(error.message, /"repoId":"context-repo"/u);
          assert.match(error.message, /"size":(?:1000|4)/u);
          assert.match(error.message, /"position":\{"history":"history","sequence":1/u);
          assert.equal(
            (error as { code?: string }).code,
            mode === "quota"
              ? "replica_quota_exceeded"
              : mode === "truncated"
                ? "ECONNRESET"
                : "replica_protocol_error",
          );
          return true;
        },
      );
      assert.equal(applied, false);
      assert.deepEqual(readdirSync(root), []);
    }
  });

  test("uncoded apply and projection errors retain a deterministic failure code on both peers", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-commit-apply-failure-"));
    t.after(() => removeTempRepository(root));
    for (const stage of ["apply", "project"]) {
      const bytes = Buffer.from(JSON.stringify(commitFileStub));
      const frames: ReplicationFrame[] = [
        { type: "replica.accept", centerBuildCommit: null, taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION },
        { type: "replica.commit", size: bytes.length },
        { type: "replica.data", offset: 0, data: bytes.toString("base64") },
        { type: "replica.commit.end" },
      ];
      const original = new Error(`${stage} cannot apply this cut`);
      let reported: ReplicationFrame | undefined;
      await assert.rejects(
        runWalReceiver({
          repoId: "context-repo",
          directory: root,
          quotaBytes: 1024,
          maxBufferedBytes: 64,
          signal: new AbortController().signal,
          peer: {
            send: async (frame) => {
              if (frame.type === "replica.failure") reported = frame;
            },
            receive: async () => {
              const frame = frames.shift();
              if (frame) return frame;
              throw new Error("sender closed after failure");
            },
          },
          target: {
            position: () => commitFilePosition,
            apply: () => {
              if (stage === "apply") throw original;
            },
            project: async () => {
              if (stage === "project") throw original;
            },
            install: async () => assert.fail(),
            installObject: async () => assert.fail(),
          },
        }),
        (error) => {
          assert.equal(error, original);
          assert.equal((error as Error & { code?: string }).code, "replica_apply_failed");
          return true;
        },
      );
      assert.equal(reported?.type, "replica.failure");
      if (reported?.type === "replica.failure") {
        assert.equal(reported.code, "replica_apply_failed");
        assert.match(reported.message, /"repoId":"context-repo"/u);
      }
      assert.deepEqual(readdirSync(root), []);
    }
  });

  async function streamEnvelope(
    megabytes: number,
    t: import("node:test").TestContext,
    manyEvents = false,
    legacySender = false,
    singleEvent = false,
  ): Promise<void> {
    const root = mkdtempSync(path.join(tmpdir(), "ha-rss-commit-"));
    initRepo(root);
    const center = openSqliteEventStore({ repoId: "rss-stream", databasePath: path.join(root, "center.sqlite") });
    const source = new DatabaseSync(center.databasePath, { readOnly: true });
    try {
      await backup(source, path.join(root, "replica.sqlite"));
    } finally {
      source.close();
    }
    const replica = openReplicaStore({ repoId: "rss-stream", databasePath: path.join(root, "replica.sqlite") });
    const model = openReplicaProjection({
      repoId: "rss-stream",
      rootDir: root,
      ledgerPath: path.join(root, "replica.sqlite"),
      projectionPath: path.join(root, "projection.sqlite"),
      generation: 3,
    });
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    const abort = new AbortController(),
      stop = new Error("measurement stream complete");
    function channel(): ReplicationPeer {
      const queue: ReplicationFrame[] = [];
      let waiter: { resolve: (frame: ReplicationFrame) => void; reject: (e: unknown) => void } | undefined;
      abort.signal.addEventListener("abort", () => waiter?.reject(abort.signal.reason));
      return {
        send: async (frame) => {
          if (waiter) {
            const pending = waiter;
            waiter = undefined;
            pending.resolve(frame);
          } else queue.push(frame);
        },
        receive: async () => {
          abort.signal.throwIfAborted();
          if (queue.length) return queue.shift()!;
          return new Promise((resolve, reject) => {
            waiter = { resolve, reject };
          });
        },
      };
    }
    const up = channel(),
      down = channel(),
      primary = { send: down.send, receive: up.receive },
      edge = { send: up.send, receive: down.receive };
    let receivedSize = 0,
      projected = 0,
      maximumChunk = 0,
      stagedIterator = false;
    const before = process.memoryUsage();
    let peak = before;
    const sample = () => {
      const current = process.memoryUsage();
      if (current.rss > peak.rss) peak = current;
    };
    try {
      const fence = { repoId: "rss-stream", holder: "primary", epoch: 1 };
      center.claimWriter(fence);
      const events = manyEvents
        ? Array.from({ length: singleEvent ? 1 : 80 }, (_, i) => {
            const event = eventAt(i + 1);
            return {
              ...event,
              payload: {
                task: {
                  ...event.payload.task,
                  title: singleEvent ? "x".repeat(20 * 1024 * 1024) + '台灣😀\\"' : '台灣😀\\"'.repeat(16384),
                },
              },
            };
          })
        : [];
      center.appendCommand({
        fence,
        events,
        ...(!manyEvents ? { rejectionCode: "test" } : {}),
        intent: {
          opId: "large",
          intentDigest: `sha256:${"a".repeat(64)}`,
          summary: manyEvents ? "many events" : "x".repeat(megabytes * 1024 * 1024),
        },
      });
      await primary.send({
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      });
      const receiver = runWalReceiver({
        peer: {
          ...edge,
          receive: async (signal) => {
            const frame = await edge.receive(signal);
            if (frame.type === "replica.commit") receivedSize = frame.size;
            if (frame.type === "replica.data") {
              maximumChunk = Math.max(maximumChunk, Buffer.byteLength(frame.data, "base64"));
              sample();
            }
            return frame;
          },
        },
        repoId: "rss-stream",
        directory: root,
        quotaBytes: 100 * 1024 * 1024,
        maxBufferedBytes: 16 * 1024 * 1024,
        signal: abort.signal,
        target: {
          position: replica.position,
          apply: (commit) => {
            stagedIterator = !Array.isArray(commit.events);
            replica.apply(
              {
                ...commit,
                events: {
                  *[Symbol.iterator]() {
                    yield* commit.events;
                    assert.ok(
                      !readdirSync(root).some((name) => name.endsWith(".commit")),
                      "consuming the last event removed staging before SQLite COMMIT",
                    );
                  },
                },
              },
              [],
            );
          },
          project: async () => {
            try {
              await model.projection.catchUpAsync!();
            } catch (error) {
              t.diagnostic(`projection failed: ${error instanceof Error ? error.stack : String(error)}`);
              throw error;
            }
            projected = replica.position().revision;
          },
          install: async () => assert.fail("unexpected backup"),
          installObject: async () => assert.fail("unexpected object"),
        },
      });
      const settledReceiver = receiver.catch((error) => {
        abort.abort(error);
        throw error;
      });
      const sendCurrent = () =>
        runWalSender({
          peer: primary,
          slots,
          lease: slots.claim({ repoId: "rss-stream", nodeId: "edge" }, center.replicationPosition().history),
          signal: abort.signal,
          source: {
            read: (after) => center.replicationCommits(after, 1),
            acknowledged: async () => {},
            wait: async () => {
              abort.abort(stop);
              throw stop;
            },
            backup: async () => assert.fail("unexpected backup"),
            object: () => assert.fail("unexpected object"),
          },
        });
      const sendLegacy = async () => {
        const start = await primary.receive(abort.signal);
        assert.equal(start.type, "replica.start");
        if (start.type !== "replica.start" || !start.position) assert.fail("legacy sender requires an anchor");
        let position = start.position;
        for (;;) {
          const page = center.replicationCommits(position, 100);
          for (const commit of page.commits) {
            // Frozen N-1 implementation: one JSON.stringify and one Buffer for the full envelope.
            const bytes = Buffer.from(JSON.stringify(commit));
            await primary.send({ type: "replica.commit", size: bytes.length });
            for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
              await primary.send({
                type: "replica.data",
                offset,
                data: bytes.subarray(offset, offset + 64 * 1024).toString("base64"),
              });
            await primary.send({ type: "replica.commit.end" });
            position = commit.position;
          }
          await primary.send({ type: "replica.progress", head: position });
          const ack = await primary.receive(abort.signal);
          assert.equal(ack.type, "replica.ack");
          if (page.done) break;
        }
        abort.abort(stop);
        throw stop;
      };
      const sender = (legacySender ? sendLegacy() : sendCurrent()).catch((error) => {
        // A real transport closes its receive side when the sender exits too.
        abort.abort(error);
        throw error;
      });
      const results = await Promise.allSettled([sender, settledReceiver]);
      t.diagnostic(
        JSON.stringify({
          phase: `commit-${megabytes}MiB`,
          receivedSize,
          maximumChunk,
          stagedIterator,
          before,
          peak,
          after: process.memoryUsage(),
          center: center.replicationPosition(),
          replica: replica.position(),
          results: results.map((r) => (r.status === "rejected" ? String(r.reason) : r.status)),
        }),
      );
      assert.deepEqual(replica.position(), center.replicationPosition());
      assert.equal(projected, center.replicationPosition().revision);
      assert.equal(stagedIterator, true);
      assert.ok(maximumChunk <= 64 * 1024);
      if (megabytes > 16 || manyEvents) assert.ok(receivedSize > 16 * 1024 * 1024);
      assert.ok(!readdirSync(root).some((name) => name.endsWith(".commit") || name.endsWith(".object")));
      const read = openSqliteEventStore({ databasePath: path.join(root, "replica.sqlite"), readOnly: true });
      try {
        assert.deepEqual(read.outcome("large"), center.outcome("large"));
        assert.equal(read.revision(), events.length);
      } finally {
        read.close();
      }
    } finally {
      abort.abort(stop);
      slots.close();
      model.close();
      replica.close();
      center.close();
      removeTempRepository(root);
    }
  }

  test("1 MiB envelope reaches durable replica and common projection", async (t) => streamEnvelope(1, t));
  test("20 MiB eventless outcome crosses the former 16 MiB limit", async (t) => streamEnvelope(20, t));
  test("multi-event >16 MiB transaction streams to SQLite and projection", async (t) => streamEnvelope(20, t, true));

  test("N-1 center full-envelope sender interoperates with the upgraded >16 MiB receiver", async (t) =>
    streamEnvelope(20, t, false, true));
  test("one >16 MiB canonical event streams without an envelope-sized buffer", async (t) =>
    streamEnvelope(20, t, true, false, true));
});

// --- Consolidated from replication-stream.integration.test.ts ---
describe("replication-stream", () => {
  const cases = createReplicationStreamCases();
  test(
    "a rejected command with no events still replicates: sequence advances, revision does not",
    { timeout: 120_000 },
    cases.case0,
  );
  test(
    "the center rejects a replica without the current task-event shape before sending data",
    { timeout: 60_000 },
    cases.case1,
  );
  test("a lost ACK replays the durable suffix without duplicating canonical events", { timeout: 180_000 }, cases.case2);
  test("a disconnect resumes from the persisted cursor without a fresh basebackup", { timeout: 180_000 }, cases.case3);
  test(
    "a cursor outside the retention window triggers an explicit resync and a full re-backup",
    { timeout: 240_000 },
    cases.case4,
  );
  test("a duplicate receiver is rejected while its live owner keeps replicating", { timeout: 120_000 }, cases.case5);
  test("a sequence gap is rejected instead of skipped", { timeout: 180_000 }, cases.case6);
  test(
    "same daemonInstanceId reconnect immediately evicts a half-open socket without FIN and takes over",
    { timeout: 60_000 },
    cases.case7,
  );
  test(
    "distinct daemonInstanceIds remain mutually exclusive and reject duplicate connections",
    { timeout: 60_000 },
    cases.case8,
  );
  test(
    "legacy N-1 edge without daemonInstanceId remains compatible and bounded keepalive probe evicts half-open orphans",
    { timeout: 60_000 },
    cases.case9,
  );
  test(
    "autonomous steady-state ACK timeout evicts a half-open orphan socket without waiting for a reconnect",
    { timeout: 60_000 },
    cases.case10,
  );
});

// --- Consolidated from replica-generation.integration.test.ts ---
describe("replica-generation", () => {
  const cases = createReplicaGenerationCases();
  test("an unsupported projection schema is a version error, not a download loop", { timeout: 120_000 }, cases.case0);
  test(
    "a crash between package verification and pointer switch leaves no readable generation",
    { timeout: 180_000 },
    cases.case1,
  );
  test(
    "an old reader keeps its generation while a new one publishes, and is recycled after close",
    { timeout: 240_000 },
    cases.case2,
  );
  test(
    "quarantine locks reads durably, retains the generation through TTL, and leaves explicit revoke immediate",
    cases.case3,
  );
  test("a reconnect attempt collects expired data even if it cannot reach the center", cases.case4);
  test("an admitted resume-only stream quarantines a subsequent authorization resync", cases.case5);
  test(
    "an accepted recovery handshake clears quarantine and advertises the same WAL position without basebackup",
    cases.case6,
  );
  test("repo-cell proxy rejects direct edge replica reads while the durable quarantine marker exists", cases.case7);
  test("installReplicaGeneration executes off the main thread without stalling the event loop", cases.case8);
  test(
    "resumable staging preserves valid <sha256>.staging across discardStaging and skips existing immutable objects",
    cases.case9,
  );
  test(
    "createStreamingZstdUnpacker does not ABORT_ERR when tar EOF arrives before finish() and still rejects quota violations",
    cases.case10,
  );
});
